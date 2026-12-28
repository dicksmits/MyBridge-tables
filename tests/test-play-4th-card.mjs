// tests/test-play-4th-card.mjs
// E2E-test voor slag 1 compleet uitspelen (4e kaart via actingSeat: "W" van N)
// inclusief controle dat:
// - een eerder voor bid gebruikt reqId ("client-3") niet botst met play ("client-3")
// - card_played (trickLen: 4) en trick_won netjes worden gebroadcast
// - een echte dubbele play met dezelfde reqId een error { code: "DUPLICATE_REQUEST", reqId } teruggeeft

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const WS_BASE = BASE_URL.replace(/^http/i, "ws");

// N: ♣10, O: ♣2, Z: ♥4, W: ♣4 (W declarer in 1SA -> N komt uit)
const BOARD = {
  boardNo: 1,
  dealer: "W",
  vulnerable: "none",
  hands: {
    N: ["♣10", "♠A", "♠H", "♠V", "♥A", "♥H", "♥V", "♦A", "♦H", "♦V", "♣A", "♣H", "♣V"],
    O: ["♣2", "♠10", "♠9", "♠8", "♥B", "♥10", "♥9", "♦B", "♦10", "♦9", "♣B", "♣9", "♣8"],
    Z: ["♥4", "♠6", "♠5", "♠4", "♥8", "♥7", "♥6", "♦8", "♦7", "♦6", "♥5", "♥3", "♥2"],
    W: ["♣4", "♠3", "♠2", "♠7", "♣7", "♣6", "♣5", "♦5", "♦4", "♦3", "♦2", "♣3", "♠B"],
  },
};

function connectClient(tableId, token, clientName) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/tables/${encodeURIComponent(tableId)}/ws`);
    const messages = [];
    const waiters = [];
    let settled = false;

    const api = {
      messages,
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
      waitForNew(predicate, afterIndex, label, timeoutMs = 4000) {
        const hit = messages.slice(afterIndex).find(predicate);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const summary = messages
              .slice(afterIndex)
              .map((m) => `${m.type}:${m.eventType ?? ""}#${m.seq ?? "?"}`)
              .join(", ");
            rej(new Error(`[${clientName}] Timeout bij wachten op: ${label} (ontvangen: [${summary}])`));
          }, timeoutMs);
          waiters.push({ predicate, res, timer, minIndex: afterIndex });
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
      const idx = messages.length;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.minIndex !== undefined && idx < w.minIndex) continue;
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          w.res(msg);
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

async function main() {
  console.log("1. Casual tafel met mens N en bots O/Z/W aanmaken...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Play 4th Card Test",
      isOpen: false,
      seats: {
        N: { name: "Noord" },
      },
    }),
  });
  assert.equal(createRes.ok, true);
  const { tableId, tokens } = await createRes.json();

  for (const botSeat of ["O", "Z", "W"]) {
    const botRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/${botSeat}/robot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
      body: JSON.stringify({ name: `Bot ${botSeat}` }),
    });
    assert.equal(botRes.ok, true, `robot ${botSeat} faalde: ${botRes.status}`);
  }

  const pbnRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
    body: JSON.stringify({ boards: [BOARD] }),
  });
  assert.equal(pbnRes.ok, true);

  const clientN = await connectClient(tableId, tokens.N, "Noord");
  await clientN.waitFor((m) => m.type === "welcome", "welcome N");

  console.log("2. Bord starten en bieden (W declarer 1SA, gebruik reqId 'client-3' alvast bij bid)...");
  clientN.send({ type: "start_mock_board" });
  await clientN.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING", "BIDDING");

  // W: 1SA (client-3!), N: Pas, O: Pas, Z: Pas
  let mark = clientN.messages.length;
  clientN.send({ type: "bid", call: "1SA", actingSeat: "W", reqId: "client-3" });
  await clientN.waitForNew((m) => m.type === "event" && m.eventType === "bid_made" && m.payload.call === "1SA", mark, "W 1SA");

  mark = clientN.messages.length;
  clientN.send({ type: "bid", call: "Pas", reqId: "bid-n" });
  await clientN.waitForNew((m) => m.type === "event" && m.eventType === "bid_made" && m.payload.seat === "N", mark, "N Pas");

  mark = clientN.messages.length;
  clientN.send({ type: "bid", call: "Pas", actingSeat: "O", reqId: "bid-o" });
  await clientN.waitForNew((m) => m.type === "event" && m.eventType === "bid_made" && m.payload.seat === "O", mark, "O Pas");

  mark = clientN.messages.length;
  clientN.send({ type: "bid", call: "Pas", actingSeat: "Z", reqId: "bid-z" });
  const openingLeadEv = await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload.phase === "OPENING_LEAD",
    mark,
    "OPENING_LEAD"
  );
  assert.equal(openingLeadEv.payload.declarer, "W");
  assert.equal(openingLeadEv.payload.nextTurn, "N");

  console.log("3. Slag 1 compleet uitspelen (N: ♣10, O: ♣2, Z: ♥4, W: ♣4 met reqId 'client-3')...");
  mark = clientN.messages.length;
  clientN.send({ type: "play", card: "♣10", reqId: "client-1" });
  await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload.seat === "N" && m.payload.card === "♣10" && m.payload.trickLen === 1,
    mark,
    "card 1 N ♣10"
  );

  mark = clientN.messages.length;
  clientN.send({ type: "play", card: "♣2", actingSeat: "O", reqId: "client-2" });
  await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload.seat === "O" && m.payload.card === "♣2" && m.payload.trickLen === 2,
    mark,
    "card 2 O ♣2"
  );

  mark = clientN.messages.length;
  clientN.send({ type: "play", card: "♥4", actingSeat: "Z", reqId: "client-4" });
  await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload.seat === "Z" && m.payload.card === "♥4" && m.payload.trickLen === 3,
    mark,
    "card 3 Z ♥4"
  );

  // 4e kaart met zelfde reqId 'client-3' als het eerdere bid
  mark = clientN.messages.length;
  clientN.send({ type: "play", card: "♣4", actingSeat: "W", reqId: "client-3" });
  const card4Ev = await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload.seat === "W" && m.payload.card === "♣4" && m.payload.trickLen === 4,
    mark,
    "card 4 W ♣4"
  );
  assert.equal(card4Ev.payload.nextTurn, "N");
  assert.equal(card4Ev.payload.phase, "PLAYING");

  const trickWonEv = await clientN.waitForNew(
    (m) => m.type === "event" && m.eventType === "trick_won",
    mark,
    "trick_won"
  );
  assert.equal(trickWonEv.payload.winner, "N");
  assert.deepEqual(trickWonEv.payload.tricksWon, { NS: 1, EW: 0 });

  console.log("4. Dubbele play met zelfde reqId 'client-3' moet error DUPLICATE_REQUEST geven...");
  mark = clientN.messages.length;
  clientN.send({ type: "play", card: "♠A", reqId: "client-3" });
  const dupErr = await clientN.waitForNew(
    (m) => m.type === "error" && m.reqId === "client-3",
    mark,
    "error DUPLICATE_REQUEST on play"
  );
  assert.equal(dupErr.code, "DUPLICATE_REQUEST");

  clientN.close();
  console.log("ALLE PLAY 4TH-CARD E2E-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
