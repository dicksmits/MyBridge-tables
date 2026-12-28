// tests/test-bid-acting-seat.mjs
// E2E-test voor bid met actingSeat namens bot (reproductie van live trace boardNo:3, dealer:"Z"):
// - N (mens) is executor van O, Z en W (allemaal bots)
// - reqId "client-5" wordt eerst op bord 1 gebruikt
// - Bord 1 en 2 worden rondgepast, bord 3 start (boardNo: 3, dealer: "Z", turn: "Z")
// - N stuurt { v:1, type:"bid", call:"1♦", actingSeat:"Z", reqId:"client-5" }
// - Verifieer: bid_made met seat:"Z", call:"1♦", nextTurn:"W"
// - Verifieer: zelfde reqId "client-5" nogmaals op bord 3 geeft error-event met DUPLICATE_REQUEST & reqId (geen stille return)
//
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-bid-acting-seat.mjs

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

async function passOutBoard(client, order, boardLabel, firstReqId) {
  for (let i = 0; i < order.length; i++) {
    const seat = order[i];
    const reqId = i === 0 && firstReqId ? firstReqId : `${boardLabel}-pas-${seat}`;
    const idx = client.messages.length;
    client.send({ type: "bid", call: "Pas", actingSeat: seat, reqId });
    await client.waitFor(
      (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === seat,
      `${boardLabel} pas ${seat}`,
      4000,
      idx
    );
  }
  await client.waitFor(
    (m) => m.type === "event" && m.eventType === "board_finished",
    `${boardLabel} board_finished`
  );
}

async function main() {
  console.log("1. Tafel aanmaken met N (mens) en O/Z/W (bots)...");
  const createRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      title: "Bid ActingSeat Z Test",
      isOpen: false,
      seats: {
        N: { name: "Noord", isRobot: false },
        O: { name: "Bot O", isRobot: true },
        Z: { name: "Bot Z", isRobot: true },
        W: { name: "Bot W", isRobot: true },
      },
    }),
  });
  assert.ok(createRes.status === 200 || createRes.status === 201, `POST /tables faalde: ${createRes.status}`);
  const { tableId, tokens } = await createRes.json();

  const nClient = await connectClient(tableId, tokens.N, "N");
  try {
    await nClient.waitFor((m) => m.type === "welcome", "welcome N");

    // Bord 1: dealer N — gebruik reqId "client-5" alvast op bord 1
    let idx = nClient.messages.length;
    nClient.send({ type: "start_mock_board" });
    await nClient.waitFor(
      (m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING",
      "board 1 snapshot",
      4000,
      idx
    );
    await passOutBoard(nClient, ["N", "O", "Z", "W"], "b1", "client-5");

    // Bord 2: dealer O
    idx = nClient.messages.length;
    nClient.send({ type: "start_mock_board" });
    await nClient.waitFor(
      (m) => m.type === "snapshot" && m.boardNo === 2 && m.phase === "BIDDING",
      "board 2 snapshot",
      4000,
      idx
    );
    await passOutBoard(nClient, ["O", "Z", "W", "N"], "b2");

    // Bord 3: dealer Z, turn Z, N executor van O, Z, W
    console.log("2. Bord 3 starten (dealer: Z, turn: Z) en 1♦ bieden namens Z met hergebruikte reqId 'client-5'...");
    idx = nClient.messages.length;
    nClient.send({ type: "start_mock_board" });
    const snap3 = await nClient.waitFor(
      (m) => m.type === "snapshot" && m.boardNo === 3 && m.phase === "BIDDING",
      "board 3 snapshot",
      4000,
      idx
    );
    assert.equal(snap3.dealer, "Z");
    assert.equal(snap3.turn, "Z");
    assert.deepEqual(snap3.robotMeta?.executors, { O: "N", Z: "N", W: "N" });

    idx = nClient.messages.length;
    nClient.send({ type: "bid", call: "1♦", actingSeat: "Z", reqId: "client-5" });
    const bidEv = await nClient.waitFor(
      (m) => m.type === "event" && m.eventType === "bid_made",
      "bid_made Z 1♦",
      4000,
      idx
    );
    assert.equal(bidEv.payload.seat, "Z");
    assert.equal(bidEv.payload.call, "1♦");
    assert.equal(bidEv.payload.nextTurn, "W");
    console.log("   OK: bid_made { seat: 'Z', call: '1♦', nextTurn: 'W' }");

    // Duplicate reqId op hetzelfde bord moet error teruggeven (nooit stille return)
    console.log("3. Zelfde reqId 'client-5' nogmaals op bord 3 -> moet error-event met reqId teruggeven...");
    idx = nClient.messages.length;
    nClient.send({ type: "bid", call: "1♥", actingSeat: "W", reqId: "client-5" });
    const errEv = await nClient.waitFor(
      (m) => m.type === "error" && m.reqId === "client-5",
      "error DUPLICATE_REQUEST for reqId client-5",
      4000,
      idx
    );
    assert.equal(errEv.code, "DUPLICATE_REQUEST");
    assert.ok(errEv.message && errEv.message.length > 0);
    console.log("   OK: error { code: 'DUPLICATE_REQUEST', reqId: 'client-5' }");

    console.log("Alle bid-actingSeat tests geslaagd!");
  } finally {
    nClient.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
