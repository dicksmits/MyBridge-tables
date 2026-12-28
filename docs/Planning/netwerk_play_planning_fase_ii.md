# Netwerk Play Planning – Fase II

Dit document bevat het overzicht van de huidige netwerkimplementatie voor **MyBridge**, de nog ontbrekende onderdelen en een voorgestelde volgorde voor de verdere ontwikkeling richting een compleet bridgeplatform.

---

## 1. Huidige status (de basis staat)

De kern van de netwerklaag is operationeel en getest op hybride tafels (mensen + bots):

* **Protocol & synchronisatie:** Eén geünificeerd WebSocket v1-protocol met `snapshot`, `event`, `reqId`-deduplicatie, `lastSeq`-herstel en `robotMeta` (met `epoch`).
* **Spelverloop:** Volledige cyclus `WAITING_FOR_PLAYERS` → `BIDDING` → `OPENING_LEAD` → `PLAYING` → volgende bord, met backend-validatie in `TableObject` (`resolveActingSeat`, `canActForTurn`).
* **Hybride tafels (mens + bot):** Menselijke spelers treden via `executorHands` op als executor voor robots. De frontend bevat een automatische bied- en speelloop (hergebruik van de Daily Challenge-engine) en de backend ondersteunt de uitzondering voor **leider → dummy** (ook wanneer de dummy een menselijke speler is).
* **Race-condition bescherming:**
  * `applyLiveTableInfo` overschrijft na WebSocket-sync geen `phase`, `boardNo` of `seats` meer.
  * `mergeRobotMeta` voorkomt dat verouderde HTTP-antwoorden met een lagere `epoch` of lege waarden nieuwere `robotMeta` terugdraaien.
  * `executorHands` blijft behouden op tussentijdse snapshots zonder dat veld.
  * Dedupe-sleutel voor automatische robotacties bevat het slagnummer, zodat opeenvolgende slagen met dezelfde `trickLen` en `turn` correct doorlopen.

---

## 2. Geïdentificeerde ontbrekende onderdelen (eigen lijst)

### Spelerservaring aan tafel
* **Alerts & uitleg:** Backend-basis voor `alert` en `alertText` (alleen naar tegenstanders) is aanwezig. In de UI moeten de invoer, het tonen bij het bod en een klikbare "vraag om uitleg" nog volledig worden afgerond.
* **Chat:** Tafelchat (eigen tafel) en eventueel privé-/lobbychat.
* **Toeschouwers (`spec`):** De rol bestaat al in het protocol. UI voor meekijken (opties: geen kaarten / één hand / open tafel na afloop of met vertraging) en instellingen per tafel ontbreken nog.
* **Sessieoverzicht (casual tafels):** Lijst van gespeelde borden met contract, resultaat, score (NS/OW), replay/doorbladeren en optionele export (bijv. PBN/LIN/PDF).

### Toernooien & wedstrijdformaten
* **Vastleggen & doorzoeken resultaten:** Persistente opslag (bijv. Cloudflare D1 of KV naast Durable Objects) met zoek-/filterfuncties op datum, speler, paar, bordnummer en spelvorm.
* **Toernooiorganisatie:** Inschrijven/afmelden, omgaan met oneven aantal paren (stilzit/bye of robotpaar), presentatie van resultaten en een keuze voor **robot-hosting** (zie sectie 3).
* **4-tallenwedstrijden (IMPs):** Twee gekoppelde tafels met dezelfde spellen, open/gesloten kamer, live IMP-vergelijking en optioneel wisselen van lijn halverwege.
* **Zwitsers schema (Swiss):** Rondes automatisch indelen op basis van VP/tussenstand zonder dubbele ontmoetingen.

### TD, UI & documentatie
* **TD-scherm:** Duidelijkere presentatie, vaste/logischere plek voor de TD-knop in de UI, plus snelle acties (tijd/pauze, arbitrale score, speler vervangen, undo/herstel bod of kaart).
* **Uitleg in de UI:** Korte onboarding/tooltips (bijv. hoe je een bot toevoegt, wat een executor doet, hoe alerts werken).
* **Default voor de worker URL:** Centraal op één plek (env-var / config) vastleggen zodat forkers en testers altijd de juiste backend gebruiken.
* **Handleiding eigen opzet:** Stap-voor-stap deployment voor een eigen Cloudflare-account met `MyBridge-tables` (`wrangler.toml`, `ADMIN_KEY`, bindings, CORS, frontend-config).

---

## 3. Aanvullende aandachtspunten

### Spelregels & afhandeling aan tafel
* **Claims & concessies (volledige UI-flow):** De backend heeft al een begin (`pendingClaim`), maar accepteren/weigeren door tegenstanders en correcte score-afhandeling bij deels afgewezen claims moeten waterdicht zijn.
* **Undo / terugnemen:** Zowel vriendschappelijk (met akkoord tegenstanders op casual tafels) als afgedwongen door de TD.
* **Tijdlimieten & timeouts:** `syncTurnTimer` staat er al; bepaal het gedrag als een menselijke speler stilvalt (waarschuwing, auto-pass/speel of overname door bot/vervanger).
* **Kwetsbaarheid & telling per spelvorm:** Controleer bordnummering, gever en kwetsbaarheid (paren/MP, viertallen/IMP, Patton, enz.).
* **Systeemkaarten / conventies:** Korte beschrijving per paar (bijv. 5-kaart hoog, 1SA 15–17, Multi/Muiderberg) die tegenstanders kunnen inzien.

### Verbinding & robuustheid (netwerklaag)
* **Reconnect & tabblad-herstel:** Automatische rejoin met opgeslagen token + `lastSeq` na F5, wisseling wifi/4G of slapend mobiel tabblad.
* **Executor-overdracht:** Automatische overheveling van een robot-executor naar een andere verbonden menselijke speler bij disconnect, en terug wanneer er weer voldoende mensen zijn.
* **Rate limiting & opschoning:** Basisbescherming op WebSocket-berichten, aanmaken van tafels en opschonen van oude/inactieve tafels (TTL / garbage collection in Durable Objects).
* **Debug-weergave opruimen:** `executorHands` en de extra rij robotkaarten achter een debug-toggle plaatsen zodat echte tafels rustig en eerlijk blijven.

### Toernooi-specifieke architectuurkeuzes
* **Robot-hosting in toernooien:**
  1. **Browser-executor (huidige aanpak):** Nul extra serverkosten en direct hergebruik van de bestaande AI, maar vereist automatische overdracht bij uitval van de executor-browser.
  2. **Server-side bot (Worker/Service):** Altijd online en onafhankelijk van spelersbrowsers, maar vereist het draaien of aanroepen van de bied-/speel-engine aan de serverkant.
* **Scoring & berekeningsmodule:** Losse, goed geteste module voor MP (%), IMP, VP (WBF-schaal), gemiddelden en arbitrale scores (bijv. 60/40).

### Praktisch & kwaliteit
* **PBN / LIN export & import:** Voor nabespreken, delen of inladen van vooraf gespeelde borden (clubspellen).
* **Mobiel & tablet layout:** Biedbox, eigen hand en dummy/executor-hand prettig bruikbaar op kleinere schermen.
* **Basis-logging / monitoring:** Eenvoudig inzicht in `FORBIDDEN`, `NOT_YOUR_TURN` en disconnect-pieken zonder handmatige traces.

---

## 4. Voorgestelde fasering

### Fase 2A – Casual tafels afronden (korte klap)
* Default worker URL centraal vastleggen.
* Debug-toggle toevoegen voor `executorHands` (extra rij robotkaarten).
* Reconnect & automatische executor-overdracht testen en aanscherpen.
* Alerts & uitleg in de UI afronden.
* Tafelchat toevoegen.
* Eenvoudig sessieoverzicht voor gespeelde borden aan een casual tafel.

### Fase 2B – Persistente opslag & TD-verbeteringen
* Cloudflare D1 (of KV) toevoegen voor opslag en doorzoeken van bord- en sessieresultaten.
* TD-knop verhuizen en TD-scherm duidelijker inrichten (pauze, arbitrale score, speler vervangen, undo).
* Volledige UI-flow voor `claim` en `undo`.
* Timeout-gedrag afronden.

### Fase 2C – Toeschouwers & documentatie
* `spec`-UI voor toeschouwers bouwen en instelbaar maken per tafel.
* Korte uitleg/tooltips in de UI.
* Handleiding voor eigen Cloudflare-opzet met `MyBridge-tables` schrijven.

### Fase 2D – Toernooien (groter blok)
* Inschrijving, oneven aantal paren (stilzit/robot-keuze) en **paren (MP)** als eerste toernooivorm.
* Losse scoring-module (MP, IMP, VP, arbitrale scores) en PBN/LIN export.
* **4-tallenwedstrijden (IMPs)** met gekoppelde open/gesloten tafels.
* **Zwitsers schema (Swiss)** met automatische ronde-indeling.