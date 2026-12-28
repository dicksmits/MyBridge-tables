// tests/test-human-dummy-bot-declarer.mjs
// E2E-test: Z (bot) is leider (declarer: "Z"), N (mens) is dummy (dummySeat: "N"),
// N is executor van Z.
// - Snapshot voor N tijdens PLAYING bevat zowel `hand` (van N) als `executorHands["Z"]` (van Z).
// - N speelt tijdens PLAYING zowel voor Z (actingSeat: "Z") als voor N (met of zonder actingSeat: "N").
//
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 node tests/test-human-dummy-bot-declarer.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const WS_BASE = BASE_URL.replace(/^http/i, "ws");

const RANK_ORDER = {
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
  "10": 10,
  B: 11,
  V: 12,
  H: 13,
  A: 14,
};

function cardSuit(card) {
  return card[0];
}

function cardRank(card) {
  return RANK_ORDER[card.slice(1)] ?? 0;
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

function pickFollowLowest(hand, leadSuit) {
  const matching = hand.filter((c) => cardSuit(c) === leadSuit).sort((a, b) => cardRank(a) - cardRank(b));
  if (matching.length > 0) return matching[0];
  return hand[0];
}

function pickFollowHighest(hand, leadSuit) {
  const matching = hand.filter((c) => cardSuit(c) === leadSuit).sort((a, b) => cardRank(b) - cardRank(a));
  if (matching.length > 0) return matching[0];
  return hand[0];
}

async function main() {
  const tableId = `human-dummy-bot-decl-${Date.now()}`;
  console.log(`1. Casual tafel aanmaken (${tableId}): N mens, O/Z/W bot...`);
  const tokenN = await joinSeat(tableId, "N", "Noord Mens");
  const N = await connectClient(tableId, tokenN, "Noord");
  await N.waitFor((m) => m.type === "welcome", "welcome N");

  await setBot(tableId, "O", tokenN, "Bot O");
  await setBot(tableId, "Z", tokenN, "Bot Z");
  const botWData = await setBot(tableId, "W", tokenN, "Bot W");
  assert.deepEqual(botWData.robotMeta.executors, { O: "N", Z: "N", W: "N" });

  console.log("2. Bord starten en bieden naar 1SA door bot Z (dummy = mens N)...");
  N.send({ type: "start_mock_board", reqId: "start-1" });
  const snapBid = await N.waitFor(
    (m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING",
    "N BIDDING"
  );

  // N: Pas, O: Pas, Z: 1SA, W: Pas, N: Pas, O: Pas -> contract 1SA door Z
  const bids = [
    { call: "Pas", actingSeat: undefined },
    { call: "Pas", actingSeat: "O" },
    { call: "1SA", actingSeat: "Z" },
    { call: "Pas", actingSeat: "W" },
    { call: "Pas", actingSeat: undefined },
    { call: "Pas", actingSeat: "O" },
  ];
  for (let i = 0; i < bids.length; i++) {
    const idx = N.messages.length;
    const b = bids[i];
    N.send({
      type: "bid",
      call: b.call,
      ...(b.actingSeat ? { actingSeat: b.actingSeat } : {}),
      reqId: `bid-${i}`,
    });
    await N.waitFor((m) => m.type === "event" && m.eventType === "bid_made", `bid-${i}`, 4000, idx);
  }

  const openingEv = await N.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.phase === "OPENING_LEAD",
    "OPENING_LEAD"
  );
  assert.equal(openingEv.payload?.declarer, "Z");
  assert.equal(openingEv.payload?.nextTurn, "W");

  const hands = {
    N: [...snapBid.hand],
    O: [...snapBid.executorHands.O],
    Z: [...snapBid.executorHands.Z],
    W: [...snapBid.executorHands.W],
  };

  // Kies een uitkomstkleur waarin Z de hoogste kaart heeft zodat Z slag 1 wint en slag 2 uitkomt
  let leadCard = hands.W[0];
  for (const cand of hands.W) {
    const suit = cardSuit(cand);
    const zBest = pickFollowHighest(hands.Z, suit);
    if (cardSuit(zBest) !== suit) continue;
    const nLow = pickFollowLowest(hands.N, suit);
    const oLow = pickFollowLowest(hands.O, suit);
    const nRank = cardSuit(nLow) === suit ? cardRank(nLow) : 0;
    const oRank = cardSuit(oLow) === suit ? cardRank(oLow) : 0;
    if (cardRank(zBest) > Math.max(cardRank(cand), nRank, oRank)) {
      leadCard = cand;
      break;
    }
  }
  const leadSuit = cardSuit(leadCard);

  console.log(`3. Uitkomst door bot W (${leadCard}) -> dummy N gaat open...`);
  let idx = N.messages.length;
  N.send({ type: "play", card: leadCard, actingSeat: "W", reqId: "lead-w" });
  hands.W.splice(hands.W.indexOf(leadCard), 1);

  const dummyEv = await N.waitFor(
    (m) => m.type === "event" && m.eventType === "dummy_shown",
    "dummy_shown",
    4000,
    idx
  );
  assert.equal(dummyEv.payload?.dummySeat, "N");

  // Verifieer dat snapshot voor N tijdens PLAYING zowel hand (van N) als executorHands["Z"] bevat
  console.log("4. Verifieer snapshot voor N in PLAYING (hand van N en executorHands['Z'])...");
  const N2 = await connectClient(tableId, tokenN, "Noord-reconnect");
  const snapPlay = await N2.waitFor(
    (m) => m.type === "snapshot" && m.phase === "PLAYING",
    "N reconnect PLAYING snapshot"
  );
  assert.equal(snapPlay.declarer, "Z");
  assert.equal(snapPlay.dummySeat, "N");
  assert.equal(snapPlay.turn, "N");
  assert.ok(Array.isArray(snapPlay.hand) && snapPlay.hand.length === 13, "snapshot.hand moet N's hand bevatten");
  assert.ok(
    Array.isArray(snapPlay.executorHands?.Z) && snapPlay.executorHands.Z.length === 13,
    "snapshot.executorHands['Z'] moet Z's hand bevatten"
  );
  assert.ok(Array.isArray(snapPlay.declarerHand) && snapPlay.declarerHand.length === 13, "snapshot.declarerHand moet Z's hand bevatten");
  assert.equal(snapPlay.robotMeta?.executors?.Z, "N", "N moet executor van bot Z zijn");

  // Slag 1: N speelt zonder actingSeat (turn === dummySeat)
  console.log("5. Slag 1: N speelt voor dummy N (zonder actingSeat), daarna O en Z...");
  const nCard1 = pickFollowLowest(hands.N, leadSuit);
  idx = N2.messages.length;
  N2.send({ type: "play", card: nCard1, reqId: "play-n-1" });
  const playedN1 = await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "N",
    "card_played N (slag 1)",
    4000,
    idx
  );
  assert.equal(playedN1.payload?.card, nCard1);
  assert.equal(playedN1.payload?.nextTurn, "O");
  hands.N.splice(hands.N.indexOf(nCard1), 1);

  const oCard1 = pickFollowLowest(hands.O, leadSuit);
  idx = N2.messages.length;
  N2.send({ type: "play", card: oCard1, actingSeat: "O", reqId: "play-o-1" });
  await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "O",
    "card_played O (slag 1)",
    4000,
    idx
  );
  hands.O.splice(hands.O.indexOf(oCard1), 1);

  const zCard1 = pickFollowHighest(hands.Z, leadSuit);
  idx = N2.messages.length;
  N2.send({ type: "play", card: zCard1, actingSeat: "Z", reqId: "play-z-1" });
  const wonEv = await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "trick_won",
    "trick_won slag 1",
    4000,
    idx
  );
  hands.Z.splice(hands.Z.indexOf(zCard1), 1);
  const trick1Winner = wonEv.payload?.winner;
  assert.equal(trick1Winner, "Z", `Verwachtte dat Z slag 1 wint, kreeg ${trick1Winner}`);

  // Slag 2: turn === declarer ("Z") -> N speelt eerst voor Z (actingSeat: "Z") en daarna voor N (actingSeat: "N")
  console.log("6. Slag 2: N speelt eerst voor bot-leider Z (actingSeat: 'Z') en daarna voor dummy N (actingSeat: 'N')...");
  const zCard2 = hands.Z[0];
  const leadSuit2 = cardSuit(zCard2);
  idx = N2.messages.length;
  N2.send({ type: "play", card: zCard2, actingSeat: "Z", reqId: "play-z-2" });
  const playedZ2 = await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "Z",
    "card_played Z (slag 2)",
    4000,
    idx
  );
  assert.equal(playedZ2.payload?.card, zCard2);
  assert.equal(playedZ2.payload?.nextTurn, "W");
  hands.Z.splice(hands.Z.indexOf(zCard2), 1);

  const wCard2 = pickFollowLowest(hands.W, leadSuit2);
  idx = N2.messages.length;
  N2.send({ type: "play", card: wCard2, actingSeat: "W", reqId: "play-w-2" });
  await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "W",
    "card_played W (slag 2)",
    4000,
    idx
  );
  hands.W.splice(hands.W.indexOf(wCard2), 1);

  const nCard2 = pickFollowLowest(hands.N, leadSuit2);
  idx = N2.messages.length;
  N2.send({ type: "play", card: nCard2, actingSeat: "N", reqId: "play-n-2" });
  const playedN2 = await N2.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "N",
    "card_played N (slag 2)",
    4000,
    idx
  );
  assert.equal(playedN2.payload?.card, nCard2);
  assert.equal(playedN2.payload?.nextTurn, "O");

  N2.close();
  N.close();
  console.log("E2E HUMAN DUMMY BOT DECLARER OK: N (mens) mag beide handen spelen wanneer Z (bot) leider is.");
}

main().catch((err) => {
  console.error("E2E HUMAN DUMMY BOT DECLARER FAILED:", err);
  process.exit(1);
});
