// tests/test-chat.mjs
// E2E-test voor lichtgewicht tafelchat op casual tafels (en blokkade op toernooitafels).
// Draaien met een lopende wrangler dev server:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-chat.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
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
            const summary = messages.map((m) => `${m.type}:${m.eventType ?? m.code ?? ""}#${m.seq ?? "?"}`).join(", ");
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

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log("1. Casual tafel aanmaken...");
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Chat Testtafel",
      isOpen: true,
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

  const cN = await connectClient(tableId, tokens.N, "Noord");
  const cO = await connectClient(tableId, tokens.O, "Oost");
  const cZ = await connectClient(tableId, tokens.Z, "Zuid");
  const cW = await connectClient(tableId, tokens.W, "West");
  const cSpec = await connectClient(tableId, tokens.spec, "Toeschouwer");

  try {
    await Promise.all([
      cN.waitFor((m) => m.type === "snapshot", "init snapshot N"),
      cO.waitFor((m) => m.type === "snapshot", "init snapshot O"),
      cZ.waitFor((m) => m.type === "snapshot", "init snapshot Z"),
      cW.waitFor((m) => m.type === "snapshot", "init snapshot W"),
      cSpec.waitFor((m) => m.type === "snapshot", "init snapshot spec"),
    ]);

    console.log("2. Speler N stuurt chatbericht met control-chars en > 240 tekens...");
    const longRaw = `  ${"x".repeat(250)}\u0000\u0007\n  `;
    cN.send({ type: "chat_message", text: longRaw, reqId: "chat-1" });

    const expectedText = "x".repeat(240);
    const isChatEv = (m) => m.type === "event" && m.eventType === "chat_message" && m.payload?.seat === "N";
    const [evN, evO, evZ, evW, evSpec] = await Promise.all([
      cN.waitFor(isChatEv, "chat_message N"),
      cO.waitFor(isChatEv, "chat_message O"),
      cZ.waitFor(isChatEv, "chat_message Z"),
      cW.waitFor(isChatEv, "chat_message W"),
      cSpec.waitFor(isChatEv, "chat_message spec"),
    ]);

    for (const ev of [evN, evO, evZ, evW, evSpec]) {
      assert.equal(ev.payload.text, expectedText);
      assert.equal(ev.payload.text.length, 240);
      assert.equal(ev.payload.name, "Noord");
      assert.equal(typeof ev.payload.id, "string");
      assert.equal(typeof ev.payload.ts, "number");
      assert.deepEqual(Object.keys(ev.payload).sort(), ["id", "name", "seat", "text", "ts"]);
    }

    console.log("3. Rate-limit controleren voor snelle herhaling...");
    cN.send({ type: "chat_message", text: "Te snel", reqId: "chat-rate" });
    const rateErr = await cN.waitFor(
      (m) => m.type === "error" && m.reqId === "chat-rate",
      "RATE_LIMITED error"
    );
    assert.equal(rateErr.code, "RATE_LIMITED");

    await sleep(900);

    console.log("4. Leeg chatbericht na sanitatie weigeren...");
    cN.send({ type: "chat_message", text: "  \u0000\u001F\t  ", reqId: "chat-empty" });
    const emptyErr = await cN.waitFor(
      (m) => m.type === "error" && m.reqId === "chat-empty",
      "EMPTY_CHAT_MESSAGE error"
    );
    assert.equal(emptyErr.code, "EMPTY_CHAT_MESSAGE");

    console.log("5. Spectator mag niet chatten...");
    cSpec.send({ type: "chat_message", text: "Ik ben spec", reqId: "chat-spec" });
    const specErr = await cSpec.waitFor(
      (m) => m.type === "error" && m.reqId === "chat-spec",
      "SPECTATOR_CANNOT_CHAT error"
    );
    assert.equal(specErr.code, "SPECTATOR_CANNOT_CHAT");

    console.log("6. Reconnect snapshot bevat chatgeschiedenis...");
    cO.close();
    await sleep(100);
    const cO2 = await connectClient(tableId, tokens.O, "Oost");
    try {
      const snapO2 = await cO2.waitFor((m) => m.type === "snapshot", "reconnect snapshot O");
      assert.ok(Array.isArray(snapO2.chat), "snapshot.chat ontbreekt na reconnect");
      assert.equal(snapO2.chat.length, 1);
      assert.equal(snapO2.chat[0].seat, "N");
      assert.equal(snapO2.chat[0].text, expectedText);
    } finally {
      cO2.close();
    }

    console.log("7. Toernooitafel weigert chat (CHAT_DISABLED)...");
    const headers = { "Content-Type": "application/json" };
    if (ADMIN_KEY) headers["X-Admin-Key"] = ADMIN_KEY;
    const tTableId = `tbl-chat-tourn-${Date.now()}`;
    const initRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tTableId)}/init`, {
      method: "POST",
      headers,
      body: JSON.stringify({ managedByTournament: true }),
    });
    assert.equal(initRes.ok, true, `POST /tables/:id/init faalde: ${initRes.status}`);
    const { tokens: tTokens } = await initRes.json();
    const cTN = await connectClient(tTableId, tTokens.N, "ToernooiNoord");
    try {
      const tSnap = await cTN.waitFor((m) => m.type === "snapshot", "init snapshot tournament N");
      assert.equal("chat" in tSnap, false, "toernooitafel snapshot mag geen chat bevatten");
      cTN.send({ type: "chat_message", text: "Mag dit?", reqId: "chat-tourn" });
      const tErr = await cTN.waitFor(
        (m) => m.type === "error" && m.reqId === "chat-tourn",
        "CHAT_DISABLED error"
      );
      assert.equal(tErr.code, "CHAT_DISABLED");
    } finally {
      cTN.close();
    }

    console.log("ALLE CHAT E2E-TESTS GESLAAGD");
  } finally {
    cN.close();
    cO.close();
    cZ.close();
    cW.close();
    cSpec.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
