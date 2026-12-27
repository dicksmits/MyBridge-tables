# MyBridge-tables — Backend Context & Startdocument

*Laatst bijgewerkt: 27 december 2026*  
*Status: Fase 1 (server-authoritative scoring & idempotente uitslagdoorgifte), Fase 2 (casual tafels, open lobby, join & bordrotatie), PBN Double-Dummy-export en Daily Challenge (MP%/IMP, frontend-koppeling & UTC-retentie) geïmplementeerd en geverifieerd.*

Gebruik dit document als eerste context in een nieuwe chatsessie zodat we direct verder kunnen waar we gebleven zijn.

---

## 1. Architectuur & Overzicht (Workers & Durable Objects)

De backend draait op **Cloudflare Workers** met drie kern-**Durable Objects (DO)** (plus `ADMIN_DIRECTORY` voor TD-/superadmin-login):

```text
                       +-----------------------------------+
                       |     Frontend (AI Studio / Web)    |
                       |  - Speler-UI (HTTP + WebSocket)   |
                       |  - TD Dashboard (HTTP + DD/PBN)   |
                       +-----------------+-----------------+
                                         |
                                         v
+---------------------------------------------------------------------------------+
|                      Cloudflare Worker: MyBridge-tables                         |
|                       (Hoofdrouter in src/index.ts)                             |
|   CORS • Auth (resolveAuth / X-Admin-Key / Bearer) • Proxying naar DO's         |
+-----------+---------------------------+-----------------------------+-----------+
            |                           |                             |
            | /tables, /tables/open     | /tournaments/:id/*          | /superadmin/tds
            | /tables/:id/join, /ws     | (auth binnen DO)            | /td/login, /logout
            v                           v                             v
+-----------------------+   +-----------------------+     +-----------------------+
|      TableObject      |   |   TournamentObject    |     |    AdminDirectory     |
|  (1 DO per tafelId)   |   | (1 DO per toernooiId) |     |   ("global-admin")    |
|                       |   |                       |     |                       |
| • Live bied-/speelfase|   | • Paren & vaste ptk_  |     | • Superadmin & TD     |
| • Dummy/alert privacy |   |   spelerstokens       |     |   accounts & sessies  |
| • Claims & auto-play  |   | • Beweging / schema   |     +-----------------------+
| • Server-scoring      |   | • Borden (strict PBN) |
|   (src/scoring.ts)    |   | • DD-data & PBN-export|
| • Bordrotatie         |   |   (idempotent)        |
|   (dealerForBoard)    |   | • board_results       |
| • Idle/purge alarm()  |   | • /player-seat        |
| • POST /notify        |   | • /flags, /finish     |
+-----------+-----------+   +-----------+-----------+
            |                           ^
            |  POST /record-board-      |
            |  result (idempotent)      |
            +---------------------------+
            |
            |  POST /tables/open/upsert (alleen als isOpen: true, ZONDER tokens)
            v
+---------------------------------------------------------------------------------+
|                        RegistryObject ("global")                                |
|                        (src/registryObject.ts)                                  |
|                                                                                 |
|  • GET /tournaments              -> Overzicht van toernooien (status/rondes)    |
|  • POST /upsert                  -> Toernooi-samenvatting bijwerken             |
|  • GET /tables/open              -> Publieke lobby-lijst (geen stoeltokens!)    |
|  • POST /tables/open/upsert      -> Open casual tafel registreren / bijwerken   |
|  • Daily Challenge               -> Borden, inzendingen, MP%/IMP & UTC-purge    |
+---------------------------------------------------------------------------------+
```

### Mermaid-variant (wordt automatisch gerenderd in GitHub / VS Code / Markdown viewers)

```mermaid
flowchart TB
    FE["Frontend (Speler-UI & TD Dashboard)<br/>HTTP & WebSocket"] --> W["Cloudflare Worker<br/>(src/index.ts — Router, CORS, Auth)"]

    W -->|"/tables, /tables/:id/join<br/>/tables/:id/notify, /ws"| TO["TableObject (DO)<br/>1 per tafelId<br/>Live spel, scoring, alarms, bordrotatie"]
    W -->|"/tournaments/:id/*"| TNO["TournamentObject (DO)<br/>1 per tournamentId<br/>Paren, schema, borden, PBN, board_results"]
    W -->|"/tournaments, /tables/open<br/>/challenges/*"| REG["RegistryObject (DO)<br/>global<br/>Lobby, toernooien & Daily Challenge"]
    W -->|"/td/login, /superadmin/tds"| ADM["AdminDirectory (DO)<br/>global-admin<br/>TD/Superadmin auth"]

    TO -->|"POST /record-board-result<br/>(idempotent)"| TNO
    TNO -->|"POST /init & POST /notify<br/>(round_changed)"| TO
    W -->|"POST /tables/open/upsert<br/>(zonder tokens)"| REG
```

### Belangrijkste Bestanden & Rollen

* **`src/index.ts`**: Hoofdrouter, CORS, auth-resolutie, doorsturing van `/challenges/*` (inclusief `CHALLENGE_RETENTION_HOURS` via `retentionHours`) en de **`TableObject`** Durable Object (live speeltafels, WebSockets, fases, zetten, `events`, `seats`, `/init`, `/join`, `/notify`, `finalizeBoard`, `dealerForBoard` en lifecycle/alarms).
  * `/tournaments/:id/*` wordt zonder voorafgaande admin-check doorgestuurd naar `TournamentObject` (met behoud van queryparameters via `request.url` en `withCors`). Auth gebeurt binnen `TournamentObject`.
* **`src/tournamentObject.ts`**: **`TournamentObject`** Durable Object (inschrijvingen/paren, vaste spelerstokens, `mode` `"physical"` vs. `"online"`, persistente `boards`, speelschema's/movements, rondegeneratie, tafeltokens, `round_changed`-notificaties, pauzeren/hervatten, flags, `/finish`, idempotente `board_results` en PBN-exports).
* **`src/registryObject.ts`**: **`RegistryObject`** (`global`) voor het globale overzicht van toernooien (`GET /tournaments`), de open casual lobby (`GET /tables/open`, `POST /tables/open/upsert` — **nooit** met stoeltokens) en de **Daily Challenge** (`challenge_boards`, `challenge_submissions`, `MP%`/`IMP`-standings en lazy UTC-retentie/purge).
* **`src/scoring.ts`**: Gedeelde pure score-engine (`vulnerabilityForBoard`, `isSeatVulnerable`, `calculateBoardScoreNS`).
* **`src/deals.ts`**: Gedeelde module en integratielaag voor bordgeneratie, gever/kwetsbaarheid-cyclus, normalisatie naar strikt PBN en PBN-`Deal`-opmaak (`N:...`), gebouwd op `src/shuffle.ts`, inclusief `[OptimumResultTable]`-export voor zowel compacte (`NC`, `NNT`) als underscore-keys (`N_C`, `N_NT`).
* **`src/shuffle.ts` & `src/random.ts`**: Gedeelde deck-opbouw, shuffling, FNV-1a hashing en `dealHandsWithAudit()` (`algorithm`, `verificationHash`, `timestamp`, `seed`, `legalReference`). `src/shuffle.ts` blijft **ongewijzigd** om een tweesporenbeleid te voorkomen.
* **`src/protocol.ts`**: Gedeelde types voor WebSocket-berichten, `SeatInfo`, `Vulnerability` en `BoardResultPayload`.
* **`src/tableEngine.ts`**: Bridge-spelregels (bieden, spelen, slagen, fases).
* **`wrangler.jsonc` / `wrangler.toml`**: Configuratie van bindings en omgevingsvariabelen (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`, optioneel `CHALLENGE_RETENTION_HOURS: "72"`).

De frontend (`TdDashboard.tsx`, speler-UI en Daily Challenge-weergave) wordt gescheiden ontwikkeld in AI Studio en communiceert uitsluitend via HTTP- en WebSocket-contracten.

### Opslag & Retentie
* **Durable Object-storage (`this.ctx.storage`):** persistent (blijft behouden bij Worker-redeploys en na 24 uur).
  * **Casual tafels** (`managedByTournament: false`): `alarm()` zet een tafel na `TABLE_IDLE_MINUTES` (30 min) op `inactive` en ruimt na `TABLE_PURGE_HOURS` (8 uur in `wrangler.jsonc`, fallback 24 uur in code) op via `deleteAll()`.
  * **Toernooitafels** (`managedByTournament: true`): automatisch opruimen via `alarm()` is uitgeschakeld.
  * **Toernooien (`TournamentObject`):** blijven na `/finish` persistent in DO-storage staan tot ze expliciet worden gearchiveerd of verwijderd.
  * **Daily Challenge (`RegistryObject`):** `challenge_boards` en `challenge_submissions` worden lazy opgeschoond per hele challenge-dag op `00:00 UTC` op basis van `CHALLENGE_RETENTION_HOURS` (standaard `72` uur). De dag wordt bepaald uit `challengeDayUtc`, anders `createdAt`, anders `YYYY-MM-DD` in `challengeId`; bij twijfel of grensgevallen blijft de dag behouden.
* **Aanbevolen toekomstige opslagstrategie (Cloudflare):**
  * **R2:** archivering na `/finish` (`standings.json`, `export.pbn`, `dd.json`).
  * **D1:** optioneel voor toernooi-overstijgende historie, zoeken en rapportages.
  * **KV:** niet gebruiken voor scores; hooguit voor lichte, weinig veranderende publieke metadata.

---

## 2. Gerealiseerde Status (Wat werkt en is geverifieerd)

### 2.1 Kern & Toernooi-infrastructuur
* **Stoelnamen & Fallback (`resolveSeatName`)**: `normalizeNonPlaceholderName` en `resolveSeatName` negeren een placeholder `"Speler"` in het `hello`-bericht als `state.seats[seat].name` al gevuld is. Ook in `webSocketClose` blijft de echte stoelnaam behouden in `seat_changed`.
* **Naam-propagatie bij `/init`**: `TableObject` `/init` accepteert `seats: Partial<Record<Seat, { name?: string; isRobot?: boolean }>>`. `TournamentObject` stuurt bij `POST /rounds/:n/generate` en `POST /tables/assign` de stoelnamen direct mee.
* **Howell / ontbrekende paren diagnose**: `POST /rounds/:n/generate` geeft `missingPairKeys` en `warnings` terug wanneer schema-paren ontbreken in `state.pairs`.
* **Vaste speler-identiteit & automatisch doorschuiven**:
  * `TournamentPair` bevat `player1Token` en `player2Token` (`ptk_...`), behouden bij her-opslaan.
  * Publiek endpoint `GET /tournaments/:id/player-seat?token=<spelerToken>` staat vóór `authorizeAdmin` en geeft de actuele tafel, stoel en `tableToken` terug (of `status: "waiting" | "completed"`).
  * `TableObject` `POST /notify` broadcast `{ type: "round_changed", tournamentId, round, ts }` naar alle open WebSockets.
* **Online vs. Fysiek, Strikte PBN-standaard & DD-export**:
  * `src/deals.ts` gebruikt `dealHandsWithAudit()` uit `src/shuffle.ts` (enkele schudbeurt per bord met `verificationHash`).
  * `state.boards` en PBN-exports gebruiken uitsluitend Engelse PBN-symbolen: ranks `A, K, Q, J, T, 9..2`, seats/dealer `N, E, S, W`, kwetsbaarheid `None, NS, EW, All`.
  * `formatBoardsToPbn` in `src/deals.ts` parseert zowel compacte DD-keys (`NC`, `NNT`) als `N_C`/`N_NT` en ondersteunt `engine` op `board.dd`; `GET /boards` geeft `boards` inclusief `dd` terug.
  * Zowel `session.pbn` als de paar-export (`/exports/pairs/:pairKey.pbn`) lopen via `formatBoardsToPbn` (in de UI geverifieerd voor `session.pbn`; paar-export op code-niveau bevestigd en klaar voor snelle live rooktest).
  * DD-berekening gebeurt post-tournament in de TD-frontend en wordt via `POST /boards/dd` teruggekoppeld.
* **Tafel-lifecycle & Alarms**: `alarm()`-keten geverifieerd (actieve WS -> deleteAlarm; toernooitafel -> deleteAlarm; `>= purgeMs` -> `deleteAll()` + `expired`; `>= idleMs` -> `inactive` + plant purge).

### 2.2 Fase 1 — Authoritative Server-Side Scoring & Borduitslagen *(Afgerond & Geverifieerd)*
* **`src/protocol.ts`**: `Vulnerability` (`"none" | "NS" | "EW" | "both"`) en `BoardResultPayload` (`boardNo`, `contract`, `declarer`, `doubled`, `tricksWon`, `vulnerable`, `scoreNS`, `source: "tricks" | "claim"`). `snapshot` stuurt optioneel `vulnerable` mee.
* **`src/scoring.ts`**: `vulnerabilityForBoard(boardNo)`, `isSeatVulnerable(seat, vulnerable)` en `calculateBoardScoreNS(input)` voor rondpas, deelscore, manche, klein/groot slem, `X`/`XX`, maak-/strafpunten, 13e slag en claims.
* **`TableObject` (`src/index.ts`)**:
  * `TableState` uitgebreid met `tournamentId`, `round`, `matchId`, `room`, `lastReportedBoardKey`.
  * `finalizeBoard(state, source)` berekent `scoreNS`, zendt `board_finished` uit en stuurt bij toernooitafels een idempotente `POST` naar `TOURNAMENT_OBJECT` (`https://internal/record-board-result`) met sleutel `${tableId}:${round ?? 0}:${boardNo}`.
  * Aangeroepen bij geaccepteerde claim (`claim_response`) én bij normaal einde (13e slag in `play`).
* **`TournamentObject` (`src/tournamentObject.ts`)**:
  * `GET /board-results` en `POST /record-board-result` (idempotent; eerste call `deduplicated: false`, herhaalde call `deduplicated: true`).
  * **Geverifieerd in productie (25 december 2026)** met `test-t1:1:1` (`3SA`, leider `Z`, 9 slagen, `scoreNS: 400`).

### 2.3 Fase 2 — Casual Tafels, Open Lobby & Bordrotatie *(Afgerond & Geverifieerd)*
* **Stap 1 — `POST /tables` & `/init` uitgebreid**:
  * `TableState` ondersteunt optioneel `title?: string` en `isOpen?: boolean`.
  * `POST /tables` accepteert optioneel `{ title?, isOpen?, startBoardNo?, seats? }` en stuurt deze met `managedByTournament: false` door naar `TableObject` `/init`.
  * Geverifieerd met curl (26 december 2026): lege body blijft werken; casual body geeft `title`, `isOpen: true` en `boardNo: 3` terug.
* **Stap 2 — Open Lobby & Stoel claimen zonder tokenlek**:
  * **`src/registryObject.ts`**: `GET /tables/open` en `POST /tables/open/upsert` (opslaan onder DO-storage key `"open_tables"`, gesorteerd op `updatedAt`, **zonder** stoeltokens).
  * **`TableObject` (`src/index.ts`)**: `POST /join` kiest de gevraagde of eerste vrije stoel (of een robot-stoel voor drop-in), zet `isRobot: false`, slaat de naam op en retourneert **alleen** `{ ok, tableId, seat, token, title, isOpen, boardNo, seats }`.
  * **Worker-router (`src/index.ts`)**:
    * `POST /tables` registreert bij `isOpen: true` automatisch de tafel in `RegistryObject`.
    * `GET /tables/open` is publiek bereikbaar (zonder admin-key).
    * `POST /tables/:tableId/join` claimt een stoel en werkt direct `RegistryObject` bij (en haalt de tafel uit de open lobby zodra alle 4 stoelen bezet zijn).
  * Geverifieerd met curl: `Jan` kreeg automatisch de eerste vrije stoel `Z` met alleen zijn eigen `tok_Z_...`, terwijl robot `O` onaangeroerd bleef.
* **Stap 3 — Bordrotatie (`dealerForBoard`)**:
  * Helper `dealerForBoard(boardNo)` (`["N", "O", "Z", "W"][(boardNo - 1) % 4]`) toegevoegd in `src/index.ts`.
  * In de `start_board`-handler wordt bij `!hasPresetTournamentBoard` nu `state.dealer = dealerForBoard(state.boardNo)` gezet (in plaats van hardcoded `"N"`).

### 2.4 Daily Challenge (Daylong) *(Geïmplementeerd & Frontend Aangesloten)*
* **Standings met `MP%` en `IMP` (`src/registryObject.ts`)**: `GET /challenges/:challengeId/boards/:boardNo/standings` berekent server-side `datum`, `fieldSize`, `mp`, `mpMax`, `mpPct` en `imp` (WBF IMP-tabel t.o.v. het veldgemiddelde). Geverifieerd via `curl` op `daylong-2026-12-26`.
* **Frontend-koppeling**: AI Studio-frontend is aangesloten om `datum`, `fieldSize`, `mpPct` en `imp` uit de standings-response weer te geven.
* **Creatiedatum & UTC-retentie (backend-only)**:
  * `/challenges/board/get-or-create` bewaart `createdAt` en `challengeDayUtc` op het bordrecord.
  * `purgeExpiredChallenges` ruimt bij `/challenges/board/get-or-create` en `/challenges/submit` hele verlopen challenge-dagen op (`challenge_boards` + `challenge_submissions`) op `00:00 UTC` via `CHALLENGE_RETENTION_HOURS` (standaard `72`).

### Bekende kleine aandachtspunten
* Bij een verse join met `lastSeq: 0` kan `event#1` (`seat_changed`) twee keer kort na elkaar binnenkomen.
* `TableObject` heeft nog geen aparte `webSocketError`-handler die `syncAlarmAfterActivityChange` aanroept bij een harde verbindingsbreuk.

---

## 3. Overzicht Endpoints

### Casual Tafels & Lobby (`Worker` / `TableObject` / `RegistryObject`)
* `POST /tables` *(auth)* — Maak casual tafel aan (`{ title?, isOpen?, startBoardNo?, seats? }`). Retourneert `tableId`, `tokens` en metadata.
* `GET /tables/open` *(publiek)* — Lijst van open casual tafels en vrije/bezette/robot-stoelen (**zonder tokens**).
* `POST /tables/:tableId/join` *(publiek)* — Claim een vrije stoel (`{ seat?, name? }`). Retourneert `{ ok, tableId, seat, token, title, isOpen, boardNo, seats }`.
* `POST /tables/:tableId/notify` *(admin / intern)* — Broadcast een signaal (standaard `round_changed`) over alle actieve WebSockets van die tafel.

### Daily Challenge (`Worker` / `RegistryObject`)
* `GET /challenges/:challengeId/boards/:boardNo` — Haal bord op of maak het deterministisch aan (met `createdAt` en `challengeDayUtc`).
* `POST /challenges/:challengeId/boards/:boardNo/submit` — Dien een score in (idempotent per speler).
* `GET /challenges/:challengeId/boards/:boardNo/standings` — Ranglijst inclusief `datum`, `fieldSize`, `mp`, `mpMax`, `mpPct` en `imp`.

### Toernooien (`TournamentObject` — auth via `X-Admin-Key`, behalve `/player-seat`)
* `GET /tournaments` *(auth, via `RegistryObject`)* — Overzicht van toernooien.
* `GET /tournaments/:id/player-seat?token=<spelerToken>` *(publiek)* — Actuele tafel, stoel en `tableToken` van een speler.
* `GET /tournaments/:id/status` — Status, `currentRound`, `totalRounds`, `pairs`, `movement`, `tables`, `flagCount`.
* `POST /tournaments/:id/init` — Initialiseer toernooi (`title`, `totalRounds`, optioneel `mode`).
* `POST /tournaments/:id/pairs` — Registreer paren (genereert/behoudt `player1Token`/`player2Token`).
* `POST /tournaments/:id/movement` — Sla speelschema (`ronden`, `tafels`) op.
* `POST /tournaments/:id/boards/generate` / `import` & `GET /boards` — Bordenbeheer (PBN).
* `POST /tournaments/:id/boards/dd` — DD-resultaten (`optimumResultTable`, `optimumScore`, `engine`) opslaan.
* `GET /tournaments/:id/exports/session.pbn` & `/exports/pairs/:pairKey.pbn` — PBN-exports.
* `POST /tournaments/:id/rounds/:n/generate` — Genereer tafels & tokens voor ronde `n`, stuur `round_changed`.
* `POST /tournaments/:id/tables/assign` — Losse tafel toewijzen en initialiseren.
* `POST /tournaments/:id/record-board-result` & `GET /tournaments/:id/board-results` — Idempotente borduitslagen opslaan en opvragen.
* `POST /tournaments/:id/pause-all` / `resume-all` — Alle tafels pauzeren of hervatten.
* `POST /tournaments/:id/finish` — Sluit toernooi af.
* `POST /tournaments/:id/flags` — Review-flag registreren voor de wedstrijdleider.

---

## 4. Datamodel voor Toekomstige Scoringsvormen

De spelscore `scoreNS` is identiek voor Paren, Butler en Viertallen. Alle drie zijn in `TournamentObject` af te leiden uit `board_results`:

| Vorm | Vergelijking in `TournamentObject` | Benodigde extra velden |
| :--- | :--- | :--- |
| **Paren (MP)** | Vergelijk `scoreNS` met alle andere paren op hetzelfde bord → `%` | `nsPairId`, `ewPairId` |
| **Butler (IMP)** | Datum-score (getrimd gemiddelde) → verschil omrekenen naar IMP's | `nsPairId`, `ewPairId`, `computeButlerDatum`, `pointsToImp` |
| **Viertallen (Teams)** | Verschil `open` vs. `closed` kamer → IMP's → VP's (WBF 20-0) | `room: "open" \| "closed"`, `matchId`, `pointsToImp`, `impDiffToVp` |

---

## 5. Openstaande Stappen & Routekaart

1. **Hygiëne, Tests & Laatste Rooktests**:
   * Snelle `curl`/grep-check op `/exports/pairs/:pairKey.pbn` voor `[OptimumResultTable]` en rijen.
   * Unit-tests toevoegen voor `src/scoring.ts` (rondpas, `X`/`XX`, kwetsbaarheid, claims).
   * Tijdelijke `.bak`-bestanden (`*.bak`) en test-record `test-t1:1:1` opruimen.
   * Eerste ranglijst-/standberekening bouwen in `TournamentObject` op basis van `board_results`.
2. **PBN & TD-frontend afronden**:
   * Resterende `TS2322`/`TS2345`-typefix in `src/deals.ts` verifiëren (`npx tsc --noEmit`).
   * DD-berekening na afloop aansluiten op `POST /boards/dd` en downloadknoppen voor `session.pbn` / `pairs/:pairKey.pbn`.
3. **Fase 3 — Robots (mix mens & robot)**:
   * **Toernooien / serieuze tafels:** robots **server-side** draaien met eigen stoeltoken over WebSocket (geen kaartlekken).
   * **Casual / oefentafels:** optioneel browser-robot met één expliciete *executor* per robotstoel; `TableObject` blijft scheidsrechter.
   * Zorgen voor `claim_response` en privacy-correcte `alertText`.
4. **Fase 4 — Multi-Instance Deploy, Analyse, Export & Publieke Repo**:
   * Onafhankelijke club-deployments met `VITE_TABLES_WORKER_URL` en secret `ADMIN_KEY`.
   * Double Dummy buiten de Worker draaien en koppelen via `boardNo` + deal-hash.
   * Publiek maken pas na geheimen-/git-geschiedenisscan (`ADMIN_KEY`, tokens, `.bak`/`.dev.vars`), auth-check op alle interne routes, `LICENSE`, `SECURITY.md` en `README`.
5. **Optioneel**: `webSocketError`-handler in `TableObject` toevoegen die `syncAlarmAfterActivityChange` aanroept.

---

## 6. Externe Contacten & Werkwijze

* **BridgePlus (Euriell Quéran)**: Terugkoppeling gepland voor begin januari 2027 (na haar reis en de feestdagen).
* Lokaal werken in `~/MyBridge-tables` (Linux Mint).
* Wijzigingen verifiëren met `npx tsc --noEmit && npx wrangler deploy`.
* Houd de chatcontext licht: deel bij voorkeur `git diff` of gerichte vervangblokken in plaats van telkens volledige bestanden.