// tests/test-casual-leave.mjs
// E2E-test voor POST /tables/:tableId/leave en opt-in inactivityTimeout snapshot-velden.
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-casual-leave.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const WS_BASE = BASE_URL.replace(/^http/i, "ws");

function connectClient(tableId, token, clientName) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/tables/${encodeURIComponent(tableId)}/ws`);
    const messages = [];
    const waiters = [];
    let closedInfo = null;
    let settled = false;

    const api = {
      ws,
      messages,
      get closedInfo() {
        return closedInfo;
      },
      send(msg) {
        ws.send(JSON.stringify({ v: 1, ...msg }));
      },
      waitFor(predicate, label, timeoutMs = 4000) {
        const hit = messages.find(predicate);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const summary = messages.map((m) => `${m.type}:${m.eventType ?? ""}#${m.seq ?? "?"}`).join(", ");
            rej(new Error(`[${clientName}] Timeout bij wachten op: ${label} (ontvangen: [${summary}])`));
          }, timeoutMs);
          waiters.push({ predicate, res, timer });
        });
      },
      waitForClose(timeoutMs = 4000) {
        if (closedInfo) return Promise.resolve(closedInfo);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`[${clientName}] Timeout bij wachten op WS close`)), timeoutMs);
          ws.addEventListener(
            "close",
            (ev) => {
              clearTimeout(timer);
              res({ code: ev.code, reason: ev.reason });
            },
            { once: true }
          );
        });
      },
      close() {
        try {
          ws.close();
        } catch {
          // negeer
        }
      },
    };

    ws.addEventListener("open", () => {
      api.send({ type: "hello", token, clientName });
      settled = true;
      resolve(api);
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          clearTimeout(waiters[i].timer);
          waiters[i].res(msg);
          waiters.splice(i, 1);
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      closedInfo = { code: ev.code, reason: ev.reason };
    });

    ws.addEventListener("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function main() {
  console.log("1. Casual tafel aanmaken met inactivityTimeout opt-in...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Leave Testtafel",
      isOpen: true,
      inactivityTimeout: { enabled: true, timeoutSeconds: 60, warnSeconds: 15 },
      seats: { N: { name: "Noord" }, Z: { name: "Zuid" } },
    }),
  });
  assert.equal(createRes.ok, true, `POST /tables/casual faalde: ${createRes.status}`);
  const { tableId, tokens } = await createRes.json();

  console.log("2. Ongeldig token en spec-token op /leave testen...");
  const badLeave = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": "tok_invalid" },
  });
  assert.equal(badLeave.status, 401);

  const specLeave = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.spec },
  });
  assert.equal(specLeave.status, 200);
  const specJson = await specLeave.json();
  assert.deepEqual(specJson, { ok: true, seat: "spec", mode: "noop" });

  console.log("3. Leave in WAITING_FOR_PLAYERS (vacated + token-rotatie + seat_changed)...");
  const clientN = await connectClient(tableId, tokens.N, "Noord");
  const clientZ = await connectClient(tableId, tokens.Z, "Zuid");
  await clientN.waitFor((m) => m.type === "welcome", "welcome N");
  await clientZ.waitFor((m) => m.type === "welcome", "welcome Z");

  const leaveWaitingRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.Z },
  });
  assert.equal(leaveWaitingRes.status, 200);
  const leaveWaiting = await leaveWaitingRes.json();
  assert.equal(leaveWaiting.mode, "vacated");
  assert.equal(leaveWaiting.seat, "Z");
  assert.equal(leaveWaiting.seats.Z.occupied, false);
  assert.equal(leaveWaiting.seats.Z.isRobot, false);

  const closeZ = await clientZ.waitForClose();
  assert.equal(closeZ.code, 4002);

  const seatChangedWaiting = await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "Z" && m.payload.left === true,
    "seat_changed Z left"
  );
  assert.equal(seatChangedWaiting.payload.isRobot, false);

  // Oude token moet direct ongeldig zijn
  const reusedLeave = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.Z },
  });
  assert.equal(reusedLeave.status, 401);

  console.log("4. Opnieuw joinen op Z, bord starten en snapshot turnTimeoutAt checken...");
  const rejoinRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seat: "Z", name: "Zuid 2" }),
  });
  assert.equal(rejoinRes.ok, true);
  const { token: newZToken } = await rejoinRes.json();
  const clientZ2 = await connectClient(tableId, newZToken, "Zuid 2");
  await clientZ2.waitFor((m) => m.type === "welcome", "welcome Z2");

  clientN.send({ type: "start_mock_board" });
  const snapN = await clientN.waitFor(
    (m) => m.type === "snapshot" && m.phase === "BIDDING",
    "snapshot BIDDING"
  );
  assert.equal(typeof snapN.turnStartedAt, "number");
  assert.equal(typeof snapN.turnTimeoutAt, "number");
  assert.ok(snapN.turnTimeoutAt > snapN.turnStartedAt, "turnTimeoutAt moet na turnStartedAt liggen");

  console.log("5. Leave tijdens BIDDING (replaced_by_bot + executor)...");
  const leaveActiveRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": newZToken },
  });
  assert.equal(leaveActiveRes.status, 200);
  const leaveActive = await leaveActiveRes.json();
  assert.equal(leaveActive.mode, "replaced_by_bot");
  assert.equal(leaveActive.seats.Z.isRobot, true);
  assert.equal(leaveActive.robotMeta.executors.Z, "N");

  const closeZ2 = await clientZ2.waitForClose();
  assert.equal(closeZ2.code, 4002);

  clientN.close();

  if (ADMIN_KEY) {
    console.log("6. Toernooitafel weigert /leave met 403...");
    const tTableId = `tourn-leave-${Date.now()}`;
    const initRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      body: JSON.stringify({ tableId: tTableId, managedByTournament: true }),
    });
    assert.equal(initRes.ok, true);
    const { tokens: tTokens } = await initRes.json();
    const tLeave = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/leave`, {
      method: "POST",
      headers: { "X-Seat-Token": tTokens.N },
    });
    assert.equal(tLeave.status, 403);
    const tJson = await tLeave.json();
    assert.equal(tJson.error, "TOURNAMENT_TABLE_FORBIDDEN");
  }

  console.log("ALLE CASUAL LEAVE & INACTIVITY-TIMEOUT E2E-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
