// tests/test-claim-bots.mjs
// E2E-test voor claim-afhandeling met bot-tegenstanders:
// 1. N (mens, leider), O (mens), Z (bot), W (bot):
//    - N claimt -> O weigert -> direct afgewezen (claim_resolved accepted:false)
//    - N claimt -> O accepteert -> direct afgerond (BOARD_FINISHED), zonder wachten op W
// 2. N (mens, leider), Z/O/W (bots):
//    - N claimt -> direct automatisch geaccepteerd en afgerond (BOARD_FINISHED)
// 3. N (mens, leider), O (mens), Z (bot), W (mens):
//    - N claimt -> O accepteert (nog open) -> W doet /leave (vervangen door bot) -> direct afgerond
//
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-claim-bots.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const WS_BASE = BASE_URL.replace(/^http/i, "ws");

function authHeaders(extra = {}) {
  return {
    "Content-Type": "application/json",
    ...(ADMIN_KEY ? { "X-Admin-Key": ADMIN_KEY } : {}),
    ...extra,
  };
}

function connectClient(tableId, token, clientName) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/tables/${encodeURIComponent(tableId)}/ws`);
    const messages = [];
    const waiters = [];
    let settled = false;

    const api = {
      ws,
      messages,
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

    ws.addEventListener("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function createTableAndStartPlaying(seats) {
  const createRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      title: "Claim Bot Test",
      isOpen: false,
      seats,
    }),
  });
  assert.ok(createRes.status === 200 || createRes.status === 201, `POST /tables faalde: ${createRes.status}`);
  const { tableId, tokens } = await createRes.json();

  const nClient = await connectClient(tableId, tokens.N, "N");
  await nClient.waitFor((m) => m.type === "welcome", "welcome N");

  const clients = { N: nClient };
  if (!seats.O.isRobot) {
    const oClient = await connectClient(tableId, tokens.O, "O");
    await oClient.waitFor((m) => m.type === "welcome", "welcome O");
    clients.O = oClient;
  }
  if (!seats.W.isRobot) {
    const wClient = await connectClient(tableId, tokens.W, "W");
    await wClient.waitFor((m) => m.type === "welcome", "welcome W");
    clients.W = wClient;
  }

  nClient.send({ type: "start_mock_board" });
  const initSnap = await nClient.waitFor(
    (m) => m.type === "snapshot" && m.phase === "BIDDING",
    "init snapshot BIDDING"
  );
  const executors = initSnap.robotMeta?.executors ?? {};

  // Bied: N=1SA, O=Pas, Z=Pas, W=Pas -> N is leider, OPENING_LEAD
  const bidSequence = [
    { actingSeat: "N", call: "1SA" },
    { actingSeat: "O", call: "Pas" },
    { actingSeat: "Z", call: "Pas" },
    { actingSeat: "W", call: "Pas" },
  ];

  for (const step of bidSequence) {
    const execSeat = seats[step.actingSeat].isRobot ? (executors[step.actingSeat] ?? "N") : step.actingSeat;
    const sender = clients[execSeat] ?? nClient;
    const startIdx = nClient.messages.length;
    sender.send({
      type: "bid",
      call: step.call,
      actingSeat: step.actingSeat,
      reqId: `bid-${tableId}-${step.actingSeat}-${step.call}`,
    });
    await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === step.actingSeat,
      `bid ${step.actingSeat} ${step.call}`,
      4000,
      startIdx
    );
  }

  const lastBidEv = await nClient.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.phase === "OPENING_LEAD",
    "OPENING_LEAD bid_made"
  );
  assert.equal(lastBidEv.payload.declarer, "N", "N moet leider zijn");

  return { tableId, tokens, clients };
}

async function testOneHumanOneBotOpponent() {
  console.log("1. N (mens, leider), O (mens), Z (bot), W (bot)...");
  const { tableId, clients } = await createTableAndStartPlaying({
    N: { name: "Noord", isRobot: false },
    O: { name: "Oost", isRobot: false },
    Z: { name: "Bot Z", isRobot: true },
    W: { name: "Bot W", isRobot: true },
  });

  try {
    const { N: nClient, O: oClient } = clients;

    // 1a. Claim -> O weigert -> direct afgewezen
    let idx = nClient.messages.length;
    nClient.send({ type: "claim", tricks: 2, explanation: "Hoge troeven", reqId: "claim-reject-1" });
    await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_proposed" && m.payload?.by === "N",
      "claim_proposed (reject test)",
      4000,
      idx
    );

    oClient.send({ type: "claim_response", accept: false, reqId: "claim-resp-reject-1" });
    const rejected = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_resolved",
      "claim_resolved (rejected)",
      4000,
      idx
    );
    assert.equal(rejected.payload.accepted, false, "Claim moet direct afgewezen zijn bij weigering van O");

    // 1b. Claim -> O accepteert -> direct afgerond (BOARD_FINISHED), zonder wachten op W (bot)
    idx = nClient.messages.length;
    nClient.send({ type: "claim", tricks: 2, explanation: "Rest is hoog", reqId: "claim-accept-1" });
    await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_proposed" && m.payload?.by === "N",
      "claim_proposed (accept test)",
      4000,
      idx
    );

    oClient.send({ type: "claim_response", accept: true, reqId: "claim-resp-accept-1" });
    const resolved = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_resolved",
      "claim_resolved (accepted)",
      4000,
      idx
    );
    assert.equal(resolved.payload.accepted, true, "Claim moet direct geaccepteerd zijn zodra O akkoord geeft");

    const finished = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "board_finished",
      "board_finished",
      4000,
      idx
    );
    assert.equal(finished.payload.source, "claim");

    const snap = await nClient.waitFor(
      (m) => m.type === "snapshot" && m.phase === "BOARD_FINISHED",
      "BOARD_FINISHED snapshot",
      4000,
      idx
    );
    assert.equal(snap.phase, "BOARD_FINISHED");
    console.log("   OK (tableId=" + tableId + ")");
  } finally {
    Object.values(clients).forEach((c) => c.close());
  }
}

async function testBothOpponentsBots() {
  console.log("2. N (mens, leider), O (bot), Z (bot), W (bot)...");
  const { tableId, clients } = await createTableAndStartPlaying({
    N: { name: "Noord", isRobot: false },
    O: { name: "Bot O", isRobot: true },
    Z: { name: "Bot Z", isRobot: true },
    W: { name: "Bot W", isRobot: true },
  });

  try {
    const { N: nClient } = clients;
    const idx = nClient.messages.length;
    nClient.send({ type: "claim", tricks: 2, explanation: "Alle overige slagen", reqId: "claim-auto-1" });

    const resolved = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_resolved",
      "claim_resolved (auto-accepted)",
      4000,
      idx
    );
    assert.equal(resolved.payload.accepted, true, "Claim moet direct automatisch geaccepteerd worden bij 2 bots");

    const finished = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "board_finished",
      "board_finished (auto)",
      4000,
      idx
    );
    assert.equal(finished.payload.source, "claim");

    const snap = await nClient.waitFor(
      (m) => m.type === "snapshot" && m.phase === "BOARD_FINISHED",
      "BOARD_FINISHED snapshot (auto)",
      4000,
      idx
    );
    assert.equal(snap.phase, "BOARD_FINISHED");
    console.log("   OK (tableId=" + tableId + ")");
  } finally {
    Object.values(clients).forEach((c) => c.close());
  }
}

async function testOpponentLeavesDuringPendingClaim() {
  console.log("3. N (mens, leider), O (mens), Z (bot), W (mens -> /leave tijdens claim)...");
  const { tableId, tokens, clients } = await createTableAndStartPlaying({
    N: { name: "Noord", isRobot: false },
    O: { name: "Oost", isRobot: false },
    Z: { name: "Bot Z", isRobot: true },
    W: { name: "West", isRobot: false },
  });

  try {
    const { N: nClient, O: oClient } = clients;
    const idx = nClient.messages.length;
    nClient.send({ type: "claim", tricks: 2, explanation: "Claims via leave test", reqId: "claim-leave-1" });
    await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_proposed",
      "claim_proposed (leave test)",
      4000,
      idx
    );

    oClient.send({ type: "claim_response", accept: true, reqId: "claim-resp-leave-O" });
    await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_response" && m.payload?.seat === "O",
      "claim_response from O",
      4000,
      idx
    );

    // W moet nog openstaan, dus claim is nog niet resolved
    const earlyResolved = nClient.messages.slice(idx).find((m) => m.type === "event" && m.eventType === "claim_resolved");
    assert.equal(earlyResolved, undefined, "Claim mag nog niet resolved zijn zolang menselijke W niet heeft gereageerd");

    // W verlaat tafel -> vervangen door bot -> claim wordt direct afgerond
    const leaveRes = await fetch(`${BASE_URL}/tables/${tableId}/leave`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.W },
    });
    assert.equal(leaveRes.status, 200, `POST /leave faalde: ${leaveRes.status}`);

    const resolved = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "claim_resolved",
      "claim_resolved (after W leave)",
      4000,
      idx
    );
    assert.equal(resolved.payload.accepted, true);

    const finished = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "board_finished",
      "board_finished (after W leave)",
      4000,
      idx
    );
    assert.equal(finished.payload.source, "claim");

    const snap = await nClient.waitFor(
      (m) => m.type === "snapshot" && m.phase === "BOARD_FINISHED",
      "BOARD_FINISHED snapshot (after W leave)",
      4000,
      idx
    );
    assert.equal(snap.phase, "BOARD_FINISHED");
    console.log("   OK (tableId=" + tableId + ")");
  } finally {
    Object.values(clients).forEach((c) => c.close());
  }
}

async function main() {
  await testOneHumanOneBotOpponent();
  await testBothOpponentsBots();
  await testOpponentLeavesDuringPendingClaim();
  console.log("Alle claim-bot tests geslaagd!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
