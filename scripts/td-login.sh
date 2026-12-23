#!/usr/bin/env bash
set -euo pipefail

: "${WORKER:?Zet WORKER}"

if [ "$#" -lt 1 ]; then
  echo "Gebruik: $0 <email> [password]" >&2
  exit 1
fi

EMAIL="$1"
if [ "$#" -ge 2 ]; then
  PASSWORD="$2"
else
  read -rsp "Wachtwoord voor $EMAIL: " PASSWORD
  echo >&2
fi

PAYLOAD=$(jq -n --arg email "$EMAIL" --arg password "$PASSWORD" '{email: $email, password: $password}')

RESP=$(curl -sS -f -X POST "$WORKER/td/login" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD")

echo "$RESP" | jq .
TOKEN=$(echo "$RESP" | jq -r '.tdToken // empty')
if [ -n "$TOKEN" ]; then
  echo "export TD_TOKEN=$TOKEN"
fi
