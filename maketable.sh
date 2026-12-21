#!/bin/bash	

WORKER="https://<jouw-worker-domein>"
ADMIN_KEY="<JOUW_ADMIN_KEY>"
APP_URL="http://localhost:5173/"

RESP=$(curl -sS -X POST "$WORKER/tables" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_KEY")

TABLE=$(echo "$RESP" | jq -r '.tableId')
ENC_SERVER=$(jq -rn --arg s "$WORKER" '$s|@uri')

for SEAT in N O Z W spec; do
  TOK=$(echo "$RESP" | jq -r --arg s "$SEAT" '.tokens[$s]')
  echo "$SEAT: ${APP_URL}?debug=1#server=${ENC_SERVER}&table=${TABLE}&token=${TOK}"
done
