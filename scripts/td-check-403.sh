#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER}"
: "${ADMIN_KEY:?Zet ADMIN_KEY}"

if [ "$#" -ne 2 ]; then
  echo "Gebruik: $0 <tournamentId> <tdId>" >&2
  exit 1
fi

TOURNAMENT_ID="$1"
TD_ID="$2"
EMAIL="${TD_ID}@example.invalid"
PASS="TmpPass!2026"

cleanup() {
  curl -sS -X DELETE "$WORKER/superadmin/tds/$TD_ID" \
    -H "X-Admin-Key: $ADMIN_KEY" >/dev/null || true
}
trap cleanup EXIT

curl -sS -f -X POST "$WORKER/superadmin/tds" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -d "$(jq -n --arg id "$TD_ID" --arg em "$EMAIL" --arg pw "$PASS" \
    '{tdId: $id, email: $em, password: $pw, name: "Temp TD"}')" >/dev/null

TOKEN=$(curl -sS -f -X POST "$WORKER/td/login" \
  -H "Content-Type: application/json" \
  -d "$(jq -n --arg em "$EMAIL" --arg pw "$PASS" '{email: $em, password: $pw}')" \
  | jq -r '.tdToken')

STATUS=$(curl -sS -o /dev/null -w "%{http_code}" \
  "$WORKER/tournaments/$TOURNAMENT_ID/exports/session.pbn" \
  -H "Authorization: Bearer $TOKEN")

echo "Status op $TOURNAMENT_ID als $TD_ID: $STATUS"
[ "$STATUS" -eq 403 ]
