// tests/test-pbn.mjs
// E2E-test voor POST /tables/:tableId/pbn en DELETE /tables/:tableId/pbn (casual tafels).
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-pbn.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const WS_BASE = BASE_URL.replace(/^http/i, "ws");
const TEST_ORIGIN = "http://localhost:5173";

const BOARD_1 = {
  boardNo: 10,
  dealer: "O",
  vulnerable: "EW",
  hands: {
    N: ["♠A", "♠H", "♠V", "♠B", "♥A", "♥H", "♥V", "♦A", "♦H", "♦V", "♣A", "♣H", "♣V"],
    O: ["♠10", "♠9", "♠8", "♠7", "♥B", "♥10", "♥9", "♦B", "♦10", "♦9", "♣B", "♣10", "♣9"],
    Z: ["♠6", "♠5", "♠4", "♥8", "♥7", "♥6", "♦8", "♦7", "♦6", "♣8", "♣7", "♣6", "♣5"],
    W: ["♠3", "♠2", "♥5", "♥4", "♥3", "♥2", "♦5", "♦4", "♦3", "♦2", "♣4", "♣3", "♣2"],
  },
  originalOrientation: "EW",
  originalContract: "3SA",
  originalDeclarer: "O",
  originalResult: "3SA+1",
  originalScore: -430,
};

const BOARD_2 = {
  boardNo: 11,
  dealer: "Z",
  vulnerable: "both",
  hands: {
    N: ["♠2", "♠3", "♠4", "♠5", "♥2", "♥3", "♥4", "♦2", "♦3", "♦4", "♣2", "♣3", "♣4"],
    O: ["♠6", "♠7", "♠8", "♠9", "♥5", "♥6", "♥7", "♦5", "♦6", "♦7", "♣5", "♣6", "♣7"],
    Z: ["♠10", "♠B", "♠V", "♥8", "♥9", "♥10", "♦8", "♦9", "♦10", "♣8", "♣9", "♣10", "♣B"],
    W: ["♠H", "♠A", "♥B", "♥V", "♥H", "♥A", "♦B", "♦V", "♦H", "♦A", "♣V", "♣H", "♣A"],
  },
  originalOrientation: "NS",
  originalContract: "3♥",
  originalDeclarer: "W",
  originalResult: "-1",
  originalScore: -50,
};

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
            const summary = messages.slice(afterIndex).map((m) => `${m.type}:${m.eventType ?? ""}#${m.seq ?? "?"}`).join(", ");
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
  console.log("1. Casual tafel aanmaken...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "PBN Testtafel",
      isOpen: false,
      seats: {
        N: { name: "Noord" },
        O: { name: "Oost" },
        Z: { name: "Zuid" },
        W: { name: "West" },
      },
    }),
  });
  assert.equal(createRes.ok, true, `POST /tables/casual faalde: ${createRes.status}`);
  const { tableId, tokens } = await createRes.json();

  console.log("2. Auth & CORS-checks op POST/DELETE /tables/:tableId/pbn...");
  const noAuth = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
    body: JSON.stringify({ boards: [BOARD_1] }),
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const specPost = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.spec, Origin: TEST_ORIGIN },
    body: JSON.stringify({ boards: [BOARD_1] }),
  });
  assert.equal(specPost.status, 403);
  assert.equal((await specPost.json()).error, "SPECTATOR_FORBIDDEN");
  assert.equal(specPost.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const specDel = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "DELETE",
    headers: { "X-Seat-Token": tokens.spec, Origin: TEST_ORIGIN },
  });
  assert.equal(specDel.status, 403);
  assert.equal((await specDel.json()).error, "SPECTATOR_FORBIDDEN");
  assert.equal(specDel.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  console.log("3. Validatie: dubbele / missende kaart → 400 INVALID_PBN...");
  const dupBoard = structuredClone(BOARD_1);
  dupBoard.hands.N[0] = dupBoard.hands.N[1]; // duplicate ♠H, missing ♠A
  const dupRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
    body: JSON.stringify({ boards: [dupBoard] }),
  });
  assert.equal(dupRes.status, 400);
  assert.equal((await dupRes.json()).error, "INVALID_PBN");

  const missBoard = structuredClone(BOARD_1);
  missBoard.hands.W.pop();
  const missRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
    body: JSON.stringify({ boards: [missBoard] }),
  });
  assert.equal(missRes.status, 400);
  assert.equal((await missRes.json()).error, "INVALID_PBN");

  console.log("4. Geldige upload met 2 borden + WebSocket clients...");
  const clientN = await connectClient(tableId, tokens.N, "Noord");
  const clientO = await connectClient(tableId, tokens.O, "Oost");
  const clientZ = await connectClient(tableId, tokens.Z, "Zuid");
  const clientW = await connectClient(tableId, tokens.W, "West");
  const clientSpec = await connectClient(tableId, tokens.spec, "Spec");

  for (const c of [clientN, clientO, clientZ, clientW, clientSpec]) {
    await c.waitFor((m) => m.type === "welcome", "welcome");
  }

  const uploadRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
    body: JSON.stringify({
      label: "Clubavond 12 dec — Paar 7",
      boards: [BOARD_1, BOARD_2],
    }),
  });
  assert.equal(uploadRes.status, 200);
  assert.equal(uploadRes.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);
  const uploadJson = await uploadRes.json();
  assert.deepEqual(uploadJson, {
    ok: true,
    pbnMeta: {
      label: "Clubavond 12 dec — Paar 7",
      totalBoards: 2,
      currentBoardIndex: 0,
      boardNumbers: [10, 11],
    },
  });

  const loadedEv = await clientSpec.waitFor(
    (m) => m.type === "event" && m.eventType === "pbn_loaded",
    "pbn_loaded"
  );
  assert.deepEqual(loadedEv.payload, {
    label: "Clubavond 12 dec — Paar 7",
    totalBoards: 2,
    boardNumbers: [10, 11],
    loadedBy: "N",
  });

  const preSnapSpec = await clientSpec.waitFor(
    (m) => m.type === "snapshot" && m.pbnMeta?.totalBoards === 2,
    "snapshot with pbnMeta"
  );
  assert.deepEqual(preSnapSpec.pbnMeta, {
    label: "Clubavond 12 dec — Paar 7",
    totalBoards: 2,
    currentBoardIndex: 0,
    boardNumbers: [10, 11],
  });
  assert.equal(preSnapSpec.hand.length, 0);
  assert.ok(!JSON.stringify(preSnapSpec).includes("3SA+1"), "originalResult mag niet in snapshot lekken");
  assert.ok(!JSON.stringify(preSnapSpec).includes("3♥"), "originalContract bord 2 mag niet in snapshot lekken");
  assert.equal("pbnBoardResult" in preSnapSpec, false);

  console.log("5. Bord 1 starten via start_mock_board...");
  const markB1 = clientN.messages.length;
  clientN.send({ type: "start_mock_board" });

  const snap1N = await clientN.waitForNew((m) => m.type === "snapshot" && m.phase === "BIDDING", markB1, "B1 N");
  const snap1O = await clientO.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 10, "B1 O");
  const snap1Z = await clientZ.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 10, "B1 Z");
  const snap1W = await clientW.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 10, "B1 W");
  const snap1Spec = await clientSpec.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 10, "B1 Spec");

  assert.equal(snap1N.boardNo, 10);
  assert.equal(snap1N.dealer, "O");
  assert.equal(snap1N.vulnerable, "EW");
  assert.equal(snap1N.turn, "O");
  assert.deepEqual(snap1N.hand, BOARD_1.hands.N);
  assert.deepEqual(snap1O.hand, BOARD_1.hands.O);
  assert.deepEqual(snap1Z.hand, BOARD_1.hands.Z);
  assert.deepEqual(snap1W.hand, BOARD_1.hands.W);
  assert.deepEqual(snap1Spec.hand, []);
  assert.equal(snap1N.pbnMeta?.currentBoardIndex, 0);
  assert.equal("pbnBoardResult" in snap1N, false);
  assert.equal("pbnBoardResult" in snap1Spec, false);
  assert.ok(!JSON.stringify(snap1Spec).includes("originalContract"));

  console.log("6. Bord 1 rondpassen → BOARD_FINISHED bevat wél pbnBoardResult...");
  const markB1End = clientN.messages.length;
  clientO.send({ type: "bid", call: "Pas" });
  clientZ.send({ type: "bid", call: "Pas" });
  clientW.send({ type: "bid", call: "Pas" });
  clientN.send({ type: "bid", call: "Pas" });

  const b1FinishedEv = await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "board_finished" && m.payload?.boardNo === 10,
    "B1 finished"
  );
  assert.deepEqual(b1FinishedEv.payload?.pbnBoardResult, {
    boardNo: 10,
    originalOrientation: "EW",
    originalContract: "3SA",
    originalDeclarer: "O",
    originalResult: "3SA+1",
    originalScore: -430,
  });

  const b1FinishedSnap = await clientN.waitForNew(
    (m) => m.type === "snapshot" && m.phase === "BOARD_FINISHED" && m.boardNo === 10,
    markB1End,
    "B1 BOARD_FINISHED snapshot"
  );
  assert.deepEqual(b1FinishedSnap.pbnBoardResult, {
    boardNo: 10,
    originalOrientation: "EW",
    originalContract: "3SA",
    originalDeclarer: "O",
    originalResult: "3SA+1",
    originalScore: -430,
  });

  console.log("6b. Bord 2 starten (3♥ / W / -1) — geen pbnBoardResult in BIDDING & PLAYING...");
  const markB2 = clientN.messages.length;
  clientN.send({ type: "start_mock_board" });

  const snap2N = await clientN.waitForNew((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 11, markB2, "B2 N");
  const snap2O = await clientO.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 11, "B2 O");
  const snap2Z = await clientZ.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 11, "B2 Z");
  const snap2W = await clientW.waitFor((m) => m.type === "snapshot" && m.phase === "BIDDING" && m.boardNo === 11, "B2 W");

  assert.equal(snap2N.boardNo, 11);
  assert.equal(snap2N.dealer, "Z");
  assert.equal(snap2N.vulnerable, "both");
  assert.equal(snap2N.turn, "Z");
  assert.equal(snap2N.pbnMeta?.currentBoardIndex, 1);
  assert.equal("pbnBoardResult" in snap2N, false);
  assert.ok(!JSON.stringify(snap2N).includes("3♥"));
  assert.deepEqual(snap2N.hand, BOARD_2.hands.N);
  assert.deepEqual(snap2O.hand, BOARD_2.hands.O);
  assert.deepEqual(snap2Z.hand, BOARD_2.hands.Z);
  assert.deepEqual(snap2W.hand, BOARD_2.hands.W);

  // Bieden naar 3♥ door W, uitkomst door N -> PLAYING, en check via reconnect snapshot dat pbnBoardResult ontbreekt
  clientZ.send({ type: "bid", call: "Pas" });
  clientW.send({ type: "bid", call: "3♥" });
  clientN.send({ type: "bid", call: "Pas" });
  clientO.send({ type: "bid", call: "Pas" });
  clientZ.send({ type: "bid", call: "Pas" });
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.phase === "OPENING_LEAD",
    "B2 OPENING_LEAD"
  );
  clientN.send({ type: "play", card: "♠2" });
  await clientN.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.phase === "PLAYING",
    "B2 PLAYING"
  );
  const specPlaying = await connectClient(tableId, tokens.spec, "SpecPlaying");
  const snap2Playing = await specPlaying.waitFor(
    (m) => m.type === "snapshot" && m.phase === "PLAYING" && m.boardNo === 11,
    "B2 PLAYING snapshot"
  );
  assert.equal("pbnBoardResult" in snap2Playing, false);
  assert.ok(!JSON.stringify(snap2Playing).includes("originalContract"));
  assert.ok(!JSON.stringify(snap2Playing).includes("originalResult"));
  assert.ok(!JSON.stringify(snap2Playing).includes("originalScore"));
  assert.ok(!JSON.stringify(snap2Playing).includes("-50"));
  specPlaying.close();

  console.log("7. DELETE /tables/:tableId/pbn wist reeks...");
  const delRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "DELETE",
    headers: { "X-Seat-Token": tokens.Z, Origin: TEST_ORIGIN },
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const clearedEv = await clientSpec.waitFor(
    (m) => m.type === "event" && m.eventType === "pbn_cleared",
    "pbn_cleared"
  );
  assert.equal(clearedEv.payload.clearedBy, "Z");
  assert.equal("hands" in clearedEv.payload, false);

  const clearedSnap = await clientN.waitFor(
    (m) => m.type === "snapshot" && m.pbnMeta === undefined && m.boardNo === 11,
    "snapshot without pbnMeta"
  );
  assert.equal("pbnMeta" in clearedSnap, false);

  for (const c of [clientN, clientO, clientZ, clientW, clientSpec]) c.close();

  if (ADMIN_KEY) {
    console.log("8. Toernooitafel weigert POST/DELETE /pbn met 403...");
    const tTableId = `tourn-pbn-${Date.now()}`;
    const initRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      body: JSON.stringify({ tableId: tTableId, managedByTournament: true }),
    });
    assert.equal(initRes.ok, true);
    const { tokens: tTokens } = await initRes.json();

    const tPost = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/pbn`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Seat-Token": tTokens.N },
      body: JSON.stringify({ boards: [BOARD_1] }),
    });
    assert.equal(tPost.status, 403);
    assert.equal((await tPost.json()).error, "TOURNAMENT_TABLE_FORBIDDEN");

    const tDel = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/pbn`, {
      method: "DELETE",
      headers: { "X-Seat-Token": tTokens.N },
    });
    assert.equal(tDel.status, 403);
    assert.equal((await tDel.json()).error, "TOURNAMENT_TABLE_FORBIDDEN");
  }

  console.log("ALLE PBN E2E-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
