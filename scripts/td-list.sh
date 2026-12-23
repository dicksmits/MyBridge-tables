#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER (bijv. https://tables.my-bridge.workers.dev)}"
: "${ADMIN_KEY:?Zet ADMIN_KEY}"

curl -sS -f "$WORKER/superadmin/tds" \
  -H "X-Admin-Key: $ADMIN_KEY" | jq .
