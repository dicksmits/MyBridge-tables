# MyBridge-tables — Backend Context & Startdocument

Gebruik dit document als eerste context in een nieuwe chatsessie zodat we direct verder kunnen waar we gebleven zijn.

## 1. Architectuur & Belangrijkste Bestanden

De backend draait op Cloudflare Workers + Durable Objects (`MyBridge-tables`):

* **`src/index.ts`**: Hoofdrouter, CORS, admin-key validatie en de **`TableObject`** Durable Object (beheert individuele tafels, WebSockets, fases, zetten, `events`, `seats`, `/notify` en de tafel-lifecycle/alarms).
  * `/tournaments/:id/*` wordt zonder voorafgaande admin-check doorgestuurd naar `TournamentObject` (met behoud van queryparameters via `request.url` en `withCors`). Auth gebeurt binnen `TournamentObject`.
* **`src/tournamentObject.ts`**: **`TournamentObject`** Durable Object (beheert inschrijvingen/paren, vaste spelerstokens, `mode` (`"physical"` vs. `"online"`), persistente `boards`, speelschema's/movements, rondegeneratie, tafeltokens, `round_changed`-notificaties, pauzeren/hervatten, flags, `/finish` en PBN-exports).
* **`src/deals.ts`**: Gedeelde module en integratielaag voor bordgeneratie, gever/kwetsbaarheid-cyclus, normalisatie naar strikt PBN en PBN-`Deal`-opmaak (`N:...`), gebouwd op de bestaande RNG/schud- en audit-logica.
* **`src/shuffle.ts` & `src/random.ts`**: Gedeelde deck-opbouw, shuffling, FNV-1a hashing en `dealHandsWithAudit()` (`algorithm`, `verificationHash`, `timestamp`, `seed`, `legalReference`). `src/shuffle.ts` is afkomstig uit `MyBridge` (licht aangepast voor backend-types) en blijft **ongewijzigd** om een tweesporenbeleid te voorkomen.
* **`src/registryObject.ts`**: **`RegistryObject`** voor het globale overzicht van toernooien (`GET /tournaments`).
* **`src/protocol.ts`**: Gedeelde types voor WebSocket-berichten en `SeatInfo`.
* **`src/tableEngine.ts`**: Bridge-spelregels (bieden, spelen, slagen, fases).
* **`wrangler.jsonc`**: Configuratie van bindings en omgevingsvariabelen (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`).

De frontend (`TdDashboard.tsx` en de speler-UI) wordt gescheiden ontwikkeld in AI Studio en communiceert uitsluitend via HTTP- en WebSocket-contracten.

## 2. Huidige Status (Wat werkt en is geverifieerd)

* **Stoelnamen & Fallback (`resolveSeatName`)**:
  * `src/index.ts` gebruikt `normalizeNonPlaceholderName` en `resolveSeatName`.
  * Een placeholder `"Speler"` in het `hello`-bericht wordt genegeerd als `state.seats[seat].name` al gevuld is.
  * Ook in `webSocketClose` blijft de echte stoelnaam behouden in `seat_changed`.
* **Naam-propagatie bij `/init`**:
  * `TableObject`'s `POST /init` accepteert optioneel `seats: Partial<Record<Seat, { name?: string; isRobot?: boolean }>>`.
  * `TournamentObject` stuurt in zowel `POST /rounds/:n/generate` als `POST /tables/assign` de toegewezen stoelnamen direct mee naar `TableObject`.
* **Howell / ontbrekende paren diagnose**:
  * `POST /rounds/:n/generate` geeft `missingPairKeys: string[]` en `warnings: string[]` terug in de JSON-respons wanneer `nsPairKey`/`ewPairKey` in het schema niet voorkomen in `state.pairs`.
* **Vaste speler-identiteit & automatisch doorschuiven (ruggegraat)**:
  * `TournamentPair` bevat `player1Token` en `player2Token` (`ptk_...`), automatisch aangemaakt in `POST /pairs` en behouden bij her-opslaan.
  * `TournamentState` slaat actuele `tableTokens` op per tafel (`POST /rounds/:n/generate` en `POST /tables/assign`).
  * Publiek endpoint **`GET /tournaments/:id/player-seat?token=<spelerToken>`** (staat vóór `authorizeAdmin` in `TournamentObject`). Retourneert `{ tournamentId, round, tableId, seat, tableToken, name, status }` — of `status: "waiting"` / `"completed"` met `tableId: null` als de speler niet in de huidige ronde speelt.
  * Frontend **Sessie 429** is gekoppeld en **Sessie 430** werkt end-to-end: automatische rondewissel via WebSocket zonder handmatige F5.
* **WebSocket-push bij rondewissel (`round_changed`)**:
  * `TableObject` heeft admin-endpoint **`POST /notify`**, dat een JSON-bericht (`{ type: "round_changed", tournamentId, round, ts }`) uitzendt naar alle open WebSockets op die tafel (`this.ctx.getWebSockets()`).
  * `TournamentObject` roept na `POST /rounds/:n/generate` via `forwardTableAdmin(..., "/notify", ...)` met `Promise.allSettled` alle relevante tafels aan (oude én nieuwe).
* **Online vs. Fysiek & Gedeelde PBN-Deals**:
  * `src/deals.ts` gebruikt `dealHandsWithAudit()` uit `src/shuffle.ts` (enkele schudbeurt per bord met `verificationHash`, zonder dubbele shuffle).
  * `TournamentState` ondersteunt `mode` (`"physical"` | `"online"`) en persistente `boards` in PBN-`Deal`-formaat.
  * Bij `mode === "online"` krijgen alle actieve tafels in ronde `n` dezelfde borden (`(round - 1) * spellenPerRonde + 1` t/m `round * spellenPerRonde`).
  * `pairExportMatch` in `src/tournamentObject.ts` is aangepast voor flexibele veldnamen in `StoredMovementRound` / `StoredMovementTable` (`ronde`/`round`, `noordZuid`/`nsPairKey`, `oostWest`/`ewPairKey`).
  * Double Dummy (DD)-berekening gebeurt post-tournament in de TD-frontend en wordt via `POST /boards/dd` teruggekoppeld.
* **Strikte PBN-standaard & grens met `src/shuffle.ts`**:
  * In opgeslagen borden (`state.boards`) en PBN-exports gelden uitsluitend standaard Engelse PBN-symbolen: ranks `A, K, Q, J, T, 9..2`, seats/dealer `N, E, S, W` en kwetsbaarheid `None, NS, EW, All`.
  * `src/shuffle.ts` blijft intern Nederlandse weergave-strings (`♠, ♥, ♦, ♣` met `A, H, V, B, 10, 9..2`) leveren.
  * `src/deals.ts` is de **enige** normalisatielaag (`parseCard` / `normalizePbnRank` mapt `H -> K`, `V -> Q`, `B -> J`, `10/0 -> T`; `pbnDealer` mapt legacy `O -> E`, `Z -> S`).
* **Tafel-lifecycle & Alarms (`TABLE_IDLE_MINUTES` / `TABLE_PURGE_HOURS`)**:
  * Geverifieerd in `wrangler.jsonc` (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`) en `src/index.ts` (`getIdleMs`, `getPurgeMs` met veilige fallbacks van `30` min / `24` uur).
  * De `alarm()`-keten in `TableObject` werkt correct:
    * Actieve WebSockets aanwezig (`getWebSockets().length > 0`) → `deleteAlarm()`.
    * Toernooitafel (`meta.managedByTournament === true`) → `deleteAlarm()` (beheerd door toernooi-lifecycle).
    * `elapsed >= purgeMs` → `ctx.storage.deleteAll()` + opslaan van kleine `expired`-status in lifecycle-meta (geen nieuw alarm, geen loop).
    * `elapsed >= idleMs` → zet `state: "inactive"`, registreert `inactiveSince` en plant volgend alarm op `meta.lastActivityAt + purgeMs`.
    * Nog binnen idle-tijd → plant alarm op `meta.lastActivityAt + idleMs`.
  * Her-armen via `syncAlarmAfterActivityChange` draait bij `touchActivity`, tafel-aanmaak/reset én `webSocketClose`.
* **Bekende kleine aandachtspunten**:
  * Bij een verse join met `lastSeq: 0` kan `event#1` (`seat_changed`) twee keer kort na elkaar binnenkomen (door de replay-check). Functioneel niet blokkerend.
  * `TableObject` heeft nog geen aparte `webSocketError`-handler die `syncAlarmAfterActivityChange` aanroept bij een harde verbindingsbreuk zonder nette close.

## 3. Belangrijkste Endpoints (`TournamentObject` & `TableObject`)

Alle admin-endpoints vereisen header `X-Admin-Key: $ADMIN_KEY`. Het publieke lookup-endpoint `/player-seat` gebruikt het persoonlijke `playerToken` als sleutel.

* **`GET /tournaments/:id/player-seat?token=<spelerToken>`** *(publiek)* — Haalt de actuele tafel, stoel en `tableToken` op voor een speler in de huidige ronde.
* `GET /tournaments/:id/status` — Status, `currentRound`, `totalRounds`, `pairs`, `movement`, `tables`, `flagCount`.
* `POST /tournaments/:id/init` — Initialiseer toernooi (`title`, `totalRounds`, optioneel `mode`).
* `POST /tournaments/:id/pairs` — Registreer paren (`{ pairs: TournamentPair[] }`). Genereert/behoudt `player1Token` en `player2Token`.
* `POST /tournaments/:id/movement` — Sla het speelschema (`ronden`, `tafels`) op.
* `POST /tournaments/:id/boards/generate` — Genereert en legt borden idempotent vast op toernooiniveau (`count`, `overwrite`).
* `POST /tournaments/:id/boards/import` — Importeert vooraf gemaakte borden (beschermd tegen overschrijven/conflicten).
* `GET /tournaments/:id/boards` — Haalt de vastgelegde bordenlijst op.
* `POST /tournaments/:id/boards/dd` — Slaat door de TD-frontend berekende DD-resultaten (`optimumResultTable`, `optimumScore`, `engine`) op per bord.
* `GET /tournaments/:id/exports/session.pbn` — Exporteert de volledige zittings-PBN (inclusief optionele DD-tags).
* `GET /tournaments/:id/exports/pairs/:pairKey.pbn` — Exporteert de PBN met de spellen van een specifiek paar.
* `POST /tournaments/:id/rounds/:n/generate` — Genereer tafels & tokens voor ronde `n`, slaat `tableTokens` op en verstuurt `round_changed` via `/notify`.
* `POST /tournaments/:id/tables/assign` — Losse tafel toewijzen en initialiseren.
* `POST /tournaments/:id/pause-all` / `resume-all` — Alle tafels pauzeren of hervatten.
* `POST /tournaments/:id/finish` — Sluit toernooi af (`status: "finished"`, tafels `"assigned"` -> `"completed"`).
* `POST /tournaments/:id/flags` — Review-flag registreren voor de wedstrijdleider.
* **`POST /tables/:tableId/notify`** *(admin / intern)* — Broadcast een kort signaal (standaard `round_changed`) over alle actieve WebSockets van die tafel.

## 4. Openstaande Stappen & Volgende Focus

1. **Afronden PBN-typefix in `src/deals.ts`**: Los de resterende `TS2322`/`TS2345`-typefout rond `Seat`, `LocalSeat` en `pbnDealer` definitief op zodat `npx tsc --noEmit` groen is.
2. **Verificatie & Deploy**: Draai `npx tsc --noEmit && npx wrangler deploy` en test op een vers test-ID of `state.boards` uitsluitend `dealer` (`N/E/S/W`) en `deal` (`A, K, Q, J, T, 9..2`) bevat.
3. **TD-frontend koppeling**: DD-berekening na afloop aansluiten op `POST /boards/dd` en downloadknoppen toevoegen voor `session.pbn` en `pairs/:pairKey.pbn`.
4. **Uitbouw UI**: Inschrijf-/parenscherm (CSV/plakken) en live uitslagen/standen.
5. **Optioneel**: Voeg een `webSocketError`-handler toe in `TableObject` (`src/index.ts`) die `syncAlarmAfterActivityChange` aanroept.

## 5. Externe Contacten & Context

* **BridgePlus (Euriell Quéran)**: Terugkoppeling gepland voor begin januari 2027 (na haar reis en de feestdagen).

## 6. Werkwijze & Afspraak

* Lokaal werken in `~/MyBridge-tables` (Linux Mint).
* Wijzigingen verifiëren met `npx tsc --noEmit && npx wrangler deploy`.
* Houd de chatcontext licht: deel bij voorkeur `git diff` of gerichte vervangblokken in plaats van telkens volledige bestanden.
* Bij grotere milestones dit document bijwerken in GitHub.