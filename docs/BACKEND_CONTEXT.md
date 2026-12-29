# MyBridge-tables — Backend Context & Overzicht

*Laatst bijgewerkt: 29 december 2026*  
*Status: Fase 1 (server-authoritative scoring & idempotente uitslagdoorgifte), Fase 2 (casual tafels, open lobby, visibility, join, hybride bots & bordrotatie), stateless Online toernooien-module (`src/tournaments/` — registry, inschrijvingen & herstelcodes zonder userdatabase), anti-cheat/privacy-hardening (`src/privacy.ts`), CORS-hardening (`X-Seat-Token`, `X-TD-Token`, `X-Participant-Token`), PBN Double-Dummy-export en Daily Challenge (MP%/IMP & UTC-retentie) geïmplementeerd en geverifieerd.*

---

## 1. Architectuur (Cloudflare Workers & Durable Objects)

```text
Frontend (Speler-UI / TD Dashboard / Daily Challenge)
          │  HTTP & WebSocket v1
          ▼
Cloudflare Worker (src/index.ts — Router, CORS, Auth)
  ├── /tables, /tables/open, /tables/casual, /tables/:id/*, /ws ──► TableObject (DO, 1 per tableId)
  ├── /tournaments (GET/POST), /tournaments/:id, /register,
  │   /registrations/:pairId, /recover ───────────────────────────► TournamentDO & TournamentRegistryDO (stateless)
  ├── /tournaments (legacy auth), /tournaments/:id/* ─────────────► TournamentObject (DO, 1 per tournamentId)
  ├── /tables/open, /challenges/* ────────────────────────────────► RegistryObject (DO, "global")
  └── /td/login, /td/logout, /superadmin/tds* ────────────────────► AdminDirectoryObject (DO, "global-admin")
```

### Belangrijkste bestanden
| Bestand | Rol |
| --- | --- |
| `src/index.ts` | Hoofdrouter, CORS (`ALLOWED_ORIGINS`, `PUT/PATCH`, `X-Seat-Token`), `resolveAuth`, `/health`, `/ping`, cron-cleanup en `TableObject` (live tafels, WebSockets, claims, executor-balancering, lifecycle/alarms). |
| `src/privacy.ts` | Centrale anti-cheat/privacy-module: `serializeSnapshotForClient`, `sanitizeEventPayload`, `serializeTableInfo` (`isOpen`, `managedByTournament`, zonder tokens/handen) en `timingSafeEqual`. |
| `src/tournaments/types.ts`, `crypto.ts`, `registryDo.ts`, `tournamentDo.ts` | Stateless Online toernooien-module (AVG-minimaal, geen userdatabase): `TournamentRegistryDO` (publieke index) en `TournamentDO` (per toernooi), uitsluitend SHA-256 hashes van `tdToken`, `tdRecoveryCode`, `joinCode`, `participantToken` en `recoveryCode`, plus `expiresAt` (30 dagen na `FINISHED`). |
| `src/tournamentObject.ts` | Legacy/geauthenticeerde toernooi-DO: paren, vaste `ptk_`-spelerstokens, schema's, borden (PBN), DD-data, PBN-exports, `board_results` en `ownerTdId`-isolatie op alle TD-routes (behalve publieke `GET /player-seat`). |
| `src/registryObject.ts` | Globale DO: toernooioverzicht, open casual lobby (`open_tables` met `isOpen`/`managedByTournament`, zonder tokens) en Daily Challenge (`MP%`/`IMP`, lazy UTC-retentie). |
| `src/adminDirectory.ts` | Superadmin & TD-accounts/sessies (`PBKDF2`, `timingSafeEqualHex`). |
| `src/protocol.ts` | WebSocket v1-contract (`welcome`, `snapshot`, `event`, `error`, `pong`, `robotMeta`, `executorHands`). |
| `src/tableEngine.ts` | Bridge-spelregels (bieden, spelen, kleur bekennen, slagen, fases). |
| `src/scoring.ts` & `src/deals.ts` | Pure score-engine en PBN/bordgeneratie (gebouwd op `src/shuffle.ts`). |
| `wrangler.jsonc` | Bindings (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`, `TOURNAMENT_REGISTRY_DO`, `TOURNAMENT_DO`), variabelen (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`, `CHALLENGE_RETENTION_HOURS: "72"`) en cron (`*/15 * * * *`). |

---

## 2. Privacy, Anti-Cheat & Autorisatie

- **`serializeSnapshotForClient(state, viewer)` (`src/privacy.ts`)**:
  - `hand`: alleen de eigen stoel van een speler; nooit voor `spec` of `null`.
  - `dummy`: alleen zodra dummy open ligt (`dummyRevealed && dummySeat` buiten voor-speelfasen) en niet voor dummy zelf.
  - `declarerHand`: alleen voor `dummySeat` zodra dummy open ligt; nooit voor `spec` of tegenstanders.
  - `executorHands`: alleen voor niet-robot spelers in actieve fasen en uitsluitend voor bots waarvoor `robotMeta.executors[seat] === viewerSeat`. Bij `epoch > 0` zonder toegewezen bots wordt `{}` teruggestuurd om oude cache direct te wissen.
  - Nooit `tokens`, volledige `hands`-maps of `alertText` in snapshots.
- **Event-sanitatie (`sanitizeEventPayload`)**: allowlist per `eventType` en recursieve verwijdering van verboden sleutels (`hands`, `hand`, `executorHands`, `declarerHand`, `token(s)`, `alertText`, e.d.) op zowel live broadcasts als `lastSeq`-replays.
- **Directe executor-intrekking**: `rebalanceRobotExecutors` + `broadcastSnapshots` draait bij `webSocketClose`, `webSocketError`, `hello`, `seat_claim`, `POST /join` (robotovername), `POST /replace-seat`, `start_mock_board` en monotoon verhoogde `robotMeta.epoch` bij `POST /reset`.
- **CORS (`src/index.ts`)**:
  - `OPTIONS` geeft `204` met `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS` en `Access-Control-Allow-Headers: Content-Type, Authorization, X-Seat-Token, X-Admin-Key, X-Auth-Role, X-TD-Id`.
  - Alle foutresponsen (`400`, `401`, `403`, `404`) lopen via `withCors`.
- **Autorisatie op tafel- en admin-routes**:
  - `POST /tables/open/cleanup`, `/tables/:id/{init,reset,pause,resume,replace-seat,notify}`: `X-Admin-Key` of geverifieerde TD `Bearer`-sessie (inkomende `X-Auth-Role`/`X-TD-Id` worden gestript).
  - `PATCH|POST /tables/:id/visibility`: speler-`X-Seat-Token` (`N`/`O`/`Z`/`W`, géén `spec`) of TD/admin-auth; `403 TOURNAMENT_TABLE_FORBIDDEN` op toernooitafels.
  - `POST|DELETE /tables/:id/seats/:seat/robot`: op casual tafels speler-`X-Seat-Token` (`N`/`O`/`Z`/`W`, géén `spec`) of TD/admin-auth; op toernooitafels alleen TD/admin-auth (`401 UNAUTHORIZED`).
  - `POST /tables/:id/join`: `403` op toernooitafels.

---

## 3. Overzicht Endpoints

### Systeem & Lobby
- `GET /health` / `GET /ping` *(publiek)* — Eenvoudige gezondheidsstatus (`{ ok: true, status: "ok" }`).
- `GET /tables/open` *(publiek)* — Open casual tafels met `isOpen: true` en `managedByTournament: false` (zonder tokens/handen).
- `POST /tables/open/cleanup` *(admin/TD)* — Dry-run (`?dryRun=1`) of opschonen van inactieve open tafels.

### Casual Tafels (`TableObject`)
- `POST /tables/casual` *(publiek)* — Self-service casual tafel aanmaken (4 menselijke stoelen, geen bots).
- `POST /tables` *(admin/TD)* — Tafel aanmaken (`{ title?, isOpen?, startBoardNo?, seats? }`).
- `GET /tables/:tableId` / `GET /tables/:tableId/info` *(publiek)* — `{ ok, tableId, title, isOpen, managedByTournament, boardNo, phase, seats }` (zonder tokens/handen).
- `POST /tables/:tableId/join` *(publiek op casual, `403` op toernooi)* — Claim een vrije stoel of bot-stoel en ontvang alleen dat eigen stoeltoken.
- `PATCH|POST /tables/:tableId/visibility` *(speler-`X-Seat-Token` of admin/TD, `403` op toernooi)* — Zet `{ isOpen: boolean }` met directe registry-sync.
- `POST|DELETE /tables/:tableId/seats/:seat/robot` *(casual: speler-`X-Seat-Token` of admin/TD; toernooi: admin/TD)* — Bot toevoegen of verwijderen.
- `POST /tables/:tableId/{init,reset,pause,resume,replace-seat,notify}` *(admin/TD)* — Tafelbeheer.
- `GET /tables/:tableId/ws` — WebSocket v1 endpoint.

### Daily Challenge & Toernooien
- `GET /challenges/:challengeId/boards/:boardNo`, `POST .../submit`, `GET .../standings` *(publiek)* — Deterministische borden, idempotente inzending en `MP%`/`IMP`-standings.
- **Stateless Online toernooien (`TournamentRegistryDO` & `TournamentDO`, geen userdatabase/admin-auth)**:
  - `GET /tournaments` *(publiek)* — Publieke lijst (`TournamentSummary[]`), nooit tokens, hashes, herstelcodes of `joinCode`.
  - `POST /tournaments` *(admin/TD: `X-Admin-Key` of geverifieerde TD `Bearer`-sessie)* — Maak toernooi aan; geeft eenmalig `tdToken` en 10-teken `tdRecoveryCode` terug (alleen SHA-256 hashes opgeslagen).
  - `GET /tournaments/:id` *(publiek of `X-TD-Token`)* — Publiek: `TournamentSummary` + `APPROVED` paren; met geldig `X-TD-Token`: ook `pendingCount` en `PENDING`/`REJECTED` paren.
  - `PATCH /tournaments/:id` *(`X-TD-Token`)* — Wijzig metadata, `admissionMode`, `joinCode` (leeg = openbaar) of `status` (`OPEN`/`CLOSED`/`RUNNING`/`FINISHED`); synchroniseert naar registry en zet `expiresAt` (30 dagen) bij `FINISHED`.
  - `POST /tournaments/:id/register` *(publiek, check `joinCode` & `maxPairs`)* — Schrijf paar in; geeft eenmalig `participantToken` en 6-teken `recoveryCode` terug.
  - `PATCH|DELETE /tournaments/:id/registrations/:pairId` *(`X-Participant-Token` alleen bij `OPEN`, of `X-TD-Token` altijd)* — Namen/verwijderen aanpassen; alleen TD mag `status` wijzigen.
  - `POST /tournaments/:id/recover` *(publiek)* — Roteert `participantToken` of `tdToken` op basis van gehashte `recoveryCode` (case-insensitive, trim).
- **Legacy/geauthenticeerde toernooien (`TournamentObject`)**:
  - `POST /tournaments` *(admin/TD met legacy payload)* — Nieuw toernooi.
  - `GET /tournaments/:id/player-seat?token=<ptk_...>` *(publiek)* — Actuele tafel, stoel en `tableToken`.
  - `/tournaments/:id/{status,init,pairs,movement,boards,boards/generate,boards/import,boards/dd,rounds/:n/generate,tables/assign,pause-all,resume-all,finish,flags,board-results,record-board-result,exports/session.pbn,exports/pairs/:pairKey.pbn}` *(admin/TD met `ownerTdId`-isolatie)*.

---

## 4. Verificatie & Tests

- Typecheck: `npm run typecheck` (`npx tsc --noEmit`)
- Unit-tests: `npm run test:unit` (`node tests/test-privacy-unit.mjs`) en `node tests/test-tournaments-unit.mjs`
- E2E-tests (tegen lokale `npx wrangler dev` met `BASE_URL` en `ADMIN_KEY`):
  - `tests/test-tournaments.mjs`
  - `tests/test-privacy-e2e.mjs`
  - `tests/test-visibility.mjs`
  - `tests/test-cors.mjs`
  - `tests/test-table.mjs`
  - `tests/test-edges.mjs`

Zie ook [setup-cloudflare.md](./setup-cloudflare.md), [admin-handleiding.md](./admin-handleiding.md) en [../scripts/README.md](../scripts/README.md).
