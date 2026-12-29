# MyBridge-tables — Backend Context & Overview

*Last updated: December 29, 2026*  
*Status: Phase 1 (server-authoritative scoring & idempotent result recording), Phase 2 (casual tables, open lobby, visibility, join, hybrid bots & dealer rotation), stateless Online Tournaments module (`src/tournaments/` — registry, registrations & recovery codes without a user database), anti-cheat/privacy hardening (`src/privacy.ts`), CORS hardening (`X-Seat-Token`, `X-TD-Token`, `X-Participant-Token`), PBN Double-Dummy export, and Daily Challenge (MP%/IMP & UTC retention) implemented and verified.*

---

## 1. Architecture (Cloudflare Workers & Durable Objects)

```text
Frontend (Player UI / TD Dashboard / Daily Challenge)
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

### Key Files
| File | Role |
| --- | --- |
| `src/index.ts` | Main router, CORS (`ALLOWED_ORIGINS`, `PUT/PATCH`, `X-Seat-Token`), `resolveAuth`, `/health`, `/ping`, cron cleanup, and `TableObject` (live tables, WebSockets, claims, executor balancing, lifecycle/alarms). |
| `src/privacy.ts` | Central anti-cheat/privacy module: `serializeSnapshotForClient`, `sanitizeEventPayload`, `serializeTableInfo` (`isOpen`, `managedByTournament`, no tokens/hands), and `timingSafeEqual`. |
| `src/tournaments/types.ts`, `crypto.ts`, `registryDo.ts`, `tournamentDo.ts` | Stateless Online Tournaments module (GDPR-minimal, no user DB): `TournamentRegistryDO` (public index) and `TournamentDO` (per tournament), storing only SHA-256 hashes of `tdToken`, `tdRecoveryCode`, `joinCode`, `participantToken`, and `recoveryCode`, plus `expiresAt` (30 days after `FINISHED`). |
| `src/tournamentObject.ts` | Legacy/authenticated tournament DO: pairs, persistent `ptk_` player tokens, movements, boards (PBN), DD data, PBN exports, `board_results`, and `ownerTdId` isolation on all TD routes (except public `GET /player-seat`). |
| `src/registryObject.ts` | Global DO: tournament list, open casual lobby (`open_tables` with `isOpen`/`managedByTournament`, no tokens), and Daily Challenge (`MP%`/`IMP`, lazy UTC retention). |
| `src/adminDirectory.ts` | Superadmin & TD accounts/sessions (`PBKDF2`, `timingSafeEqualHex`). |
| `src/protocol.ts` | WebSocket v1 contract (`welcome`, `snapshot`, `event`, `error`, `pong`, `robotMeta`, `executorHands`). |
| `src/tableEngine.ts` | Bridge rules (bidding, play, follow suit, tricks, phases). |
| `src/scoring.ts` & `src/deals.ts` | Pure scoring engine and PBN/board generation (built on `src/shuffle.ts`). |
| `wrangler.jsonc` | Bindings (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`, `TOURNAMENT_REGISTRY_DO`, `TOURNAMENT_DO`), vars (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`, `CHALLENGE_RETENTION_HOURS: "72"`), and cron (`*/15 * * * *`). |

---

## 2. Privacy, Anti-Cheat & Authorization

- **`serializeSnapshotForClient(state, viewer)` (`src/privacy.ts`)**:
  - `hand`: only the viewer's own seat; never for `spec` or `null`.
  - `dummy`: only once dummy is revealed (`dummyRevealed && dummySeat` outside pre-play phases) and not duplicated for dummy itself.
  - `declarerHand`: only for `dummySeat` once dummy is revealed; never for `spec` or defenders.
  - `executorHands`: only for non-robot players in active phases and exclusively for bots where `robotMeta.executors[seat] === viewerSeat`. When `epoch > 0` and no bots are assigned, `{}` is sent to immediately clear stale client caches.
  - Never includes `tokens`, full `hands` maps, or `alertText` in snapshots.
- **Event sanitization (`sanitizeEventPayload`)**: per-`eventType` allowlist plus recursive stripping of forbidden keys (`hands`, `hand`, `executorHands`, `declarerHand`, `token(s)`, `alertText`, etc.) on both live broadcasts and `lastSeq` replays.
- **Immediate executor revocation**: `rebalanceRobotExecutors` + `broadcastSnapshots` runs on `webSocketClose`, `webSocketError`, `hello`, `seat_claim`, `POST /join` (robot takeover), `POST /replace-seat`, `start_mock_board`, and monotonically bumps `robotMeta.epoch` on `POST /reset`.
- **CORS (`src/index.ts`)**:
  - `OPTIONS` returns `204` with `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`, and `Access-Control-Allow-Headers: Content-Type, Authorization, X-Seat-Token, X-Admin-Key, X-Auth-Role, X-TD-Id`.
  - All error responses (`400`, `401`, `403`, `404`) go through `withCors`.
- **Authorization on table & admin routes**:
  - `POST /tables/open/cleanup`, `/tables/:id/{init,reset,pause,resume,replace-seat,notify}`: `X-Admin-Key` or verified TD `Bearer` session (incoming `X-Auth-Role`/`X-TD-Id` headers are stripped).
  - `PATCH|POST /tables/:id/visibility`: player `X-Seat-Token` (`N`/`O`/`Z`/`W`, not `spec`) or TD/admin auth; `403 TOURNAMENT_TABLE_FORBIDDEN` on tournament tables.
  - `POST|DELETE /tables/:id/seats/:seat/robot`: on casual tables player `X-Seat-Token` (`N`/`O`/`Z`/`W`, not `spec`) or TD/admin auth; on tournament tables TD/admin auth only (`401 UNAUTHORIZED`).
  - `POST /tables/:id/join`: `403` on tournament tables.

---

## 3. Endpoint Summary

### System & Lobby
- `GET /health` / `GET /ping` *(public)* — Simple health check (`{ ok: true, status: "ok" }`).
- `GET /tables/open` *(public)* — Open casual tables with `isOpen: true` and `managedByTournament: false` (no tokens/hands).
- `POST /tables/open/cleanup` *(admin/TD)* — Dry-run (`?dryRun=1`) or cleanup of inactive open tables.

### Casual Tables (`TableObject`)
- `POST /tables/casual` *(public)* — Self-service casual table creation (4 human seats, no bots).
- `POST /tables` *(admin/TD)* — Create table (`{ title?, isOpen?, startBoardNo?, seats? }`).
- `GET /tables/:tableId` / `GET /tables/:tableId/info` *(public)* — `{ ok, tableId, title, isOpen, managedByTournament, boardNo, phase, seats }` (no tokens/hands).
- `POST /tables/:tableId/join` *(public for casual, `403` for tournament)* — Claim a free or robot seat and receive only that seat's token.
- `PATCH|POST /tables/:tableId/visibility` *(player `X-Seat-Token` or admin/TD, `403` for tournament)* — Toggle `{ isOpen: boolean }` with immediate registry sync.
- `POST|DELETE /tables/:tableId/seats/:seat/robot` *(casual: player `X-Seat-Token` or admin/TD; tournament: admin/TD)* — Add or remove a bot.
- `POST /tables/:tableId/{init,reset,pause,resume,replace-seat,notify}` *(admin/TD)* — Table management.
- `GET /tables/:tableId/ws` — WebSocket v1 endpoint.

### Daily Challenge & Tournaments
- `GET /challenges/:challengeId/boards/:boardNo`, `POST .../submit`, `GET .../standings` *(public)* — Deterministic boards, idempotent submit, and `MP%`/`IMP` standings.
- **Stateless Online Tournaments (`TournamentRegistryDO` & `TournamentDO`, no user DB / admin auth)**:
  - `GET /tournaments` *(public)* — Public list (`TournamentSummary[]`), never exposes tokens, hashes, recovery codes, or `joinCode`.
  - `POST /tournaments` *(admin/TD: `X-Admin-Key` or verified TD `Bearer` session)* — Create tournament; returns `tdToken` and 10-char `tdRecoveryCode` once (only SHA-256 hashes stored).
  - `GET /tournaments/:id` *(public or `X-TD-Token`)* — Public: `TournamentSummary` + `APPROVED` pairs; with valid `X-TD-Token`: also `pendingCount` and `PENDING`/`REJECTED` pairs.
  - `PATCH /tournaments/:id` *(`X-TD-Token`)* — Update metadata, `admissionMode`, `joinCode` (clear = public), or `status` (`OPEN`/`CLOSED`/`RUNNING`/`FINISHED`); syncs to registry and sets `expiresAt` (30 days) on `FINISHED`.
  - `POST /tournaments/:id/register` *(public, checks `joinCode` & `maxPairs`)* — Register pair; returns `participantToken` and 6-char `recoveryCode` once.
  - `PATCH|DELETE /tournaments/:id/registrations/:pairId` *(`X-Participant-Token` while `OPEN`, or `X-TD-Token` always)* — Edit names or remove; only TD may change `status`.
  - `POST /tournaments/:id/recover` *(public)* — Rotates `participantToken` or `tdToken` matching hashed `recoveryCode` (case-insensitive, trimmed).
- **Legacy/authenticated tournaments (`TournamentObject`)**:
  - `POST /tournaments` *(admin/TD with legacy payload)* — Create tournament.
  - `GET /tournaments/:id/player-seat?token=<ptk_...>` *(public)* — Current table, seat, and `tableToken`.
  - `/tournaments/:id/{status,init,pairs,movement,boards,boards/generate,boards/import,boards/dd,rounds/:n/generate,tables/assign,pause-all,resume-all,finish,flags,board-results,record-board-result,exports/session.pbn,exports/pairs/:pairKey.pbn}` *(admin/TD with `ownerTdId` isolation)*.

---

## 4. Verification & Tests

- Typecheck: `npm run typecheck` (`npx tsc --noEmit`)
- Unit tests: `npm run test:unit` (`node tests/test-privacy-unit.mjs`) and `node tests/test-tournaments-unit.mjs`
- E2E tests (against local `npx wrangler dev` with `BASE_URL` and `ADMIN_KEY`):
  - `tests/test-tournaments.mjs`
  - `tests/test-privacy-e2e.mjs`
  - `tests/test-visibility.mjs`
  - `tests/test-cors.mjs`
  - `tests/test-table.mjs`
  - `tests/test-edges.mjs`

See also [setup-cloudflare.en.md](./setup-cloudflare.en.md), [admin-handleiding.en.md](./admin-handleiding.en.md), and [../scripts/README.en.md](../scripts/README.en.md).
