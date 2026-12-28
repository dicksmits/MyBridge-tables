// tests/test-edges.mjs
// Draaien met:
//   BASE_URL=http://localhost:8787 ADMIN_KEY=jouw-admin-key node ./tests/test-edges.mjs

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!ADMIN_KEY) {
  console.error("Zet ADMIN_KEY in je environment.");
  process.exit(1);
}

const WS_BASE = BASE_URL.replace(/^http/i, "ws");

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

function connectClient(tableId, token, clientName, lastSeq = 0) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/tables/${encodeURIComponent(tableId)}/ws`);
    const messages = [];
    const waiters = [];
    let settled = false;
    let closeInfo = null;

    const api = {
      name: clientName,
      ws,
      messages,
      lastSeq,
      get closeInfo() {
        return closeInfo;
      },
      sendRaw(raw) {
        ws.send(raw);
      },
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
            rej(new Error(`[${clientName}] Timeout op ${label} (kreeg: [${summary}])`));
          }, timeoutMs);
          waiters.push({ predicate, res, timer });
        });
      },
      waitForClose(timeoutMs = 4000) {
        if (closeInfo) return Promise.resolve(closeInfo);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            rej(new Error(`[${clientName}] Timeout op WebSocket close`));
          }, timeoutMs);
          api._closeWaiter = { res, timer };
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
      const hello = { type: "hello", token, clientName };
      if (lastSeq > 0) hello.lastSeq = lastSeq;
      api.send(hello);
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
      if (typeof msg.seq === "number" && msg.seq > api.lastSeq) api.lastSeq = msg.seq;
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          clearTimeout(waiters[i].timer);
          waiters[i].res(msg);
          waiters[i].splice?.(0, 0);
          waiters.splice(i, 1);
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      closeInfo = { code: ev.code, reason: ev.reason };
      if (api._closeWaiter) {
        clearTimeout(api._closeWaiter.timer);
        api._closeWaiter.res(closeInfo);
        api._closeWaiter = null;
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

async function createTable() {
  const res = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_KEY },
  });
  assert(res.ok, `POST /tables faalde: ${res.status}`);
  return res.json();
}

async function testPassedOut(tableId, tokens) {
  const N = await connectClient(tableId, tokens.N, "N");
  const O = await connectClient(tableId, tokens.O, "O");
  const Z = await connectClient(tableId, tokens.Z, "Z");
  const W = await connectClient(tableId, tokens.W, "W");

  await Promise.all([N, O, Z, W].map((c) => c.waitFor((m) => m.type === "welcome", "welcome")));
  N.send({ type: "start_mock_board", reqId: "s-pass" });
  await N.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "snap 1");

  for (const [seat, client] of [
    ["N", N],
    ["O", O],
    ["Z", Z],
    ["W", W],
  ]) {
    client.send({ type: "bid", call: "Pas", reqId: `p-${seat}` });
    await N.waitFor(
      (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === seat,
      `bid ${seat}`
    );
  }

  const finished = await N.waitFor(
    (m) => m.type === "event" && m.eventType === "board_finished",
    "board_finished na 4x Pas"
  );
  assert(finished.payload?.passedOut === true, "Verwachtte passedOut=true");
  console.log("A. 4x Pas -> BOARD_FINISHED (passedOut=true) OK");

  for (const c of [N, O, Z, W]) c.close();
}

async function testBiddingAndLeadRules(tableId, tokens) {
  const N = await connectClient(tableId, tokens.N, "N");
  const O = await connectClient(tableId, tokens.O, "O");
  const Z = await connectClient(tableId, tokens.Z, "Z");
  const W = await connectClient(tableId, tokens.W, "W");

  await Promise.all([N, O, Z, W].map((c) => c.waitFor((m) => m.type === "welcome", "welcome")));
  N.send({ type: "start_mock_board", reqId: "s-bid" });
  const [, snapO] = await Promise.all([
    N.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "snap 1"),
    O.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "snap O 1"),
  ]);

  // Ongeldig: dubbelen op eigen lijn
  N.send({ type: "bid", call: "1SA", reqId: "b-1sa" });
  await O.waitFor((m) => m.type === "event" && m.eventType === "bid_made", "1SA");
  O.send({ type: "bid", call: "Pas", reqId: "b-p1" });
  await Z.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "O",
    "O pas"
  );

  Z.send({ type: "bid", call: "Dbl", reqId: "b-dbl-own" });
  const errDbl = await Z.waitFor((m) => m.type === "error" && m.reqId === "b-dbl-own", "err dbl");
  assert(errDbl.code === "ILLEGAL_CARD", `Verwachtte ILLEGAL_CARD, kreeg ${errDbl.code}`);

  // Te laag bod: 1♣ na 1SA
  Z.send({ type: "bid", call: "1♣", reqId: "b-low" });
  const errLow = await Z.waitFor((m) => m.type === "error" && m.reqId === "b-low", "err low");
  assert(errLow.code === "ILLEGAL_CARD", `Verwachtte ILLEGAL_CARD, kreeg ${errLow.code}`);

  // Geldig contract: 2SA door Z, daarna 3x Pas -> N is eerste biedende in SA (leider), Z is dummy
  Z.send({ type: "bid", call: "2SA", reqId: "b-2sa" });
  await N.waitFor((m) => m.type === "event" && m.payload?.call === "2SA", "2SA");
  for (const [seat, client, id] of [
    ["W", W, "p2"],
    ["N", N, "p3"],
    ["O", O, "p4"],
  ]) {
    client.send({ type: "bid", call: "Pas", reqId: id });
    await N.waitFor((m) => m.type === "event" && m.payload?.seat === seat, `pas ${seat}`);
  }

  const leadEv = await N.waitFor(
    (m) =>
      m.type === "event" &&
      m.eventType === "bid_made" &&
      m.payload?.phase === "OPENING_LEAD",
    "bid_made OPENING_LEAD"
  );
  assert(leadEv.payload?.declarer === "N", `Verwachtte declarer=N, kreeg ${leadEv.payload?.declarer}`);
  assert(leadEv.payload?.nextTurn === "O", `Verwachtte nextTurn=O, kreeg ${leadEv.payload?.nextTurn}`);

  // Geldige uitkomst door O -> dummy Z moet open gaan en beurt gaat naar Z
  const leadCard = snapO.hand[0];
  const leadSuit = leadCard[0];
  O.send({ type: "play", card: leadCard, reqId: "lead-o" });
  await O.waitFor(
    (m) => m.type === "event" && m.eventType === "card_played" && m.payload?.seat === "O",
    "card_played O"
  );
  const dummyEv = await N.waitFor(
    (m) => m.type === "event" && m.eventType === "dummy_shown",
    "dummy_shown"
  );
  assert(dummyEv.payload?.dummySeat === "Z", `Dummy moet Z zijn, kreeg ${dummyEv.payload?.dummySeat}`);
  const dummyCards = dummyEv.payload?.cards ?? [];
  assert(Array.isArray(dummyCards) && dummyCards.length > 0, "Dummy moet kaarten hebben");

  // Kleur bekennen op dummy Z (gespeeld door leider N): probeer eerst een kaart in een andere kleur
  const dummyFollow = dummyCards.find((c) => c.startsWith(leadSuit));
  const dummyOffSuit = dummyCards.find((c) => !c.startsWith(leadSuit));
  if (dummyFollow && dummyOffSuit) {
    N.send({ type: "play", card: dummyOffSuit, reqId: "rev-z" });
    const errRev = await N.waitFor((m) => m.type === "error" && m.reqId === "rev-z", "revoke err");
    assert(errRev.code === "ILLEGAL_CARD", `Verwachtte ILLEGAL_CARD bij renoce, kreeg ${errRev.code}`);
  }
  console.log("B. Biedvalidatie, declarer, renoce-check & dummy_shown OK");

  // Dummy-besturing: W mag niet voor dummy Z spelen
  W.send({ type: "play", card: dummyFollow ?? dummyCards[0], reqId: "w-dummy" });
  const errWDummy = await W.waitFor(
    (m) => m.type === "error" && m.reqId === "w-dummy",
    "W mag niet voor dummy spelen"
  );
  assert(errWDummy.code === "NOT_YOUR_TURN", `Verwachtte NOT_YOUR_TURN, kreeg ${errWDummy.code}`);

  // Dummy-besturing: leider N mag wel een kaart uit dummy Z spelen
  const playCard = dummyFollow ?? dummyCards[0];
  N.send({ type: "play", card: playCard, reqId: "n-dummy" });
  const playedDummy = await N.waitFor(
    (m) =>
      m.type === "event" &&
      m.eventType === "card_played" &&
      m.payload?.seat === "Z" &&
      m.payload?.card === playCard,
    "leider N speelt kaart uit dummy Z"
  );
  assert(
    playedDummy.payload?.trickLen === 2,
    `Verwachtte trickLen=2, kreeg ${playedDummy.payload?.trickLen}`
  );
  console.log("C. Dummy-besturing door leider N (en blokkade voor W) OK");

  // Vervanging (4001 REPLACED): tweede socket met hetzelfde stoeltoken sluit oude O
  const O2 = await connectClient(tableId, tokens.O, "O-nieuw");
  await O2.waitFor((m) => m.type === "welcome", "welcome O2");
  const closedO = await O.waitForClose();
  assert(closedO.code === 4001, `Verwachtte close code 4001, kreeg ${closedO.code}`);
  console.log(
    `D. Vervanging OK: oude O gesloten met code ${closedO.code} (${closedO.reason || "REPLACED"})`
  );

  // Bad JSON mag state niet breken
  N.sendRaw("{not-json");
  const errJson = await N.waitFor((m) => m.type === "error" && m.code === "BAD_JSON", "BAD_JSON");
  assert(errJson.code === "BAD_JSON", "Verwachtte BAD_JSON");
  console.log("E. BAD_JSON foutafhandeling OK");

  for (const c of [N, Z, W, O2]) c.close();
}

async function main() {
  const t1 = await createTable();
  await testPassedOut(t1.tableId, t1.tokens);

  const t2 = await createTable();
  await testBiddingAndLeadRules(t2.tableId, t2.tokens);

  console.log("ALLE EDGE-SCENARIO'S GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});