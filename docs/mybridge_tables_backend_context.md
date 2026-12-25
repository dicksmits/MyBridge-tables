# MyBridge-tables — Backend Context

*Laatst bijgewerkt: 25 december 2026*  
*Status: Fase 1 (authoritative server-side scoring & idempotente uitslagdoorgifte) geïmplementeerd en geverifieerd.*

---

## 1. Architectuur & Bron van Waarheid

`MyBridge-tables` draait op **Cloudflare Workers** met **Durable Objects (DO)**:

* **`TableObject`** (`src/index.ts`, ondersteund door `src/tableEngine.ts` en `src/scoring.ts`):  
  De enige bron van waarheid voor een live speeltafel (bieden, uitspelen, dummy-privacy, forced singleton auto-play, alert/claim-flows, `declarerHand`, `tricksWon`, `vulnerable` en eindscore van een bord).
* **`TournamentObject`** (`src/tournamentObject.ts`):  
  De enige bron van waarheid voor een toernooi: paren, beweging/schema, borden, DD-data, PBN-export, vlaggen, opgeslagen borduitslagen (`board_results`) en (toekomstige) ranglijstberekening voor Paren (MP%), Butler (IMP) en Viertallen (Teams/VP).
* **`RegistryObject` (`global`)**:  
  Houdt alleen het overzicht bij voor `GET /tournaments` (`title`, `status`: `"draft" | "active" | "paused" | "finished"`, `currentRound`, `totalRounds`, `ownerTdId`).

### Opslag & Retentie
* **Durable Object-storage (`this.ctx.storage`):** persistent (blijft behouden bij Worker-redeploys en na 24 uur).
  * **Casual tafels** (`managedByTournament: false`): `alarm()` zet een tafel na `TABLE_IDLE_MINUTES` op `inactive` en ruimt na `TABLE_PURGE_HOURS` (standaard 24 uur) op via `deleteAll()`.
  * **Toernooitafels** (`managedByTournament: true`): automatisch opruimen via `alarm()` is uitgeschakeld.
  * **Toernooien (`TournamentObject`):** blijven na `/finish` persistent in DO-storage staan tot ze expliciet worden gearchiveerd of verwijderd.
* **Aanbevolen toekomstige opslagstrategie (Cloudflare):**
  * **R2:** archivering na `/finish` (`standings.json`, `export.pbn`, `dd.json`).
  * **D1:** optioneel voor toernooi-overstijgende historie, zoeken en rapportages.
  * **KV:** niet gebruiken voor scores; hooguit voor lichte, weinig veranderende publieke metadata.

---

## 2. Fase 1 — Wat is gerealiseerd

### 2.1 `src/protocol.ts`
Toegevoegd voor achterwaarts compatibele kwetsbaarheid en officiële borduitslagen:

```ts
export type Vulnerability = "none" | "NS" | "EW" | "both";

export interface BoardResultPayload {
  boardNo: number;
  contract: string | null;       // bijv. "4♠", "3SA", of null (rondpas)
  declarer: Seat | null;         // "N" | "O" | "Z" | "W" | null
  doubled?: "X" | "XX";
  tricksWon: { NS: number; EW: number };
  vulnerable: Vulnerability;
  scoreNS: number;               // + voor NZ, - voor OW
  source: "tricks" | "claim";
}
```

* `snapshot` in `ServerMessage` stuurt nu optioneel `vulnerable?: Vulnerability` mee.
* Het `board_finished`-event gebruikt `BoardResultPayload`.

### 2.2 `src/scoring.ts` (nieuwe pure module)
Eén gedeelde score-engine in de Worker:
* `vulnerabilityForBoard(boardNo: number): Vulnerability` (standaard duplicate-rotatie over 16 spellen).
* `isSeatVulnerable(seat: Seat, vulnerable: Vulnerability): boolean`.
* `calculateBoardScoreNS(input: ScoreInput): number` — ondersteunt:
  * rondpas (`0`),
  * deelscore, manche en klein/groot slem (inclusief bonus),
  * double (`X`) en redouble (`XX`) voor maak- en strafpunten,
  * normale afsluiting (13e slag) en geaccepteerde claims (`source: "claim"`).

### 2.3 `TableObject` (`src/index.ts`)
* `TableState` uitgebreid met optionele toernooi-context:
  * `tournamentId?: string`
  * `round?: number`
  * `matchId?: string`
  * `room?: "open" | "closed"`
  * `lastReportedBoardKey?: string`
* `sendSnapshot(...)` stuurt `vulnerable: vulnerabilityForBoard(state.boardNo)` mee.
* Helper `extractContractMeta(state)` haalt contract en eventuele `X`/`XX` uit `state.contract` en `state.auction`.
* Helper `finalizeBoard(state, source: "tricks" | "claim")`:
  1. Berekent `scoreNS` met `calculateBoardScoreNS(...)`.
  2. Zendt `board_finished` uit met `BoardResultPayload`.
  3. Stuurt bij `lifecycle?.managedByTournament && tournamentId` een idempotente `POST` naar `TOURNAMENT_OBJECT` (`https://internal/record-board-result`) met sleutel `${tableId}:${round ?? 0}:${boardNo}` en header `Idempotency-Key` (plus `X-Admin-Key` indien aanwezig).
  4. Blokkeert de tafelactie niet bij een mislukte interne call; zet `lastReportedBoardKey` alleen bij `res.ok`.
* Aangeroepen vanuit:
  * **Geaccepteerde claim** (`claim_response` → `finalizeBoard(state, "claim")`).
  * **Normaal einde** (`play`-handler zodra `state.phase === "BOARD_FINISHED"` → `finalizeBoard(state, "tricks")` + `broadcastSnapshots(state)`).

### 2.4 `TournamentObject` (`src/tournamentObject.ts`)
* **Auth (`authorizeAdmin`):** accepteert `X-Auth-Role: superadmin`, `X-Auth-Role: td` (met `X-TD-Id`) en directe `X-Admin-Key`.
* **Nieuwe routes (na de algemene auth-check op regel 258):**
  * `GET /board-results` — retourneert `{ ok: true, count, results }` vanuit DO-storage key `"board_results"`.
  * `POST /record-board-result` — valideert `idempotencyKey` (body, header `Idempotency-Key`, of fallback `${tableId}:${round ?? 1}:${boardNo}`), slaat de uitslag op onder `"board_results"` en retourneert:
    * eerste keer: `{ ok: true, deduplicated: false, key }`
    * herhaalde call: `{ ok: true, deduplicated: true, key }`
* **Geverifieerd in productie (25 december 2026):**
  * Call 1 met `test-t1:1:1` → `HTTP 200`, `{"ok":true,"deduplicated":false,"key":"test-t1:1:1"}`
  * Call 2 met `test-t1:1:1` → `HTTP 200`, `{"ok":true,"deduplicated":true,"key":"test-t1:1:1"}`
  * `GET /board-results` → `count: 1` met correcte `scoreNS: 400`.

### 2.5 Frontend-afspraak (overgangsfase)
* Gebruik `snapshot.vulnerable` en `board_finished.payload.scoreNS` wanneer de Worker deze meestuurt.
* Gebruik `vulnerabilityForBoard(boardNo)` en `calculateScore(...)` in de frontend uitsluitend als fallback voor offline/lokale previews of oudere tafels.

---

## 3. Datamodel voor Toekomstige Scoringsvormen

De spelscore `scoreNS` is identiek voor Paren, Butler en Viertallen. Alle drie zijn in `TournamentObject` af te leiden uit de opgeslagen `board_results`:

| Vorm | Vergelijking in `TournamentObject` | Benodigde extra velden |
| :--- | :--- | :--- |
| **Paren (MP)** | Vergelijk `scoreNS` met alle andere paren op hetzelfde bord → `%` | `nsPairId`, `ewPairId` |
| **Butler (IMP)** | Datum-score (getrimd gemiddelde) → verschil omrekenen naar IMP's | `nsPairId`, `ewPairId`, `computeButlerDatum`, `pointsToImp` |
| **Viertallen (Teams)** | Verschil `open` vs. `closed` kamer → IMP's → VP's (WBF 20-0) | `room: "open" \| "closed"`, `matchId`, `pointsToImp`, `impDiffToVp` |

---

## 4. Routekaart (Volgende Fasen)

### Fase 1 — Afronding & Hygiëne
* Unit-tests toevoegen voor `src/scoring.ts` (rondpas, `X`/`XX`, kwetsbaarheid, claim-slagen).
* Test-record `test-t1:1:1` en tijdelijke `.bak`-bestanden (zoals `src/tournamentObject.ts.phase1.bak`) opruimen.
* Eerste ranglijst-/standberekening bouwen in `TournamentObject` op basis van `board_results`.

### Fase 2 — Casual Spel Ontsluiten (zelfde `TableObject`)
* `POST /tables` optioneel laten accepteren: `{ title?, isPublic?, seats? }`.
* Eenvoudige deel-/lobby-flow (1 tafel-link of 4 stoel-links; optioneel `GET /tables/open` zonder tokens te lekken).
* Bij casual tafels (`!lifecycle?.managedByTournament`) na een voltooid bord de `dealer` en kwetsbaarheid netjes doorschuiven.

### Fase 3 — Robots (mix mens & robot)
* `SeatInfo.isRobot` bestaat al in het datamodel.
* **Toernooien / serieuze tafels:** robots **server-side** draaien (in Worker of losse bot-service met eigen stoeltoken over WebSocket), zodat geheime kaarten niet naar menselijke browsers lekken.
* **Casual / oefentafels (korte route):** eventueel de bestaande browser-robot gebruiken met één expliciete *executor* per robotstoel; `TableObject` blijft scheidsrechter op regels, beurt en `seq`.
* Zorgen dat robots een `claim_response` sturen en bij `alertText` dezelfde privacyregels respecteren als mensen.

### Fase 4 — Analyse, Export & Publieke Repo
* **Double Dummy & PBN-export:** DD buiten de Worker draaien, koppelen aan `boardNo` + deal-hash in `TournamentObject`, exporteren als geldige PBN.
* **Publiek maken:** pas na een volledige geheimen-/git-geschiedenisscan (`ADMIN_KEY`, tokens, `.bak`/`.dev.vars`), auth-check op alle interne routes, en het toevoegen van `LICENSE`, `SECURITY.md` en `README`.