// tests/test-seat-release.mjs
// E2E-test voor POST /tables/:tableId/seats/:seat/release (casual tafels):
// - Auth & validatie (invalid token, spec, niet-verbonden caller, self, toernooi, leeg/robot, nog verbonden)
// - CORS-headers op responses
// - Release in WAITING_FOR_PLAYERS (vacated + token-rotatie + seat_changed left:true, reason:"released")
// - Release tijdens actief bord (replaced_by_bot + executor + token-rotatie + seat_changed left:true, reason:"released")
// - Release tijdens openstaande claim -> claim wordt automatisch afgerond
//
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-seat-release.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const WS_BASE = BASE_URL.replace(/^http/i, "ws");
const TEST_ORIGIN = "http://localhost:5173";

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
      waitFor(predicate, label, timeoutMs = 4000, fromIndex = 0) {
        for (let i = fromIndex; i < messages.length; i++) {
          if (predicate(messages[i])) return Promise.resolve(messages[i]);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const summary = messages
              .slice(fromIndex)
              .map((m) => `${m.type}:${m.eventType ?? ""}#${m.seq ?? "?"}`)
              .join(", ");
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

function assertCors(res, label) {
  assert.ok(
    res.headers.get("access-control-allow-origin"),
    `CORS header ontbreekt op ${label} (status ${res.status})`
  );
}

async function main() {
  console.log("1. Casual tafel aanmaken...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
    body: JSON.stringify({
      title: "Release Testtafel",
      isOpen: true,
      seats: { N: { name: "Noord" }, O: { name: "Oost" }, Z: { name: "Zuid" } },
    }),
  });
  assert.equal(createRes.ok, true, `POST /tables/casual faalde: ${createRes.status}`);
  assertCors(createRes, "POST /tables/casual");
  const { tableId, tokens } = await createRes.json();

  console.log("2. Auth- & validatiechecks op /seats/:seat/release...");
  // Invalid token -> 401
  const badRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": "tok_invalid", Origin: TEST_ORIGIN },
  });
  assert.equal(badRes.status, 401);
  assertCors(badRes, "401 INVALID_TOKEN");

  // Spectator token -> 403
  const specRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.spec, Origin: TEST_ORIGIN },
  });
  assert.equal(specRes.status, 403);
  assertCors(specRes, "403 SPECTATOR_FORBIDDEN");
  assert.equal((await specRes.json()).error, "SPECTATOR_FORBIDDEN");

  // Caller niet verbonden -> 403
  const disconnectedCallerRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(disconnectedCallerRes.status, 403);
  assertCors(disconnectedCallerRes, "403 CALLER_NOT_CONNECTED");
  assert.equal((await disconnectedCallerRes.json()).error, "CALLER_NOT_CONNECTED");

  // Verbind N en Z
  const clientN = await connectClient(tableId, tokens.N, "Noord");
  const clientZ = await connectClient(tableId, tokens.Z, "Zuid");
  await clientN.waitFor((m) => m.type === "welcome", "welcome N");
  await clientZ.waitFor((m) => m.type === "welcome", "welcome Z");

  // Self release -> 400
  const selfRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/N/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(selfRes.status, 400);
  assertCors(selfRes, "400 CANNOT_RELEASE_SELF");
  assert.equal((await selfRes.json()).error, "CANNOT_RELEASE_SELF");

  // Lege stoel W -> 400 SEAT_NOT_OCCUPIED
  const emptyRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/W/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(emptyRes.status, 400);
  assertCors(emptyRes, "400 SEAT_NOT_OCCUPIED");
  assert.equal((await emptyRes.json()).error, "SEAT_NOT_OCCUPIED");

  // Z is nog verbonden -> 409 SEAT_STILL_CONNECTED
  const stillConnectedRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(stillConnectedRes.status, 409);
  assertCors(stillConnectedRes, "409 SEAT_STILL_CONNECTED");
  assert.equal((await stillConnectedRes.json()).error, "SEAT_STILL_CONNECTED");

  console.log("3. Release in WAITING_FOR_PLAYERS (vacated + token-rotatie + reason:'released')...");
  clientZ.close();
  // Wacht tot DO de disconnect verwerkt heeft
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "Z" && m.payload.connected === false,
    "Z disconnected event"
  );

  const idxWait = clientN.messages.length;
  const releaseWaitingRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(releaseWaitingRes.status, 200);
  assertCors(releaseWaitingRes, "200 release waiting");
  const releaseWaiting = await releaseWaitingRes.json();
  assert.equal(releaseWaiting.mode, "vacated");
  assert.equal(releaseWaiting.seat, "Z");
  assert.equal(releaseWaiting.seats.Z.occupied, false);
  assert.equal(releaseWaiting.seats.Z.isRobot, false);

  const evWait = await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "Z" && m.payload.left === true,
    "seat_changed Z released waiting",
    4000,
    idxWait
  );
  assert.equal(evWait.payload.reason, "released");

  // Oude token van Z moet ongeldig zijn
  const oldLeave = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/leave`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.Z, Origin: TEST_ORIGIN },
  });
  assert.equal(oldLeave.status, 401);

  console.log("4. Release tijdens actief bord + openstaande claim...");
  const rejoinRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
    body: JSON.stringify({ seat: "Z", name: "Zuid 2" }),
  });
  assert.equal(rejoinRes.ok, true);
  const { token: z2Token } = await rejoinRes.json();

  const clientO = await connectClient(tableId, tokens.O, "Oost");
  const clientZ2 = await connectClient(tableId, z2Token, "Zuid 2");
  await clientO.waitFor((m) => m.type === "welcome", "welcome O");
  await clientZ2.waitFor((m) => m.type === "welcome", "welcome Z2");

  // Start bord en bied 1SA - Pas - Pas - Pas (W is leeg -> wordt door N als executor gespeeld? Zet eerst W als robot of stuur via join)
  const joinW = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
    body: JSON.stringify({ seat: "W", name: "West" }),
  });
  assert.equal(joinW.ok, true);
  const { token: wToken } = await joinW.json();
  const clientW = await connectClient(tableId, wToken, "West");
  await clientW.waitFor((m) => m.type === "welcome", "welcome W");

  clientN.send({ type: "start_mock_board" });
  await clientN.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING", "BIDDING snapshot");

  // Release Z2 tijdens BIDDING (replaced_by_bot)
  const idxZ2Close = clientN.messages.length;
  clientZ2.close();
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "Z" && m.payload.connected === false,
    "Z2 disconnected",
    4000,
    idxZ2Close
  );

  const idxRelActive = clientN.messages.length;
  const relActiveRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(relActiveRes.status, 200);
  assertCors(relActiveRes, "200 release active");
  const relActive = await relActiveRes.json();
  assert.equal(relActive.mode, "replaced_by_bot");
  assert.equal(relActive.seats.Z.isRobot, true);
  assert.ok(relActive.robotMeta.executors.Z, "Bot Z moet een executor toegewezen krijgen");

  const evActive = await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "Z" && m.payload.left === true,
    "seat_changed Z released active",
    4000,
    idxRelActive
  );
  assert.equal(evActive.payload.reason, "released");
  assert.equal(evActive.payload.isRobot, true);

  // Alsnog proberen een bot-stoel te releasen -> 400 SEAT_NOT_OCCUPIED
  const relBotAgain = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/Z/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(relBotAgain.status, 400);
  assert.equal((await relBotAgain.json()).error, "SEAT_NOT_OCCUPIED");

  // Bied naar OPENING_LEAD
  const zExec = relActive.robotMeta.executors.Z;
  const zExecClient = zExec === "O" ? clientO : zExec === "W" ? clientW : clientN;
  const bidSteps = [
    { client: clientN, seat: "N", call: "1SA" },
    { client: clientO, seat: "O", call: "Pas" },
    { client: zExecClient, seat: "Z", call: "Pas" },
    { client: clientW, seat: "W", call: "Pas" },
  ];
  for (const step of bidSteps) {
    const startIdx = clientN.messages.length;
    step.client.send({ type: "bid", call: step.call, actingSeat: step.seat, reqId: `rel-bid-${step.seat}` });
    await clientN.waitFor(
      (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === step.seat,
      `bid ${step.seat}`,
      4000,
      startIdx
    );
  }

  // N claimt, O accepteert, W verbreekt verbinding en wordt gereleased -> claim direct afgerond
  const idxClaim = clientN.messages.length;
  clientN.send({ type: "claim", tricks: 2, explanation: "Release claim test", reqId: "rel-claim-1" });
  await clientN.waitFor((m) => m.type === "event" && m.eventType === "claim_proposed", "claim_proposed", 4000, idxClaim);

  clientO.send({ type: "claim_response", accept: true, reqId: "rel-claim-resp-O" });
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "claim_response" && m.payload?.seat === "O",
    "claim_response O",
    4000,
    idxClaim
  );

  const idxWClose = clientN.messages.length;
  clientW.close();
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "seat_changed" && m.payload.seat === "W" && m.payload.connected === false,
    "W disconnected",
    4000,
    idxWClose
  );

  const relWRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/W/release`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(relWRes.status, 200);
  assertCors(relWRes, "200 release W during claim");

  const resolved = await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "claim_resolved",
    "claim_resolved after W release",
    4000,
    idxClaim
  );
  assert.equal(resolved.payload.accepted, true);

  const snapFin = await clientN.waitFor(
    (m) => m.type === "snapshot" && m.phase === "BOARD_FINISHED",
    "BOARD_FINISHED snapshot after W release",
    4000,
    idxClaim
  );
  assert.equal(snapFin.phase, "BOARD_FINISHED");

  clientN.close();
  clientO.close();

  if (ADMIN_KEY) {
    console.log("5. Toernooitafel weigert /seats/:seat/release met 403...");
    const tTableId = `tourn-rel-${Date.now()}`;
    const initRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      body: JSON.stringify({ tableId: tTableId, managedByTournament: true }),
    });
    assert.equal(initRes.ok, true);
    const { tokens: tTokens } = await initRes.json();
    const tRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/seats/Z/release`, {
      method: "POST",
      headers: { "X-Seat-Token": tTokens.N, Origin: TEST_ORIGIN },
    });
    assert.equal(tRes.status, 403);
    assertCors(tRes, "403 TOURNAMENT_TABLE_FORBIDDEN");
    assert.equal((await tRes.json()).error, "TOURNAMENT_TABLE_FORBIDDEN");
  }

  console.log("Alle seat-release E2E-tests geslaagd!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
