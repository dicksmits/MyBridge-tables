#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER}"
: "${ADMIN_KEY:?Zet ADMIN_KEY}"

if [ "$#" -ne 1 ]; then
  echo "Gebruik: $0 <tdId>" >&2
  exit 1
fi

TD_ID="$1"

curl -sS -f -X DELETE "$WORKER/superadmin/tds/$TD_ID" \
  -H "X-Admin-Key: $ADMIN_KEY" | jq .
