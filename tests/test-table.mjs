// test-table.mjs
// Draaien met:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node test-table.mjs

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!ADMIN_KEY) {
  console.error("Zet eerst ADMIN_KEY in je environment, bijv. ADMIN_KEY=... node test-table.mjs");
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

    const api = {
      name: clientName,
      ws,
      messages,
      lastSeq,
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
      if (typeof lastSeq === "number" && lastSeq > 0) hello.lastSeq = lastSeq;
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
      if (typeof msg.seq === "number" && msg.seq > api.lastSeq) {
        api.lastSeq = msg.seq;
      }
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

async function run() {
  console.log(`1. Tafel aanmaken op ${BASE_URL}/tables ...`);
  const initRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_KEY },
  });
  assert(initRes.ok, `POST /tables faalde: ${initRes.status}`);
  const { tableId, tokens } = await initRes.json();
  console.log(`   Tafel aangemaakt: ${tableId}`);

  // 2. /ping checken op echte tableId
  const pingRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/ping`);
  const ping = await pingRes.json();
  assert(ping.table === tableId, `Verwachtte table=${tableId}, kreeg ${ping.table}`);
  console.log(`2. /ping OK (table=${ping.table}, phase=${ping.phase}, seq=${ping.seq})`);

  // 3. Vier spelers + 1 kijker verbinden
  const N = await connectClient(tableId, tokens.N, "Noord");
  const O = await connectClient(tableId, tokens.O, "Oost");
  const Z = await connectClient(tableId, tokens.Z, "Zuid");
  const W = await connectClient(tableId, tokens.W, "West");
  const spec = await connectClient(tableId, tokens.spec, "Kijker");

  for (const c of [N, O, Z, W, spec]) {
    const welcome = await c.waitFor((m) => m.type === "welcome", "welcome");
    assert(welcome.tableId === tableId, `Verkeerde tableId in welcome: ${welcome.tableId}`);
  }
  console.log("3. Alle 4 spelers + kijker verbonden en welcome ontvangen");

  // 4. Kijker mag geen mock-bord starten
  spec.send({ type: "start_mock_board", reqId: "spec-start" });
  const errSpec = await spec.waitFor(
    (m) => m.type === "error" && m.reqId === "spec-start",
    "FORBIDDEN voor spec"
  );
  assert(errSpec.code === "FORBIDDEN", `Verwachtte FORBIDDEN, kreeg ${errSpec.code}`);
  console.log("4. Access check OK: spec kreeg FORBIDDEN bij start_mock_board");

  // 5. Noord start bord
  N.send({ type: "start_mock_board", reqId: "n-start" });
  const snapN = await N.waitFor(
    (m) => m.type === "snapshot" && m.boardNo === 1,
    "snapshot bord 1"
  );
  assert(snapN.phase === "BIDDING" && snapN.turn === "N", "Bord 1 moet starten in BIDDING met N");
  console.log(`5. Bord #${snapN.boardNo} gestart (fase=${snapN.phase}, beurt=${snapN.turn})`);

  // Synchroniseer Z op bord 1 vóór disconnect (zodat zLastSeqBefore bij dit bord hoort)
  await Z.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "snapshot bord 1 voor Z");
  const zLastSeqBefore = Z.lastSeq;
  console.log(`   Z lastSeq vóór disconnect = ${zLastSeqBefore}`);

  // 6. Verbreek verbinding van Zuid bewust
  Z.close();
  const zDown = await N.waitFor(
    (m) =>
      m.type === "event" &&
      m.eventType === "seat_changed" &&
      m.payload?.seat === "Z" &&
      m.payload?.connected === false,
    "seat_changed Z connected:false"
  );
  console.log(`6. Disconnect OK: N ontving seat_changed voor Z (connected=false, seq=${zDown.seq})`);

  // 7. Noord biedt 1SA en Oost past terwijl Zuid offline is
  N.send({ type: "bid", call: "1SA", reqId: "b1" });
  await O.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.call === "1SA",
    "bid_made 1SA"
  );
  O.send({ type: "bid", call: "Pas", reqId: "b2" });
  await N.waitFor(
    (m) =>
      m.type === "event" &&
      m.eventType === "bid_made" &&
      m.payload?.seat === "O" &&
      m.payload?.call === "Pas",
    "bid_made O Pas"
  );
  console.log("7. N (1SA) en O (Pas) geboden terwijl Z offline was");

  // 8. Zuid reconnectt met lastSeq van vóór de disconnect
  const Z2 = await connectClient(tableId, tokens.Z, "Zuid", zLastSeqBefore);
  await Z2.waitFor((m) => m.type === "welcome", "welcome na reconnect");

  const replayedBid = Z2.messages.find(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.call === "1SA"
  );
  const z2Snap = await Z2.waitFor(
    (m) => m.type === "snapshot" && m.boardNo === 1 && m.auction.length === 2,
    "snapshot met 2 biedingen na reconnect"
  );

  console.log(
    `8. Reconnect OK: replay 1SA=${replayedBid ? `ja (seq=${replayedBid.seq})` : "nee (direct snapshot)"}, snapshot veiling=${z2Snap.auction.length}, beurt=${z2Snap.turn}`
  );

  // Opruimen
  for (const c of [N, O, W, spec, Z2]) c.close();
  console.log("ALLE CHECKS GESLAAGD");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});