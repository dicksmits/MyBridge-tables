#!/bin/bash

UI_URL="http://localhost:5173"
PROD_URL="https://tables.my-bridge.workers.dev"

curl -sS -X POST "$PROD_URL/tables" -H "X-Admin-Key: $ADMIN_KEY" | PROD_URL="$PROD_URL" UI_URL="$UI_URL" node -e '
  const fs = require("fs");
  const data = JSON.parse(fs.readFileSync(0, "utf8"));
  const server = encodeURIComponent(process.env.PROD_URL);
  const ui = process.env.UI_URL.replace(/\/+$/, "");
  console.log("tableId:", data.tableId);
  for (const seat of ["N", "O", "Z", "W", "spec"]) {
    const tok = encodeURIComponent(data.tokens[seat]);
    console.log(`${seat}: ${ui}/?server=${server}&tableId=${encodeURIComponent(data.tableId)}&token=${tok}&name=${seat}&debug=1`);
  }
'

