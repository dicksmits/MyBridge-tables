#!/usr/bin/env bash
set -euo pipefail

# Gebruik:
#   ./cleanup_tables.sh           -> standaard drempels (30 min leeg, 120 min bezet)
#   ./cleanup_tables.sh now       -> alles zonder actieve verbindingen (0 min)
#   ./cleanup_tables.sh 15 60     -> eigen drempels: 15 min leeg, 60 min bezet

if [ -z "${WORKER:-}" ]; then
  echo "Fout: WORKER is niet gezet. Voorbeeld:"
  echo "  export WORKER=https://tables.<jouw-subdomain>.workers.dev"
  exit 1
fi

if [ -z "${ADMIN_KEY:-}" ]; then
  echo "Fout: ADMIN_KEY is niet gezet. Voorbeeld:"
  echo "  export ADMIN_KEY=jouw-admin-key"
  exit 1
fi

EMPTY_MIN=30
OCCUPIED_MIN=120

if [ "${1:-}" = "now" ]; then
  EMPTY_MIN=0
  OCCUPIED_MIN=0
elif [ -n "${1:-}" ] && [ -n "${2:-}" ]; then
  EMPTY_MIN="$1"
  OCCUPIED_MIN="$2"
fi

PAYLOAD="{\"emptyMinutes\":${EMPTY_MIN},\"occupiedMinutes\":${OCCUPIED_MIN}}"

echo "=== Dry-run (emptyMinutes=${EMPTY_MIN}, occupiedMinutes=${OCCUPIED_MIN}) ==="
curl -sS -X POST "${WORKER%/}/tables/open/cleanup?dryRun=1" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: ${ADMIN_KEY}" \
  -d "$PAYLOAD" | python3 -m json.tool

echo ""
read -r -p "Kandidaten nu echt verwijderen? [y/N] " CONFIRM
if [[ "$CONFIRM" =~ ^[Yy]$ ]]; then
  echo "=== Opschonen ==="
  curl -sS -X POST "${WORKER%/}/tables/open/cleanup" \
    -H "Content-Type: application/json" \
    -H "X-Admin-Key: ${ADMIN_KEY}" \
    -d "$PAYLOAD" | python3 -m json.tool

  echo ""
  echo "=== Resterende open tafels ==="
  curl -sS "${WORKER%/}/tables/open" | python3 -m json.tool
else
  echo "Afgebroken. Er is niets verwijderd."
fi
