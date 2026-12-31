// tests/test-admin-directory-unit.mjs
// Draaien met:
//   node --experimental-strip-types tests/test-admin-directory-unit.mjs

import assert from "node:assert/strict";
import { AdminDirectoryObject } from "../src/adminDirectory.ts";

const ADMIN_KEY = "test-superadmin-key-12345";

function createMockState() {
  const store = new Map();
  return {
    storage: {
      async get(key) {
        const val = store.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      async put(key, value) {
        store.set(key, structuredClone(value));
      },
    },
  };
}

function makeRequest(path, { method = "GET", adminKey, body } = {}) {
  const headers = {};
  if (adminKey !== undefined) headers["X-Admin-Key"] = adminKey;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://example.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function main() {
  const state = createMockState();
  const dir = new AdminDirectoryObject(state, { ADMIN_KEY });

  // 1. Zonder / foute X-Admin-Key -> 401
  assert.equal((await dir.fetch(makeRequest("/superadmin/tds"))).status, 401);
  assert.equal(
    (await dir.fetch(makeRequest("/superadmin/tds", { adminKey: "wrong" }))).status,
    401
  );
  assert.equal(
    (
      await dir.fetch(
        makeRequest("/superadmin/tds/alice/reset-password", {
          method: "POST",
          adminKey: "wrong",
        })
      )
    ).status,
    401
  );

  // 2. TD aanmaken via POST /superadmin/tds
  const createRes = await dir.fetch(
    makeRequest("/superadmin/tds", {
      method: "POST",
      adminKey: ADMIN_KEY,
      body: {
        tdId: "Alice",
        name: "Alice TD",
        email: "ALICE@example.invalid",
        password: "InitialPassword!1",
      },
    })
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.updated, false);
  assert.equal(created.sessionsRevoked, 0);
  assert.equal(created.td.tdId, "alice");
  assert.equal(created.td.email, "alice@example.invalid");
  assert.equal(created.td.passwordHash, undefined);
  assert.equal(created.td.passwordSalt, undefined);
  const initialCreatedAt = created.td.createdAt;

  // 3. Login werkt met initieel wachtwoord
  const login1Res = await dir.fetch(
    makeRequest("/td/login", {
      method: "POST",
      body: { tdId: "alice", password: "InitialPassword!1" },
    })
  );
  assert.equal(login1Res.status, 200);
  const { tdToken: token1 } = await login1Res.json();
  assert.ok(token1);

  // 4. POST /superadmin/tds werkt bestaand tdId bij en trekt oude sessies in
  const updateRes = await dir.fetch(
    makeRequest("/superadmin/tds", {
      method: "POST",
      adminKey: ADMIN_KEY,
      body: {
        tdId: "alice",
        name: "Alice Updated",
        email: "alice.new@example.invalid",
        password: "UpdatedPassword!2",
      },
    })
  );
  assert.equal(updateRes.status, 201);
  const updated = await updateRes.json();
  assert.equal(updated.ok, true);
  assert.equal(updated.updated, true);
  assert.equal(updated.sessionsRevoked, 1);
  assert.equal(updated.td.name, "Alice Updated");
  assert.equal(updated.td.email, "alice.new@example.invalid");
  assert.equal(updated.td.createdAt, initialCreatedAt);

  // Oude sessie is ingetrokken
  const verify1Res = await dir.fetch(
    makeRequest("/internal/verify", {
      method: "POST",
      body: { token: token1 },
    })
  );
  assert.equal(verify1Res.status, 401);

  // Login werkt met nieuw wachtwoord
  const login2Res = await dir.fetch(
    makeRequest("/td/login", {
      method: "POST",
      body: { tdId: "alice", password: "UpdatedPassword!2" },
    })
  );
  assert.equal(login2Res.status, 200);
  const { tdToken: token2 } = await login2Res.json();

  // 5. Reset-password voor onbekend tdId -> 404
  const resetMissingRes = await dir.fetch(
    makeRequest("/superadmin/tds/does-not-exist/reset-password", {
      method: "POST",
      adminKey: ADMIN_KEY,
    })
  );
  assert.equal(resetMissingRes.status, 404);

  // 6. Reset-password genereert tijdelijk wachtwoord, slaat hash op, trekt sessies in
  const resetRes = await dir.fetch(
    makeRequest("/superadmin/tds/alice/reset-password", {
      method: "POST",
      adminKey: ADMIN_KEY,
    })
  );
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.headers.get("cache-control"), "no-store");
  const resetJson = await resetRes.json();
  assert.equal(resetJson.ok, true);
  assert.equal(resetJson.tdId, "alice");
  assert.equal(resetJson.password, resetJson.temporaryPassword);
  assert.equal(resetJson.sessionsRevoked, 1);
  assert.equal(resetJson.td.tdId, "alice");
  assert.match(resetJson.temporaryPassword, /^[A-HJ-NP-Za-km-z2-9]{4}(-[A-HJ-NP-Za-km-z2-9]{4}){3}$/);
  assert.equal(resetJson.td.passwordHash, undefined);
  assert.equal(resetJson.td.passwordSalt, undefined);

  // Sessie 2 is ingetrokken
  const verify2Res = await dir.fetch(
    makeRequest("/internal/verify", {
      method: "POST",
      body: { token: token2 },
    })
  );
  assert.equal(verify2Res.status, 401);

  // Oude wachtwoord werkt niet meer
  const loginOldRes = await dir.fetch(
    makeRequest("/td/login", {
      method: "POST",
      body: { tdId: "alice", password: "UpdatedPassword!2" },
    })
  );
  assert.equal(loginOldRes.status, 401);

  // Tijdelijk wachtwoord werkt wel
  const loginTempRes = await dir.fetch(
    makeRequest("/td/login", {
      method: "POST",
      body: { tdId: "alice", password: resetJson.temporaryPassword },
    })
  );
  assert.equal(loginTempRes.status, 200);
  const { tdToken: tokenTemp } = await loginTempRes.json();

  // 6b. Reset-password met expliciet { password }
  const resetShortRes = await dir.fetch(
    makeRequest("/superadmin/tds/alice/reset-password", {
      method: "POST",
      adminKey: ADMIN_KEY,
      body: { password: "short" },
    })
  );
  assert.equal(resetShortRes.status, 400);

  const resetCustomRes = await dir.fetch(
    makeRequest("/superadmin/tds/alice/reset-password", {
      method: "POST",
      adminKey: ADMIN_KEY,
      body: { password: "CustomResetPassword!9" },
    })
  );
  assert.equal(resetCustomRes.status, 200);
  const resetCustomJson = await resetCustomRes.json();
  assert.equal(resetCustomJson.ok, true);
  assert.equal(resetCustomJson.tdId, "alice");
  assert.equal(resetCustomJson.password, "CustomResetPassword!9");
  assert.equal(resetCustomJson.sessionsRevoked, 1);

  // Vorige sessie (tokenTemp) is ingetrokken
  const verifyTempRes = await dir.fetch(
    makeRequest("/internal/verify", {
      method: "POST",
      body: { token: tokenTemp },
    })
  );
  assert.equal(verifyTempRes.status, 401);

  // Custom wachtwoord werkt wel
  const loginCustomRes = await dir.fetch(
    makeRequest("/td/login", {
      method: "POST",
      body: { tdId: "alice", password: "CustomResetPassword!9" },
    })
  );
  assert.equal(loginCustomRes.status, 200);
  const { tdToken: token3 } = await loginCustomRes.json();

  // 7. GET /superadmin/tds geeft lijst zonder gevoelige velden
  const listRes = await dir.fetch(
    makeRequest("/superadmin/tds", { adminKey: ADMIN_KEY })
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.tds.length, 1);
  assert.equal(listJson.tds[0].tdId, "alice");
  assert.equal(listJson.tds[0].passwordHash, undefined);
  assert.equal(listJson.tds[0].passwordSalt, undefined);
  assert.equal(listJson.tds[0].temporaryPassword, undefined);

  // 8. DELETE /superadmin/tds/:tdId verwijdert account en sessies
  const delRes = await dir.fetch(
    makeRequest("/superadmin/tds/alice", {
      method: "DELETE",
      adminKey: ADMIN_KEY,
    })
  );
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.ok, true);
  assert.equal(delJson.deletedTdId, "alice");
  assert.equal(delJson.sessionsRevoked, 1);

  // Sessie 3 is ook weg
  const verify3Res = await dir.fetch(
    makeRequest("/internal/verify", {
      method: "POST",
      body: { token: token3 },
    })
  );
  assert.equal(verify3Res.status, 401);

  // Tweede DELETE -> 404
  assert.equal(
    (
      await dir.fetch(
        makeRequest("/superadmin/tds/alice", {
          method: "DELETE",
          adminKey: ADMIN_KEY,
        })
      )
    ).status,
    404
  );

  // Lijst is nu leeg
  const listAfterRes = await dir.fetch(
    makeRequest("/superadmin/tds", { adminKey: ADMIN_KEY })
  );
  assert.equal((await listAfterRes.json()).tds.length, 0);

  console.log("ALLE ADMIN-DIRECTORY UNITTESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
