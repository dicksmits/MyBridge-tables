#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER (bijv. https://tables.my-bridge.workers.dev)}"

if [ "$#" -lt 1 ]; then
  echo "Gebruik: $0 <tournamentId> [boardNumbers...]" >&2
  exit 1
fi

TOURNAMENT_ID="$1"
shift || true

AUTH_ARGS=()
if [ -n "${TD_TOKEN:-}" ]; then
  AUTH_ARGS=(-H "Authorization: Bearer $TD_TOKEN")
elif [ -n "${ADMIN_KEY:-}" ]; then
  AUTH_ARGS=(-H "X-Admin-Key: $ADMIN_KEY")
else
  echo "Zet TD_TOKEN of ADMIN_KEY" >&2
  exit 1
fi

if [ "$#" -gt 0 ]; then
  BOARDS=("$@")
else
  BOARDS=(1)
fi

PAYLOAD=$(printf '%s\n' "${BOARDS[@]}" | jq -R '
  . as $b | {
    ($b): {
      engine: "smoke-test",
      optimumScore: "NS 420",
      optimumResultTable: {
        "N:NT": 10,
        "S:NT": 10,
        "N:♠": 10,
        "S:♠": 10
      }
    }
  }
' | jq -s '{ results: add }')

echo "1. Controleer PBN-export (K/Q/J/T)..."
PBN=$(curl -sS -f "$WORKER/tournaments/$TOURNAMENT_ID/exports/session.pbn" "${AUTH_ARGS[@]}")
DEALS=$(printf '%s\n' "$PBN" | grep -E '^\[Deal ' | head -n 5 || true)
if [ -n "$DEALS" ]; then
  printf '%s\n' "$DEALS"
else
  echo "Geen [Deal ...]-regels gevonden (lengte: ${#PBN} bytes)"
fi

echo "2. Verstuur DD-analyse naar POST /boards/dd..."
curl -i -sS -X POST "$WORKER/tournaments/$TOURNAMENT_ID/boards/dd" \
  "${AUTH_ARGS[@]}" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD"

echo "3. Verifieer opgeslagen dd-object via GET /boards..."
BOARDS_JSON=$(curl -sS -f "$WORKER/tournaments/$TOURNAMENT_ID/boards" "${AUTH_ARGS[@]}")
EXPECTED_JSON=$(printf '%s\n' "${BOARDS[@]}" | jq -s '.')

echo "$BOARDS_JSON" | jq --argjson expected "$EXPECTED_JSON" '
  .boards as $b |
  [
    $expected[] | tostring as $k |
    {
      board: ($k | tonumber),
      hasDd: (($b[$k].dd // null) != null),
      engine: ($b[$k].dd.engine // null),
      optimumScore: ($b[$k].dd.optimumScore // null)
    }
  ]
'

MISSING=$(echo "$BOARDS_JSON" | jq -r --argjson expected "$EXPECTED_JSON" '
  .boards as $b |
  [ $expected[] | tostring as $k | select((($b[$k].dd // null) == null)) | $k ] | join(",")
')

if [ -n "$MISSING" ]; then
  echo "FOUT: dd ontbreekt op spel(len): $MISSING" >&2
  exit 1
fi

echo "OK: dd aanwezig op alle gecontroleerde spellen."
