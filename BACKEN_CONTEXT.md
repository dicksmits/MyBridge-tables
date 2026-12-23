# MyBridge-tables — Backend Context & Startdocument

Gebruik dit document als eerste context in een nieuwe chatsessie zodat we direct verder kunnen waar we gebleven zijn.

## 1. Architectuur & Belangrijkste Bestanden
De backend draait op Cloudflare Workers + Durable Objects (`MyBridge-tables`):
- **`src/index.ts`**: Hoofdrouter, CORS, admin-key validatie en de **`TableObject`** Durable Object (beheert individuele tafels, WebSockets, fases, zetten, `events` en `seats`).
- **`src/tournamentObject.ts`**: **`TournamentObject`** Durable Object (beheert inschrijvingen/paren, speelschema's/movements, rondegeneratie, tafels, pauzeren/hervatten, flags en `/finish`).
- **`src/registryObject.ts`**: **`RegistryObject`** voor het globale overzicht van toernooien (`GET /tournaments`).
- **`src/protocol.ts`**: Gedeelde types voor WebSocket-berichten en `SeatInfo`.
- **`src/tableEngine.ts`**: Bridge-spelregels (bieden, spelen, slagen, fases).

De frontend (`TdDashboard.tsx` en de speler-UI) wordt gescheiden ontwikkeld in AI Studio en communiceert uitsluitend via HTTP- en WebSocket-contracten.

## 2. Huidige Status (Wat werkt en is geverifieerd)
- **Stoelnamen & Fallback (`resolveSeatName`)**:
  - `src/index.ts` gebruikt `normalizeNonPlaceholderName` en `resolveSeatName`.
  - Een placeholder `"Speler"` in het `hello`-bericht wordt genegeerd als `state.seats[seat].name` al gevuld is.
  - Ook in `webSocketClose` blijft de echte stoelnaam behouden in `seat_changed`.
- **Naam-propagatie bij `/init`**:
  - `TableObject`'s `POST /init` accepteert optioneel `seats: Partial<Record<Seat, { name?: string; isRobot?: boolean }>>`.
  - `TournamentObject` stuurt in zowel `POST /rounds/:n/generate` als `POST /tables/assign` de toegewezen stoelnamen direct mee naar `TableObject`.
  - Geverifieerd met testtoernooi: `welcome` en `seat_changed` tonen direct de echte namen (bijv. `aaaa`, `gggg`, `bbbb`, `hhhh`).
- **Howell / ontbrekende paren diagnose**:
  - `POST /rounds/:n/generate` geeft nu `missingPairKeys: string[]` en `warnings: string[]` terug in de JSON-respons wanneer `nsPairKey`/`ewPairKey` in het schema niet voorkomen in `state.pairs`.
- **Bekend klein aandachtspunt**:
  - Bij een verse join met `lastSeq: 0` kan `event#1` (`seat_changed`) twee keer kort na elkaar binnenkomen (door de replay-check). Functioneel niet blokkerend.

## 3. Belangrijkste Endpoints (`TournamentObject`)
Alle admin-endpoints vereisen header `X-Admin-Key: $ADMIN_KEY`.
- `GET /tournaments/:id/status` — Status, `currentRound`, `totalRounds`, `pairs`, `movement`, `tables`, `flagCount`.
- `POST /tournaments/:id/init` — Initialiseer toernooi (`title`, `totalRounds`).
- `POST /tournaments/:id/pairs` — Registreer paren (`{ pairs: TournamentPair[] }`). **Let op:** `pairKey` moet exact matchen met `nsPairKey`/`ewPairKey` in het schema (bijv. `P-1`..`P-6` bij Howell).
- `POST /tournaments/:id/movement` — Sla het speelschema (`ronden`, `tafels`) op.
- `POST /tournaments/:id/rounds/:n/generate` — Genereer tafels & tokens voor ronde `n` (`{ initTables: true, tablePrefix: "T" }`). Retourneert `{ ok, round, generatedTables, tokensByTable, missingPairKeys, warnings }`.
- `POST /tournaments/:id/tables/assign` — Losse tafel toewijzen en initialiseren.
- `POST /tournaments/:id/pause-all` / `resume-all` — Alle tafels pauzeren of hervatten.
- `POST /tournaments/:id/finish` — Sluit toernooi af (`status: "finished"`, tafels `"assigned"` -> `"completed"`).
- `POST /tournaments/:id/flags` — Review-flag registreren voor de wedstrijdleider.

## 4. Openstaande Stappen & Volgende Focus
1. **Frontend-koppeling (Sessie 428 in AI Studio)**:
   - `TdDashboard.tsx` koppelen aan `POST /rounds/:n/generate`, `pause-all`, `resume-all`, en weergave van tafels/flags.
   - Automatische paren-sync (`POST /pairs`) in `TdDashboard.tsx` vóór rondegeneratie zodat de TD dit nooit handmatig via `curl` hoeft te doen.
   - `missingPairKeys` / `warnings` tonen in de TD-UI.
2. **Online speler-flow (ruggengraat)**:
   - Vaste speler-identiteit per toernooi (`pairToken` of `player1Token`/`player2Token`) zodat online spelers één link voor de hele avond kunnen gebruiken en bij een rondewissel automatisch doorschakelen naar de volgende tafel.
   - Nieuw endpoint om de actuele tafel/stoel/token van een speler op te vragen (bijv. `GET /tournaments/:id/player-seat?token=...`).

## 5. Werkwijze & Afspraak
- Lokaal werken in `~/MyBridge-tables` (Linux Mint).
- Wijzigingen bij voorkeur via `npx tsc --noEmit && npx wrangler deploy` verifiëren.
- Houd de chatcontext licht: deel bij voorkeur `git diff` of gerichte codeblokken in plaats van telkens volledige bestanden.