// tests/test-cors.mjs
// Draaien met:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-cors.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!ADMIN_KEY) {
  console.error("Zet eerst ADMIN_KEY in je environment.");
  process.exit(1);
}

const PREVIEW_ORIGIN = "http://localhost:4173";
const ALLOWED_TEST_ORIGINS = [
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://dicksmits.github.io",
];

function parseCsvLower(headerValue) {
  return (headerValue ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function assertCorsHeaders(res, expectedOrigin, label) {
  assert.equal(
    res.headers.get("access-control-allow-origin"),
    expectedOrigin,
    `[${label}] Access-Control-Allow-Origin mismatch`
  );
  const vary = parseCsvLower(res.headers.get("vary"));
  assert.ok(vary.includes("origin"), `[${label}] Vary moet 'Origin' bevatten (kreeg: ${res.headers.get("vary")})`);

  const methods = parseCsvLower(res.headers.get("access-control-allow-methods"));
  for (const m of ["get", "post", "put", "patch", "delete", "options"]) {
    assert.ok(methods.includes(m), `[${label}] Allow-Methods mist '${m}' (kreeg: ${methods.join(", ")})`);
  }

  const headers = parseCsvLower(res.headers.get("access-control-allow-headers"));
  for (const h of ["content-type", "authorization", "x-seat-token", "x-admin-key"]) {
    assert.ok(headers.includes(h), `[${label}] Allow-Headers mist '${h}' (kreeg: ${headers.join(", ")})`);
  }
}

async function main() {
  // 1. OPTIONS-preflight vanaf http://localhost:4173 op /tables/*, /tournaments/*, /health en /ping
  const preflightPaths = [
    "/tables/demo-table/join",
    "/tables/demo-table/seats/O/robot",
    "/tables/demo-table/info",
    "/tournaments/demo-tour/status",
    "/superadmin/tds",
    "/superadmin/tds/demo/reset-password",
    "/health",
    "/ping",
  ];

  for (const path of preflightPaths) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: "OPTIONS",
      headers: {
        Origin: PREVIEW_ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-seat-token,authorization",
      },
    });
    assert.equal(res.status, 204, `OPTIONS ${path} moet 204 geven (kreeg ${res.status})`);
    assertCorsHeaders(res, PREVIEW_ORIGIN, `OPTIONS ${path}`);
  }
  console.log("CORS 1. OPTIONS-preflight vanaf http://localhost:4173 OK (inclusief X-Seat-Token)");

  // 2. Origin-allowlist check
  for (const origin of ALLOWED_TEST_ORIGINS) {
    const res = await fetch(`${BASE_URL}/health`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "content-type,x-seat-token,authorization",
      },
    });
    assert.equal(res.status, 204, `OPTIONS /health voor ${origin} moet 204 geven`);
    assertCorsHeaders(res, origin, `Origin ${origin}`);
  }

  const badOriginRes = await fetch(`${BASE_URL}/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "GET",
    },
  });
  assert.equal(badOriginRes.status, 403, "Onbekende origin moet 403 krijgen op OPTIONS");
  assert.equal(badOriginRes.headers.get("access-control-allow-origin"), null);
  console.log("CORS 2. Origin-allowlist (localhost/127.0.0.1 4173+5173, github.io, blokkade onbekend) OK");

  // 3. GET /health en GET /ping met CORS
  for (const path of ["/health", "/ping"]) {
    const res = await fetch(`${BASE_URL}${path}`, {
      headers: { Origin: PREVIEW_ORIGIN },
    });
    assert.equal(res.status, 200, `GET ${path} moet 200 geven`);
    assertCorsHeaders(res, PREVIEW_ORIGIN, `GET ${path}`);
  }
  console.log("CORS 3. GET /health en GET /ping met CORS OK");

  // 4. Foutresponsen (401, 403, 404) moeten CORS-headers meesturen
  const res401 = await fetch(`${BASE_URL}/tables/open/cleanup?dryRun=1`, {
    method: "POST",
    headers: { Origin: PREVIEW_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(res401.status, 401);
  assertCorsHeaders(res401, PREVIEW_ORIGIN, "401 /tables/open/cleanup");

  const tourTableId = `cors-tour-${Date.now()}`;
  const initRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/init`, {
    method: "POST",
    headers: {
      Origin: PREVIEW_ORIGIN,
      "Content-Type": "application/json",
      "X-Admin-Key": ADMIN_KEY,
    },
    body: JSON.stringify({ tableId: tourTableId, managedByTournament: true }),
  });
  assert.equal(initRes.status, 200);
  assertCorsHeaders(initRes, PREVIEW_ORIGIN, "200 /init");

  const res403 = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/join`, {
    method: "POST",
    headers: { Origin: PREVIEW_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Test" }),
  });
  assert.equal(res403.status, 403);
  assertCorsHeaders(res403, PREVIEW_ORIGIN, "403 tournament /join");

  const res404 = await fetch(`${BASE_URL}/bestaat-niet`, {
    method: "GET",
    headers: { Origin: PREVIEW_ORIGIN },
  });
  assert.equal(res404.status, 404);
  assertCorsHeaders(res404, PREVIEW_ORIGIN, "404 /bestaat-niet");

  console.log("CORS 4. Foutresponsen (401, 403, 404) bevatten CORS-headers OK");
  console.log("ALLE CORS-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
