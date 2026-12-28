// tests/test-visibility.mjs
// Draaien met:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-visibility.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const ORIGIN = "http://localhost:4173";

if (!ADMIN_KEY) {
  console.error("Zet eerst ADMIN_KEY in je environment.");
  process.exit(1);
}

function assertNoTokens(payload, tokens, label) {
  const raw = JSON.stringify(payload);
  for (const [role, tok] of Object.entries(tokens)) {
    assert.ok(!raw.includes(tok), `[${label}] Token voor ${role} gelekt!`);
  }
  assert.ok(!raw.includes('"hands"'), `[${label}] Veld 'hands' gelekt!`);
}

function assertCors(res, label) {
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN, `[${label}] CORS Allow-Origin ontbreekt`);
  const vary = (res.headers.get("vary") ?? "").toLowerCase();
  assert.ok(vary.includes("origin"), `[${label}] Vary: Origin ontbreekt`);
}

async function main() {
  // 1. Casual tafel aanmaken met isOpen: false
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ title: "Visibility Test", isOpen: false }),
  });
  assert.equal(createRes.status, 200);
  const { tableId, tokens } = await createRes.json();

  const infoInitialRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/info`, {
    headers: { Origin: ORIGIN },
  });
  assert.equal(infoInitialRes.status, 200);
  assertCors(infoInitialRes, "GET /info initieel");
  const infoInitial = await infoInitialRes.json();
  assert.equal(infoInitial.isOpen, false);
  assert.equal(infoInitial.managedByTournament, false);
  assertNoTokens(infoInitial, tokens, "GET /info initieel");

  const open0 = await (await fetch(`${BASE_URL}/tables/open`, { headers: { Origin: ORIGIN } })).json();
  assert.ok(!open0.tables.some((t) => t.tableId === tableId), "Privé tafel mag niet in /tables/open staan");
  console.log("VIS 1. Casual tafel initieel isOpen=false, managedByTournament=false OK");

  // 2. Auth-controles: geen token -> 401, spec-token -> 401, ongeldige body -> 400
  const unauthRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ isOpen: true }),
  });
  assert.equal(unauthRes.status, 401);
  assertCors(unauthRes, "401 unauth /visibility");

  const specRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Seat-Token": tokens.spec },
    body: JSON.stringify({ isOpen: true }),
  });
  assert.equal(specRes.status, 401);
  assertCors(specRes, "401 spec /visibility");

  const badBodyRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Seat-Token": tokens.N },
    body: JSON.stringify({ isOpen: "yes" }),
  });
  assert.equal(badBodyRes.status, 400);
  assertCors(badBodyRes, "400 invalid body /visibility");
  console.log("VIS 2. Autorisatie (401 zonder/spec-token) en validatie (400) OK");

  // 3. Open zetten via spelerstoken (PATCH) -> zichtbaar in /tables/open
  const openRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Seat-Token": tokens.N },
    body: JSON.stringify({ isOpen: true }),
  });
  assert.equal(openRes.status, 200);
  assertCors(openRes, "200 PATCH isOpen=true");
  const openBody = await openRes.json();
  assert.equal(openBody.isOpen, true);
  assert.equal(openBody.managedByTournament, false);
  assertNoTokens(openBody, tokens, "PATCH isOpen=true");

  const open1 = await (await fetch(`${BASE_URL}/tables/open`, { headers: { Origin: ORIGIN } })).json();
  const entry = open1.tables.find((t) => t.tableId === tableId);
  assert.ok(entry, "Open tafel moet in /tables/open verschijnen");
  assert.equal(entry.isOpen, true);
  assert.equal(entry.managedByTournament, false);
  assertNoTokens(entry, tokens, "GET /tables/open entry");

  // 4. Privé zetten (POST) -> verwijderd uit /tables/open
  const closeRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Seat-Token": tokens.N },
    body: JSON.stringify({ isOpen: false }),
  });
  assert.equal(closeRes.status, 200);
  assertCors(closeRes, "200 POST isOpen=false");
  const closeBody = await closeRes.json();
  assert.equal(closeBody.isOpen, false);
  assert.equal(closeBody.managedByTournament, false);

  const open2 = await (await fetch(`${BASE_URL}/tables/open`, { headers: { Origin: ORIGIN } })).json();
  assert.ok(!open2.tables.some((t) => t.tableId === tableId), "Privé tafel moet uit /tables/open verwijderd zijn");
  console.log("VIS 3. isOpen aan/uit met directe registry-sync OK");

  // 5. Toernooitafel -> managedByTournament=true en 403 op /visibility
  const tourTableId = `vis-tour-${Date.now()}`;
  const tourInit = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ tableId: tourTableId, managedByTournament: true }),
  });
  assert.equal(tourInit.status, 200);
  const { tokens: tourTokens } = await tourInit.json();

  const tourInfo = await (await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/info`, {
    headers: { Origin: ORIGIN },
  })).json();
  assert.equal(tourInfo.managedByTournament, true);
  assertNoTokens(tourInfo, tourTokens, "GET /info toernooitafel");

  const tourVisRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ isOpen: true }),
  });
  assert.equal(tourVisRes.status, 403);
  assertCors(tourVisRes, "403 toernooitafel /visibility");
  const tourErr = await tourVisRes.json();
  assert.equal(tourErr.error, "TOURNAMENT_TABLE_FORBIDDEN");
  console.log("VIS 4. Toernooitafel geeft managedByTournament=true en 403 op /visibility OK");

  console.log("ALLE VISIBILITY-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
