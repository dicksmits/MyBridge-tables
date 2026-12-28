// tests/test-summary.mjs
// E2E-test voor GET /tables/:tableId/summary en state.boardHistory (casual tafels).
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 node tests/test-summary.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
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
  originalResult: "+1",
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

async function fetchSummary(tableId, token) {
  const headers = { Origin: TEST_ORIGIN };
  if (token) headers["X-Seat-Token"] = token;
  return fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/summary`, { headers });
}

async function main() {
  console.log("1. Casual tafel aanmaken...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Summary Testtafel",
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

  console.log("2. Auth, method & CORS-checks op GET /tables/:tableId/summary...");
  const noAuth = await fetchSummary(tableId);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const badAuth = await fetchSummary(tableId, "fout-token");
  assert.equal(badAuth.status, 401);
  assert.equal(badAuth.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const postMethod = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/summary`, {
    method: "POST",
    headers: { "X-Seat-Token": tokens.N, Origin: TEST_ORIGIN },
  });
  assert.equal(postMethod.status, 405);
  assert.equal(postMethod.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);

  const initialPlayerRes = await fetchSummary(tableId, tokens.N);
  assert.equal(initialPlayerRes.status, 200);
  assert.equal(initialPlayerRes.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);
  const initialSummary = await initialPlayerRes.json();
  assert.deepEqual(initialSummary, {
    ok: true,
    tableId,
    totalBoardsPlayed: 0,
    totalNsScore: 0,
    boards: [],
  });

  const initialSpecRes = await fetchSummary(tableId, tokens.spec);
  assert.equal(initialSpecRes.status, 200);
  assert.equal((await initialSpecRes.json()).totalBoardsPlayed, 0);

  console.log("3. PBN-deck met 2 borden laden...");
  const loadRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pbn`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Seat-Token": tokens.N,
    },
    body: JSON.stringify({
      label: "Clubavond Test",
      boards: [BOARD_1, BOARD_2],
    }),
  });
  assert.equal(loadRes.status, 200);

  const clients = {
    N: await connectClient(tableId, tokens.N, "N"),
    O: await connectClient(tableId, tokens.O, "O"),
    Z: await connectClient(tableId, tokens.Z, "Z"),
    W: await connectClient(tableId, tokens.W, "W"),
  };

  try {
    for (const s of ["N", "O", "Z", "W"]) {
      await clients[s].waitFor((m) => m.type === "snapshot", `${s} init snapshot`);
    }

    console.log("4. Bord 1 starten (nog lopend → niet in /summary)...");
    const b1StartIdx = clients.N.messages.length;
    clients.N.send({ type: "start_board", boardIndex: 0 });
    await clients.N.waitForNew(
      (m) => m.type === "event" && m.eventType === "board_started" && m.payload?.boardNo === 10,
      b1StartIdx,
      "board 10 started"
    );

    const duringB1Res = await fetchSummary(tableId, tokens.spec);
    assert.equal(duringB1Res.status, 200);
    const duringB1 = await duringB1Res.json();
    assert.equal(duringB1.pbnLabel, "Clubavond Test");
    assert.equal(duringB1.totalBoardsPlayed, 0);
    assert.equal(duringB1.totalNsScore, 0);
    assert.deepEqual(duringB1.boards, []);
    const duringB1Raw = JSON.stringify(duringB1);
    assert.equal(duringB1Raw.includes("♠A"), false, "Actieve kaarten mogen nooit in /summary staan");
    assert.equal(duringB1Raw.includes("3♥"), false, "Ongespeeld PBN-bord mag nooit in /summary staan");

    console.log("5. Bord 1 spelen (3SA door N, claim alle 13 slagen)...");
    // Dealer is O (board 10): O: Pas, Z: Pas, W: Pas, N: 3SA, O: Pas, Z: Pas, W: Pas
    const b1BidIdx = clients.N.messages.length;
    const bidSeq1 = [
      ["O", "Pas"],
      ["Z", "Pas"],
      ["W", "Pas"],
      ["N", "3SA"],
      ["O", "Pas"],
      ["Z", "Pas"],
      ["W", "Pas"],
    ];
    for (const [seat, call] of bidSeq1) {
      const idx = clients[seat].messages.length;
      clients[seat].send({ type: "bid", call });
      await clients[seat].waitForNew(
        (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === seat && m.payload?.call === call,
        idx,
        `bid ${seat} ${call}`
      );
    }

    // Opening lead door O
    const leadIdx = clients.N.messages.length;
    clients.O.send({ type: "play", card: "♠10" });
    await clients.N.waitForNew(
      (m) => m.type === "event" && m.eventType === "dummy_shown",
      leadIdx,
      "dummy shown"
    );

    // N claimt alle 13 slagen; O en W accepteren
    const claimIdx = clients.N.messages.length;
    clients.N.send({ type: "claim", tricks: 13, explanation: "Alle topkaarten" });
    await clients.O.waitForNew(
      (m) => m.type === "event" && m.eventType === "claim_proposed",
      0,
      "claim proposed"
    );
    clients.O.send({ type: "claim_response", accept: true });
    clients.W.send({ type: "claim_response", accept: true });
    const b1Finished = await clients.N.waitForNew(
      (m) => m.type === "event" && m.eventType === "board_finished" && m.payload?.boardNo === 10,
      claimIdx,
      "board 10 finished"
    );
    assert.equal(b1Finished.payload.scoreNS, 520, "3SA +4 niet kwetsbaar = 100 + 300 + 120 = 520");

    const afterB1Res = await fetchSummary(tableId, tokens.N);
    assert.equal(afterB1Res.status, 200);
    const afterB1 = await afterB1Res.json();
    assert.equal(afterB1.ok, true);
    assert.equal(afterB1.tableId, tableId);
    assert.equal(afterB1.pbnLabel, "Clubavond Test");
    assert.equal(afterB1.totalBoardsPlayed, 1);
    assert.equal(afterB1.totalNsScore, 520);
    assert.equal(afterB1.boards.length, 1);
    assert.equal(afterB1.boards[0].boardNo, 10);
    assert.equal(afterB1.boards[0].dealer, "O");
    assert.equal(afterB1.boards[0].vulnerable, "EW");
    assert.equal(afterB1.boards[0].contract, "3SA");
    assert.equal(afterB1.boards[0].declarer, "N");
    assert.deepEqual(afterB1.boards[0].tricksWon, { NS: 13, EW: 0 });
    assert.equal(afterB1.boards[0].result, "+4");
    assert.equal(afterB1.boards[0].nsScore, 520);
    assert.equal(typeof afterB1.boards[0].finishedAt, "number");
    assert.ok(afterB1.boards[0].finishedAt > 0);
    assert.deepEqual(afterB1.boards[0].pbnBoardResult, {
      boardNo: 10,
      originalOrientation: "EW",
      originalContract: "3SA",
      originalDeclarer: "O",
      originalResult: "+1",
      originalScore: -430,
    });

    console.log("6. Bord 2 starten (lopend → nog niet in /summary)...");
    const b2StartIdx = clients.N.messages.length;
    clients.N.send({ type: "start_board", boardIndex: 1 });
    await clients.N.waitForNew(
      (m) => m.type === "event" && m.eventType === "board_started" && m.payload?.boardNo === 11,
      b2StartIdx,
      "board 11 started"
    );

    const duringB2 = await (await fetchSummary(tableId, tokens.spec)).json();
    assert.equal(duringB2.totalBoardsPlayed, 1, "Lopend bord 11 mag nog niet in /summary staan");
    assert.equal(duringB2.boards.length, 1);
    assert.equal(duringB2.boards[0].boardNo, 10);

    console.log("7. Bord 2 rondpassen (4x Pas)...");
    const b2EndIdx = clients.N.messages.length;
    // Dealer is Z (board 11)
    for (const seat of ["Z", "W", "N", "O"]) {
      const idx = clients[seat].messages.length;
      clients[seat].send({ type: "bid", call: "Pas" });
      await clients[seat].waitForNew(
        (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === seat && m.payload?.call === "Pas",
        idx,
        `pass ${seat}`
      );
    }
    await clients.N.waitForNew(
      (m) => m.type === "event" && m.eventType === "board_finished" && m.payload?.boardNo === 11 && m.payload?.passedOut === true,
      b2EndIdx,
      "board 11 passed out"
    );

    console.log("8. Eindcontrole GET /tables/:tableId/summary (speler én spectator)...");
    for (const [roleLabel, tok] of [
      ["speler N", tokens.N],
      ["spectator", tokens.spec],
    ]) {
      const finalRes = await fetchSummary(tableId, tok);
      assert.equal(finalRes.status, 200, `${roleLabel} status`);
      assert.equal(finalRes.headers.get("Access-Control-Allow-Origin"), TEST_ORIGIN);
      const finalSummary = await finalRes.json();
      assert.equal(finalSummary.ok, true);
      assert.equal(finalSummary.tableId, tableId);
      assert.equal(finalSummary.pbnLabel, "Clubavond Test");
      assert.equal(finalSummary.totalBoardsPlayed, 2);
      assert.equal(finalSummary.totalNsScore, 520);
      assert.equal(finalSummary.boards.length, 2);

      // Bord 1 (claim + pbnBoardResult)
      assert.equal(finalSummary.boards[0].boardNo, 10);
      assert.equal(finalSummary.boards[0].contract, "3SA");
      assert.equal(finalSummary.boards[0].declarer, "N");
      assert.equal(finalSummary.boards[0].result, "+4");
      assert.equal(finalSummary.boards[0].nsScore, 520);
      assert.equal(finalSummary.boards[0].pbnBoardResult?.originalContract, "3SA");

      // Bord 2 (rondpas)
      assert.equal(finalSummary.boards[1].boardNo, 11);
      assert.equal(finalSummary.boards[1].dealer, "Z");
      assert.equal(finalSummary.boards[1].vulnerable, "both");
      assert.equal(finalSummary.boards[1].contract, null);
      assert.equal(finalSummary.boards[1].declarer, null);
      assert.deepEqual(finalSummary.boards[1].tricksWon, { NS: 0, EW: 0 });
      assert.equal(finalSummary.boards[1].result, "Rondpas");
      assert.equal(finalSummary.boards[1].nsScore, 0);
      assert.equal(typeof finalSummary.boards[1].finishedAt, "number");
      assert.ok(finalSummary.boards[1].finishedAt > 0);
      assert.equal(finalSummary.boards[1].pbnBoardResult?.originalContract, "3♥");

      const raw = JSON.stringify(finalSummary);
      assert.equal(raw.includes("hands"), false, "Geen hands-veld in /summary");
      assert.equal(raw.includes("tokens"), false, "Geen tokens-veld in /summary");
    }

    console.log("ALLE SUMMARY E2E-TESTS GESLAAGD");
  } finally {
    for (const c of Object.values(clients)) c.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
