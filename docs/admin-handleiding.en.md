# Admin Guide — MyBridge-tables

Compact checklist for administrators managing and verifying their own **MyBridge-tables** Worker instance.

## 1. Health & Smoke Tests
Replace `<WORKER_URL>` with your instance URL:

```bash
WORKER="<WORKER_URL>"

# 0. Health / ping
curl -s "$WORKER/health" && echo
curl -s "$WORKER/ping" && echo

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

## 2. Cleaning Up Open Tables (Dry-Run / Manual)
The cron trigger (`*/15 * * * *`) automatically cleans up inactive open tables. For a manual check, use `scripts/cleanup_tables.sh` (requires `ADMIN_KEY` or a TD `Bearer` session):

```bash
export WORKER="<WORKER_URL>"
export ADMIN_KEY="<ADMIN_KEY>"
./scripts/cleanup_tables.sh
```

## 3. Rotating `ADMIN_KEY`
1. Set a new secret value on the Worker:
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
2. The frontend does **not** need to be rebuilt or modified.
3. Run the smoke test above to confirm internal DO calls return `200 OK` again.

## 4. Troubleshooting
| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `401` on `/standings` or `H1 !== H2` | Internal call to `REGISTRY_OBJECT` lacks `X-Admin-Key` or `ADMIN_KEY` is unset | Set `ADMIN_KEY` with `wrangler secret put ADMIN_KEY` and verify internal `regStub.fetch(...)` calls send the header |
| `401 UNAUTHORIZED` on `/visibility` or `/seats/:seat/robot` | Missing, invalid, or `spec` token in `X-Seat-Token`, or missing TD/admin auth on a tournament table | Send a valid player `X-Seat-Token` (`N`/`O`/`Z`/`W`) for casual tables or `X-Admin-Key`/`Bearer` for tournament tables |
| `403 TOURNAMENT_TABLE_FORBIDDEN` on `/visibility` | Attempt to toggle `isOpen` on a tournament table | Open/Private toggle is only allowed on casual tables (`managedByTournament: false`) |
| `INVALID_BOARD_HASH` on `/submit` | Board was regenerated instead of served from cache, or frontend sent an outdated hash | Verify `H1 === H2` and reload the board in the UI |
| CORS error (`Missing Allow Header`) in browser | Origin missing from `ALLOWED_ORIGINS` or Worker not yet redeployed with `X-Seat-Token` in `CORS_ALLOW_HEADERS` | Check `src/index.ts` and redeploy with `npx wrangler deploy` |
| Frontend talks to the wrong instance | Old `tdWorkerUrl` saved in `playerPreferences` | Overwrite or clear the saved URL in the Daylong start modal or Preferences |
