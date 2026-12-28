// tests/test-dummy-auth.mjs
// E2E-test: bot-dummy (Z) mag tijdens PLAYING nooit via een robot-executor of zichzelf spelen
// terwijl mens (N) leider is; alleen N (actingSeat: "Z") mag namens Z spelen.
//
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 node tests/test-dummy-auth.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const WS_BASE = BASE_URL.replace(/^http/i, "ws");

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
      waitFor(predicate, label, timeoutMs = 4000) {
        const hit = messages.find(predicate);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const summary = messages
              .map((m) => `${m.type}:${m.eventType ?? m.code ?? ""}#${m.seq ?? "?"}`)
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
      if (!settled) reject(err);
    });
  });
}

async function joinSeat(tableId, seat, name) {
  const res = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seat, name }),
  });
  assert.equal(res.status, 200, `join ${seat} failed with ${res.status}`);
  return (await res.json()).token;
}

async function setBot(tableId, seat, token, name) {
  const res = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/${seat}/robot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": token },
    body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 200, `setBot ${seat} failed with ${res.status}`);
  return res.json();
}

async function main() {
  const tableId = `dummy-auth-${Date.now()}`;
  console.log(`1. Casual tafel aanmaken (${tableId}): N & O mens, Z & W bot...`);
  const tokenN = await joinSeat(tableId, "N", "Noord Mens");
  const tokenO = await joinSeat(tableId, "O", "Oost Mens");

  const N = await connectClient(tableId, tokenN, "Noord");
  const O = await connectClient(tableId, tokenO, "Oost");
  await Promise.all([
    N.waitFor((m) => m.type === "welcome", "welcome N"),
    O.waitFor((m) => m.type === "welcome", "welcome O"),
  ]);

  await setBot(tableId, "Z", tokenN, "Bot Z");
  const botWData = await setBot(tableId, "W", tokenN, "Bot W");
  const biddingExecutors = botWData.robotMeta.executors;
  assert.ok(biddingExecutors.Z && biddingExecutors.W, "Beide bots moeten tijdens setup/BIDDING een executor hebben");

  console.log(`   Bied-executors: Z->${biddingExecutors.Z}, W->${biddingExecutors.W}`);

  console.log("2. Bord starten en bieden naar 1SA door N (dummy = Z bot)...");
  N.send({ type: "start_mock_board", reqId: "start-1" });
  const [snapNBid, snapOBid] = await Promise.all([
    N.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", "N BIDDING"),
    O.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", "O BIDDING"),
  ]);

  const execZClient = biddingExecutors.Z === "N" ? N : O;
  const execWClient = biddingExecutors.W === "N" ? N : O;

  N.send({ type: "bid", call: "1SA", reqId: "bid-n" });
  await O.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "N", "bid N");
  O.send({ type: "bid", call: "Pas", reqId: "bid-o" });
  await N.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "O", "bid O");
  execZClient.send({ type: "bid", call: "Pas", actingSeat: "Z", reqId: "bid-z" });
  await N.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "Z", "bid Z");
  execWClient.send({ type: "bid", call: "Pas", actingSeat: "W", reqId: "bid-w" });

  await N.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.phase === "OPENING_LEAD",
    "OPENING_LEAD"
  );

  console.log("3. Uitkomst door O -> dummy Z gaat open en wordt uit actieve robot-executie gehaald...");
  const oLeadCard = snapOBid.hand[0];
  O.send({ type: "play", card: oLeadCard, reqId: "lead-o" });

  const dummyEv = await N.waitFor(
    (m) => m.type === "event" && m.eventType === "dummy_shown",
    "dummy_shown"
  );
  assert.equal(dummyEv.payload?.dummySeat, "Z");
  const zCards = dummyEv.payload?.cards;
  assert.equal(zCards?.length, 13);

  const epochBeforePlay = Math.max(snapNBid.robotMeta?.epoch ?? 0, snapOBid.robotMeta?.epoch ?? 0);
  const [snapNPlay, snapOPlay] = await Promise.all([
    N.waitFor(
      (m) => m.type === "snapshot" && m.phase === "PLAYING" && (m.robotMeta?.epoch ?? 0) > epochBeforePlay,
      "N PLAYING snapshot na dummy_shown"
    ),
    O.waitFor(
      (m) => m.type === "snapshot" && m.phase === "PLAYING" && (m.robotMeta?.epoch ?? 0) > epochBeforePlay,
      "O PLAYING snapshot na dummy_shown"
    ),
  ]);

  assert.equal(snapNPlay.declarer, "N");
  assert.equal(snapNPlay.dummySeat, "Z");
  assert.equal(snapNPlay.turn, "Z");
  assert.equal(snapNPlay.robotMeta.executors.Z, undefined, "Z mag geen actieve robot-executor meer hebben tijdens PLAYING");
  assert.equal(snapOPlay.robotMeta.executors.Z, undefined, "O mag geen actieve robot-executor voor Z meer hebben");
  assert.equal(snapOPlay.executorHands?.Z, undefined, "O mag geen executorHands voor dummy Z ontvangen");
  assert.equal(snapNPlay.executorHands?.Z, undefined, "N mag geen executorHands voor dummy Z ontvangen");

  console.log("4. Verifieer dat O (oude/niet-leider robot-executor) geweigerd wordt voor dummy Z...");
  const leadSuit = oLeadCard[0];
  const validZCard = zCards.find((c) => c[0] === leadSuit) ?? zCards[0];

  O.send({ type: "play", card: validZCard, actingSeat: "Z", reqId: "o-hijack-dummy" });
  const oErr = await O.waitFor(
    (m) => m.type === "error" && m.reqId === "o-hijack-dummy",
    "O geweigerd voor dummy Z"
  );
  assert.equal(oErr.code, "FORBIDDEN", `Verwachtte FORBIDDEN voor O->Z, kreeg ${oErr.code}`);

  console.log("5. Verifieer dat alleen N (mens, leider) voor dummy Z mag spelen...");
  N.send({ type: "play", card: validZCard, actingSeat: "Z", reqId: "n-plays-dummy" });
  const playedEv = await O.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "Z",
    "N speelt kaart namens dummy Z"
  );
  assert.equal(playedEv.payload?.card, validZCard);
  assert.equal(playedEv.payload?.nextTurn, "W");

  N.close();
  O.close();
  console.log("E2E DUMMY AUTH OK: bot-dummy Z is uitgesloten van robot-executie en alleen leider N mag voor Z spelen.");
}

main().catch((err) => {
  console.error("E2E DUMMY AUTH FAILED:", err);
  process.exit(1);
});
