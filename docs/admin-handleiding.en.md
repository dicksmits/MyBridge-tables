# Admin Guide — MyBridge-tables

Compact checklist for administrators operating and verifying a **MyBridge-tables** Worker instance.

## 1. Quick Smoke Test (Challenge / Daylong Endpoints)
Replace `<WORKER_URL>` with your instance URL:

```bash
WORKER="<WORKER_URL>"

# 1. Fetch board twice -> H1 and H2 must match
H1=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
H2=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
echo "H1=$H1"
echo "H2=$H2"

# 2. First submission -> duplicate: false
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 3. Second identical submission -> duplicate: true
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 4. Standings -> HTTP 200 with ok: true
curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1/standings"
echo
```

## 2. Rotating `ADMIN_KEY`
1. Update the Worker secret:
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
2. The frontend does **not** need to be rebuilt or updated.
3. Run the smoke test above to confirm internal Durable Object calls return `200 OK`.

## 3. Troubleshooting
| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `401 Unauthorized` on `/standings` or `H1 !== H2` | Internal `REGISTRY_OBJECT` call is missing `X-Admin-Key`, or `ADMIN_KEY` is not set on the Worker | Set `ADMIN_KEY` via `wrangler secret put ADMIN_KEY` and verify internal `regStub.fetch(...)` calls attach the header |
| `INVALID_BOARD_HASH` on `/submit` | Board was regenerated instead of read from cache, or client sent a stale hash | Confirm `H1 === H2` and refresh the board in the UI |
| CORS error in browser | Frontend origin is not allowed by this Worker instance | Add the exact Pages/domain origin to the Worker config and redeploy |
| Frontend talks to the wrong instance | Old `tdWorkerUrl` saved in `playerPreferences` | Overwrite or clear the URL in the Daylong start dialog or Preferences |