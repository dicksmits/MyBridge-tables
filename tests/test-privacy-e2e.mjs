// tests/test-privacy-e2e.mjs
// Draaien met:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=jouw-admin-key node tests/test-privacy-e2e.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!ADMIN_KEY) {
  console.error("Zet eerst ADMIN_KEY in je environment.");
  process.exit(1);
}

const WS_BASE = BASE_URL.replace(/^http/i, "ws");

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
      waitFor(predicate, label, timeoutMs = 5000) {
        const hit = messages.find(predicate);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const summary = messages
              .map((m) => `${m.type}:${m.eventType ?? m.code ?? ""}#${m.seq ?? "?"}`)
              .join(", ");
            rej(new Error(`[${clientName}] Timeout op ${label} (ontvangen: [${summary}])`));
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

function assertNoTokenLeak(label, payload, tokens) {
  const raw = JSON.stringify(payload);
  for (const [role, tok] of Object.entries(tokens)) {
    assert.ok(!raw.includes(tok), `[${label}] Token voor ${role} gelekt!`);
  }
}

async function testHybridPrivacyAndExecutorRevocation() {
  // Maak tafel aan met 2 mensen (N, Z) en 2 robots (O, W)
  const createRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ title: "E2E Privacy", isOpen: true }),
  });
  assert.equal(createRes.status, 200);
  const { tableId, tokens } = await createRes.json();

  // (c) /info en GET /tables/:id lekken geen tokens of handen
  for (const path of [`/tables/${encodeURIComponent(tableId)}/info`, `/tables/${encodeURIComponent(tableId)}`]) {
    const infoRes = await fetch(`${BASE_URL}${path}`);
    assert.equal(infoRes.status, 200, `${path} faalde`);
    const info = await infoRes.json();
    assertNoTokenLeak(path, info, tokens);
    assert.equal("hands" in info, false);
    assert.equal("executorHands" in info, false);
  }

  // Verbind N, Z en spec
  const N = await connectClient(tableId, tokens.N, "Noord");
  const Z = await connectClient(tableId, tokens.Z, "Zuid");
  const spec = await connectClient(tableId, tokens.spec, "Kijker");
  await Promise.all([N, Z, spec].map((c) => c.waitFor((m) => m.type === "welcome", "welcome")));

  // Zonder token of met spec-token mag niemand bots wijzigen op een casual tafel
  const previewOrigin = "http://localhost:4173";
  for (const [label, extraHeaders] of [
    ["zonder auth", {}],
    ["met spec-token", { "X-Seat-Token": tokens.spec }],
  ]) {
    const postDenied = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/O/robot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: previewOrigin, ...extraHeaders },
      body: JSON.stringify({ name: "Bot O" }),
    });
    assert.equal(postDenied.status, 401, `POST /robot ${label} moet 401 geven`);
    assert.equal(postDenied.headers.get("access-control-allow-origin"), previewOrigin);
    assert.equal((await postDenied.json()).error, "UNAUTHORIZED");

    const delDenied = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/O/robot`, {
      method: "DELETE",
      headers: { Origin: previewOrigin, ...extraHeaders },
    });
    assert.equal(delDenied.status, 401, `DELETE /robot ${label} moet 401 geven`);
    assert.equal(delDenied.headers.get("access-control-allow-origin"), previewOrigin);
    assert.equal((await delDenied.json()).error, "UNAUTHORIZED");
  }

  // Voeg bots toe op O en W (met geldig spelerstoken)
  const botO = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/O/robot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
    body: JSON.stringify({ name: "Bot O" }),
  });
  assert.equal(botO.status, 200);
  const botW = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/W/robot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Seat-Token": tokens.N },
    body: JSON.stringify({ name: "Bot W" }),
  });
  assert.equal(botW.status, 200);
  const botWData = await botW.json();
  const executors = botWData.robotMeta.executors;
  assert.ok(executors.O && executors.W, "Beide robots moeten een executor hebben");
  assert.notEqual(executors.O, executors.W, "Robots O en W moeten over N en Z verdeeld zijn");

  // Start bord 1
  N.send({ type: "start_mock_board", reqId: "start-1" });
  const [snapN, snapZ, snapSpec] = await Promise.all([
    N.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", "N snap b1"),
    Z.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", "Z snap b1"),
    spec.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", "spec snap b1"),
  ]);

  // (a) Speler ziet alleen eigen bot's executorHands, NOOIT andermans bot
  const nBot = executors.O === "N" ? "O" : "W";
  const zBot = executors.O === "Z" ? "O" : "W";
  assert.equal(snapN.hand.length, 13);
  assert.equal(snapN.executorHands?.[nBot]?.length, 13);
  assert.equal(snapN.executorHands?.[zBot], undefined, `N mag geen executorHands zien voor ${zBot}`);

  assert.equal(snapZ.hand.length, 13);
  assert.equal(snapZ.executorHands?.[zBot]?.length, 13);
  assert.equal(snapZ.executorHands?.[nBot], undefined, `Z mag geen executorHands zien voor ${nBot}`);

  // N mag niet namens Z's bot bieden
  N.send({ type: "bid", call: "Pas", actingSeat: zBot, reqId: "hijack-bot" });
  const errHijack = await N.waitFor((m) => m.type === "error" && m.reqId === "hijack-bot", "NOT_ROBOT_EXECUTOR");
  assert.equal(errHijack.code, "NOT_ROBOT_EXECUTOR");

  // (b) spec ziet GEEN verborgen handen tijdens BIDDING
  assert.deepEqual(snapSpec.hand, []);
  assert.equal(snapSpec.executorHands, undefined);
  assert.equal(snapSpec.dummy, undefined);
  assert.equal(snapSpec.declarerHand, undefined);
  const allHiddenCards = [
    ...snapN.hand,
    ...snapZ.hand,
    ...snapN.executorHands[nBot],
    ...snapZ.executorHands[zBot],
  ];
  assert.equal(new Set(allHiddenCards).size, 52);
  for (const card of allHiddenCards) {
    assert.ok(!JSON.stringify(snapSpec).includes(card), `spec snapshot lekte verborgen kaart ${card}`);
  }
  console.log("E2E A/B1. Hybride executorHands-isolatie en spec-afscherming tijdens BIDDING OK");

  // (b2) Bied 1SA door N (met geheime alertText) -> Pas (O) -> Pas (Z) -> Pas (W) -> OPENING_LEAD
  N.send({ type: "bid", call: "1SA", alert: true, alertText: "Geheime conventie", reqId: "bid-n" });
  await spec.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.call === "1SA", "spec bid 1SA");
  assert.ok(
    !JSON.stringify(spec.messages).includes("Geheime conventie"),
    "spec mag geen private alertText ontvangen"
  );
  assert.ok(
    !JSON.stringify(Z.messages).includes("Geheime conventie"),
    "partner Z mag geen private alertText ontvangen"
  );

  // O past via zijn executor
  const execOClient = executors.O === "N" ? N : Z;
  const execWClient = executors.W === "N" ? N : Z;
  execOClient.send({ type: "bid", call: "Pas", actingSeat: "O", reqId: "bid-o" });
  await Z.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "O", "bid O");
  Z.send({ type: "bid", call: "Pas", reqId: "bid-z" });
  await N.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.seat === "Z", "bid Z");
  execWClient.send({ type: "bid", call: "Pas", actingSeat: "W", reqId: "bid-w" });
  await spec.waitFor(
    (m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.phase === "OPENING_LEAD",
    "OPENING_LEAD"
  );

  // Uitkomst door O (via executor) -> dummy Z gaat open
  const oHand = (executors.O === "N" ? snapN : snapZ).executorHands.O;
  execOClient.send({ type: "play", card: oHand[0], actingSeat: "O", reqId: "lead-o" });
  const dummyEv = await spec.waitFor((m) => m.type === "event" && m.eventType === "dummy_shown", "dummy_shown");
  assert.equal(dummyEv.payload?.dummySeat, "Z");
  assert.equal(dummyEv.payload?.cards?.length, 13);
  assert.equal("hands" in dummyEv.payload, false);
  assert.equal("executorHands" in dummyEv.payload, false);

  // Reconnect spec -> snapshot toont nu WEL dummy (Z), maar nog steeds GEEN hand/executorHands/declarerHand
  const spec2 = await connectClient(tableId, tokens.spec, "Kijker-2");
  const snapSpecPlay = await spec2.waitFor(
    (m) => m.type === "snapshot" && m.phase === "PLAYING",
    "spec2 PLAYING snapshot"
  );
  assert.deepEqual(snapSpecPlay.hand, []);
  assert.equal(snapSpecPlay.executorHands, undefined);
  assert.equal(snapSpecPlay.declarerHand, undefined);
  assert.equal(snapSpecPlay.dummy?.length, 13);
  console.log("E2E B2. spec ziet dummy pas na uitkomst en nooit verborgen handen of alertText OK");

  // (a2) Executor-disconnect + epoch bump: als Z weggaat neemt N direct zBot over; daarna wordt zBot menselijk en verliest N direct toegang!
  const epochBeforeDisconnect = snapN.robotMeta.epoch;
  Z.close();
  const snapNAfterZClose = await N.waitFor(
    (m) => m.type === "snapshot" && (m.robotMeta?.epoch ?? 0) > epochBeforeDisconnect,
    "N snapshot na Z disconnect"
  );
  assert.equal(snapNAfterZClose.robotMeta.executors[zBot], "N");
  assert.equal(snapNAfterZClose.executorHands?.[zBot]?.length, 13);
  const epochAfterTakeover = snapNAfterZClose.robotMeta.epoch;

  // Verwijder beide bots via DELETE /seats/:seat/robot -> N's toegang moet direct ingetrokken worden!
  for (const botSeat of ["O", "W"]) {
    const delRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/${botSeat}/robot`, {
      method: "DELETE",
      headers: { "X-Seat-Token": tokens.N },
    });
    assert.equal(delRes.status, 200);
  }
  const snapNAfterRevoke = await N.waitFor(
    (m) =>
      m.type === "snapshot" &&
      (m.robotMeta?.epoch ?? 0) >= epochAfterTakeover + 2 &&
      Object.keys(m.robotMeta?.executors ?? {}).length === 0,
    "N snapshot met ingetrokken executorHands"
  );
  assert.deepEqual(snapNAfterRevoke.executorHands, {}, "Oude executorHands moeten direct leeg ({}) zijn na intrekking");
  console.log("E2E A2. Executor-disconnect failover en directe intrekking bij bot-verwijdering OK");

  // (c) Controleer alle ontvangen WS-berichten op nul tokenlekken en nul verboden sleutels in events
  for (const client of [N, Z, spec, spec2]) {
    assertNoTokenLeak(client.name, client.messages, tokens);
    for (const msg of client.messages) {
      if (msg.type === "event") {
        assert.equal("hands" in (msg.payload ?? {}), false);
        assert.equal("executorHands" in (msg.payload ?? {}), false);
        assert.equal("token" in (msg.payload ?? {}), false);
        assert.equal("tokens" in (msg.payload ?? {}), false);
      }
    }
  }
  console.log("E2E C. Alle WS-broadcasts en /info vrij van tokens en onbedoelde hand-velden OK");

  for (const c of [N, Z, spec, spec2]) c.close();
}

async function testAdminAndTdRoutesAuth() {
  // Maak casual tafel voor auth-checks
  const createRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ title: "Auth Check" }),
  });
  assert.equal(createRes.status, 200);
  const { tableId } = await createRes.json();

  // Zonder auth moeten alle admin/TD endpoints 401 geven
  const unauthChecks = [
    ["POST", "/tables/open/cleanup?dryRun=1"],
    ["POST", `/tables/${encodeURIComponent(tableId)}/pause`],
    ["POST", `/tables/${encodeURIComponent(tableId)}/resume`],
    ["POST", `/tables/${encodeURIComponent(tableId)}/reset`],
    ["POST", `/tables/${encodeURIComponent(tableId)}/replace-seat`],
    ["POST", `/tables/${encodeURIComponent(tableId)}/notify`],
    ["POST", `/tables/${encodeURIComponent(tableId)}/init`],
  ];
  for (const [method, path] of unauthChecks) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        // Probeer ook header-spoofing!
        "X-Auth-Role": "superadmin",
        "X-TD-Id": "spoofed-td",
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401, `${method} ${path} moet 401 geven zonder auth (kreeg ${res.status})`);
  }

  // Met geldige ADMIN_KEY werkt cleanup dry-run en pause/resume wel
  const cleanupOk = await fetch(`${BASE_URL}/tables/open/cleanup?dryRun=1`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({}),
  });
  assert.equal(cleanupOk.status, 200);

  // Toernooitafel: /join -> 403 en /seats/O/robot zonder auth -> 401
  const tourTableId = `tour-auth-${Date.now()}`;
  const tourInit = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ tableId: tourTableId, managedByTournament: true }),
  });
  assert.equal(tourInit.status, 200);

  const tourJoin = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Indringer" }),
  });
  assert.equal(tourJoin.status, 403, "Toernooitafel mag geen publieke /join accepteren");

  const tourRobotUnauth = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tourTableId)}/seats/O/robot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:4173" },
    body: JSON.stringify({ name: "Bot O" }),
  });
  assert.equal(tourRobotUnauth.status, 401, "Toernooitafel robot-endpoint vereist admin/TD auth");
  assert.equal(tourRobotUnauth.headers.get("access-control-allow-origin"), "http://localhost:4173");
  assert.equal((await tourRobotUnauth.json()).error, "UNAUTHORIZED");

  // Geverifieerde TD-sessie: wel toegang op eigen toernooi + tafel-pause, maar 403 op andermans toernooi /status
  const suffix = Date.now().toString(36);
  const tdA = `td-a-${suffix}`;
  const tdB = `td-b-${suffix}`;
  try {
    for (const tdId of [tdA, tdB]) {
      const r = await fetch(`${BASE_URL}/superadmin/tds`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
        body: JSON.stringify({ tdId, name: tdId, email: `${tdId}@example.invalid`, password: "TestPassword!2026" }),
      });
      assert.equal(r.status, 201);
    }
    const login = async (tdId) => {
      const r = await fetch(`${BASE_URL}/td/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tdId, password: "TestPassword!2026" }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).tdToken;
    };
    const tokenA = await login(tdA);
    const tokenB = await login(tdB);

    // TD-A maakt toernooi en kan tafel pauzeren
    const tRes = await fetch(`${BASE_URL}/tournaments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ title: "TD-A Toernooi", totalRounds: 1 }),
    });
    assert.equal(tRes.status, 200);
    const tJson = await tRes.json();
    const tournamentId = tJson.tournament.tournamentId;

    const pauseByTd = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ reason: "TD controle" }),
    });
    assert.equal(pauseByTd.status, 200, "Geverifieerde TD-sessie moet /pause kunnen aanroepen");

    // TD-B mag NIET /status van TD-A's toernooi lezen (voorkomt spelerstoken-lek)
    const statusByOtherTd = await fetch(`${BASE_URL}/tournaments/${encodeURIComponent(tournamentId)}/status`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(statusByOtherTd.status, 403, "Andere TD moet 403 krijgen op /status van andermans toernooi");
  } finally {
    for (const tdId of [tdA, tdB]) {
      await fetch(`${BASE_URL}/superadmin/tds/${encodeURIComponent(tdId)}`, {
        method: "DELETE",
        headers: { "X-Admin-Key": ADMIN_KEY },
      }).catch(() => {});
    }
  }
  console.log("E2E D. Admin/TD-autorisatie, header-spoofing blokkade en TD-isolatie OK");
}

async function testSpecJoinDoesNotClaimPlayerSeat() {
  const playerNName = "Alice";
  const origin = "http://localhost:4173";

  // Casual tafel met alleen speler N bezet (O, Z, W vrij)
  const createRes = await fetch(`${BASE_URL}/tables/casual`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({
      title: "Spec Join Audit",
      isOpen: true,
      seats: { N: { name: playerNName, isRobot: false } },
    }),
  });
  assert.equal(createRes.status, 200);
  const { tableId, tokens } = await createRes.json();

  // POST /join met seat: "spec" en exact dezelfde naam als speler N
  const joinRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ seat: "spec", name: playerNName }),
  });
  assert.equal(joinRes.status, 200);
  const joinData = await joinRes.json();
  assert.equal(joinData.seat, "spec", `Verwachtte seat='spec', kreeg '${joinData.seat}'`);
  assert.equal(joinData.token, tokens.spec, "Moet het spec-token teruggeven, geen spelerstoken");
  assert.notEqual(joinData.token, tokens.O);
  assert.notEqual(joinData.token, tokens.N);

  // O, Z en W moeten nog vrij zijn in GET /tables/:tableId/info
  const infoRes = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/info`, {
    headers: { Origin: origin },
  });
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.seats.N.occupied, true);
  assert.equal(info.seats.O.occupied, false, "Stoel O mag niet geclaimd zijn door spec-join");
  assert.equal(info.seats.Z.occupied, false);
  assert.equal(info.seats.W.occupied, false);

  // De geretourneerde spec-token moet geweigerd worden (401) op /visibility en /seats/O/robot
  const visDenied = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/visibility`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Seat-Token": joinData.token },
    body: JSON.stringify({ isOpen: false }),
  });
  assert.equal(visDenied.status, 401);
  assert.equal(visDenied.headers.get("access-control-allow-origin"), origin);

  const robotDenied = await fetch(`${BASE_URL}/tables/${encodeURIComponent(tableId)}/seats/O/robot`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Seat-Token": joinData.token },
    body: JSON.stringify({ name: "Bot O" }),
  });
  assert.equal(robotDenied.status, 401);
  assert.equal(robotDenied.headers.get("access-control-allow-origin"), origin);

  // WebSocket welcome moet role: "spec" bevestigen
  const specWs = await connectClient(tableId, joinData.token, playerNName);
  const welcome = await specWs.waitFor((m) => m.type === "welcome", "spec welcome");
  assert.equal(welcome.role, "spec", `Verwachtte welcome.role='spec', kreeg '${welcome.role}'`);
  specWs.close();

  console.log("E2E E. POST /join met seat='spec' en bestaande naam claimt geen spelerstoel OK");
}

async function testBidAlertsAndExplanationPrivacy() {
  const createRes = await fetch(`${BASE_URL}/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
    body: JSON.stringify({ title: "E2E Alerts", isOpen: true }),
  });
  assert.equal(createRes.status, 200);
  const { tableId, tokens } = await createRes.json();

  const N = await connectClient(tableId, tokens.N, "Noord");
  const O = await connectClient(tableId, tokens.O, "Oost");
  const Z = await connectClient(tableId, tokens.Z, "Zuid");
  const W = await connectClient(tableId, tokens.W, "West");
  const spec = await connectClient(tableId, tokens.spec, "Kijker");
  await Promise.all([N, O, Z, W, spec].map((c) => c.waitFor((m) => m.type === "welcome", "welcome")));

  N.send({ type: "start_mock_board", reqId: "alert-start" });
  await Promise.all(
    [N, O, Z, W, spec].map((c) =>
      c.waitFor((m) => m.type === "snapshot" && m.boardNo === 1 && m.phase === "BIDDING", `${c.name} snap b1`)
    )
  );

  // N biedt 1SA met alert: true, alertText: "12-14 gebalanceerd"
  const alertText = "12-14 gebalanceerd";
  N.send({ type: "bid", call: "1SA", alert: true, alertText, reqId: "alert-bid-n" });

  // O en W (tegenstanders) en N (bieder) moeten event met alertText ontvangen
  const [evO, evW, evN] = await Promise.all([
    O.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.alertText === alertText, "O alertText"),
    W.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.alertText === alertText, "W alertText"),
    N.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.alertText === alertText, "N alertText"),
  ]);
  assert.equal(evO.payload?.alert, true);
  assert.equal(evW.payload?.alert, true);
  assert.equal(evN.payload?.alert, true);

  // Z (partner) en spec ontvangen bid_made ZONDER alertText
  const [evZ, evSpec] = await Promise.all([
    Z.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.call === "1SA", "Z bid_made"),
    spec.waitFor((m) => m.type === "event" && m.eventType === "bid_made" && m.payload?.call === "1SA", "spec bid_made"),
  ]);
  assert.equal(evZ.payload?.alert, true);
  assert.equal("alertText" in (evZ.payload ?? {}), false);
  assert.equal(evSpec.payload?.alert, true);
  assert.equal("alertText" in (evSpec.payload ?? {}), false);
  // Geef eventuele extra berichten even tijd en controleer alle ontvangen berichten van Z en spec
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!JSON.stringify(Z.messages).includes(alertText), "Partner Z mag nooit alertText ontvangen");
  assert.ok(!JSON.stringify(spec.messages).includes(alertText), "spec mag nooit alertText ontvangen");

  // Lichtgewicht request_explanation / explain_bid
  O.send({ type: "request_explanation", bidIndex: 0, question: "5-kaart hoog mogelijk?", reqId: "req-ex-1" });
  await N.waitFor((m) => m.type === "event" && m.eventType === "explanation_requested" && m.payload?.bidIndex === 0, "N explanation_requested");
  const explanationText = "Kan 5-kaart hoog bevatten";
  N.send({ type: "explain_bid", bidIndex: 0, explanation: explanationText, reqId: "ex-1" });
  await Promise.all([
    O.waitFor((m) => m.type === "event" && m.eventType === "bid_explanation" && m.payload?.explanation === explanationText, "O bid_explanation"),
    W.waitFor((m) => m.type === "event" && m.eventType === "bid_explanation" && m.payload?.explanation === explanationText, "W bid_explanation"),
    N.waitFor((m) => m.type === "event" && m.eventType === "bid_explanation" && m.payload?.explanation === explanationText, "N bid_explanation"),
    Z.waitFor((m) => m.type === "event" && m.eventType === "bid_explanation" && m.payload?.bidIndex === 0, "Z bid_explanation"),
    spec.waitFor((m) => m.type === "event" && m.eventType === "bid_explanation" && m.payload?.bidIndex === 0, "spec bid_explanation"),
  ]);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!JSON.stringify(Z.messages).includes(explanationText), "Partner Z mag geen bid explanation ontvangen");
  assert.ok(!JSON.stringify(spec.messages).includes(explanationText), "spec mag geen bid explanation ontvangen");

  // Reconnect van N, O, Z en spec -> controleer snapshot.auction[0] per ontvanger
  N.close();
  const N2 = await connectClient(tableId, tokens.N, "Noord");
  const O2 = await connectClient(tableId, tokens.O, "Oost");
  const Z2 = await connectClient(tableId, tokens.Z, "Zuid");
  const spec2 = await connectClient(tableId, tokens.spec, "Kijker");

  const [snapN2, snapO2, snapZ2, snapSpec2] = await Promise.all([
    N2.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "N2 reconnect snapshot"),
    O2.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "O2 reconnect snapshot"),
    Z2.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "Z2 reconnect snapshot"),
    spec2.waitFor((m) => m.type === "snapshot" && m.boardNo === 1, "spec2 reconnect snapshot"),
  ]);

  assert.equal(snapN2.auction[0]?.alert, true);
  assert.equal(snapN2.auction[0]?.alertText, alertText, "Na reconnect van N moet alertText nog zichtbaar zijn voor N");
  assert.equal(snapN2.auction[0]?.explanation, explanationText);
  assert.equal(snapO2.auction[0]?.alertText, alertText, "Na reconnect van O moet alertText zichtbaar zijn voor O");
  assert.equal(snapO2.auction[0]?.explanation, explanationText);
  assert.equal(snapZ2.auction[0]?.alert, true);
  assert.equal("alertText" in snapZ2.auction[0], false, "Partner Z mag na reconnect geen alertText zien");
  assert.equal("explanation" in snapZ2.auction[0], false);
  assert.equal(snapSpec2.auction[0]?.alert, true);
  assert.equal("alertText" in snapSpec2.auction[0], false, "spec mag na reconnect geen alertText zien");
  assert.equal("explanation" in snapSpec2.auction[0], false);

  for (const c of [N, O, Z, W, spec, N2, O2, Z2, spec2]) c.close();
  console.log("E2E F. Alerts & uitleg per-ontvanger privacy + reconnect OK");
}

async function main() {
  await testHybridPrivacyAndExecutorRevocation();
  await testAdminAndTdRoutesAuth();
  await testSpecJoinDoesNotClaimPlayerSeat();
  await testBidAlertsAndExplanationPrivacy();
  console.log("ALLE PRIVACY & ANTI-CHEAT E2E-TESTS GESLAAGD");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
