#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER}"
: "${ADMIN_KEY:?Zet ADMIN_KEY}"

if [ "$#" -lt 4 ]; then
  echo "Gebruik: $0 <tdId> <email> <password> <name...>" >&2
  exit 1
fi

TD_ID="$1"
EMAIL="$2"
PASSWORD="$3"
shift 3
NAME="$*"

PAYLOAD=$(jq -n \
  --arg tdId "$TD_ID" \
  --arg email "$EMAIL" \
  --arg password "$PASSWORD" \
  --arg name "$NAME" \
  '{tdId: $tdId, email: $email, password: $password, name: $name}')

curl -sS -f -X POST "$WORKER/superadmin/tds" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -d "$PAYLOAD" | jq .
