# Admin-handleiding — MyBridge-tables

Compacte checklist voor beheerders die een eigen **MyBridge-tables** Worker-instantie beheren en controleren.

## 1. Snelle rooktest (Challenge / Daylong endpoints)
Vervang `<WORKER_URL>` door de URL van jouw instantie:

```bash
WORKER="<WORKER_URL>"

# 1. Bord twee keer ophalen -> H1 en H2 moeten identiek zijn
H1=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
H2=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
echo "H1=$H1"
echo "H2=$H2"

# 2. Eerste inzending -> duplicate: false
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 3. Tweede inzending (exact gelijk) -> duplicate: true
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 4. Tussenstand -> HTTP 200 met ok: true
curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1/standings"
echo
```

## 2. `ADMIN_KEY` roteren
1. Stel een nieuwe secret-waarde in op de Worker:
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
2. De frontend hoeft **niet** opnieuw gebouwd of aangepast te worden.
3. Draai de rooktest hierboven om te bevestigen dat interne DO-calls weer `200 OK` geven.

## 3. Veelvoorkomende problemen (Troubleshooting)
| Symptoom | Waarschijnlijke oorzaak | Oplossing |
| --- | --- | --- |
| `401 Niet geautoriseerd` op `/standings` of `H1 !== H2` | Interne call naar `REGISTRY_OBJECT` mist `X-Admin-Key` of `ADMIN_KEY` is niet gezet op de Worker | Zet `ADMIN_KEY` via `wrangler secret put ADMIN_KEY` en controleer dat de interne `regStub.fetch(...)`-calls de header meesturen |
| `INVALID_BOARD_HASH` bij `/submit` | Bord is opnieuw gegenereerd in plaats van uit cache gelezen, of frontend stuurt een oude hash mee | Controleer of `H1 === H2` en haal het bord opnieuw op in de UI |
| CORS-fout in de browser | Frontend-origin staat niet in de CORS-lijst van deze Worker-kopie | Voeg de exacte Pages-/domein-origin toe aan de Worker-configuratie en deploy opnieuw |
| Frontend praat met verkeerde instantie | Oude `tdWorkerUrl` opgeslagen in `playerPreferences` | Overschrijf of wis de opgeslagen URL in het Daylong-startvenster of onder Voorkeuren |