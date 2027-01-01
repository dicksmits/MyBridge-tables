#!/usr/bin/env node
// scripts/smoke-tournament.mjs
// Herbruikbare E2E-rooktest voor de volledige online toernooiflow:
//   aanmaken (tdk_...) -> inschrijven (ptk_...) -> schema/indeling (<id>-T<n>)
//   -> spellen (PUT /boards) -> starten -> scores (POST /board-results)
//   -> afronden (POST /finalize) -> resultaten & PBN ophalen -> opruimen.
//
// Gebruik:
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=... node scripts/smoke-tournament.mjs
//   Optioneel:
//     BOARDS_PER_ROUND=2   (2 of 3 spellen per ronde, standaard 2)
//     TEST_PREFIX=[SMOKE]  (prefix voor herkenbare testtoernooien)
//     KEEP_OPEN=1          (sla cleanup/afsluiten over bij foutonderzoek)

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;
const BOARDS_PER_ROUND = Number.parseInt(process.env.BOARDS_PER_ROUND || "2", 10);
const TEST_PREFIX = process.env.TEST_PREFIX || "[SMOKE]";
const KEEP_OPEN = process.env.KEEP_OPEN === "1" || process.argv.includes("--keep");

if (!ADMIN_KEY) {
  console.error("Fout: zet ADMIN_KEY (bijv. BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=... node scripts/smoke-tournament.mjs)");
  process.exit(1);
}

if (!Number.isInteger(BOARDS_PER_ROUND) || BOARDS_PER_ROUND < 2 || BOARDS_PER_ROUND > 3) {
  console.error("Fout: BOARDS_PER_ROUND moet 2 of 3 zijn.");
  process.exit(1);
}

const TOTAL_ROUNDS = 2;
const TOTAL_BOARDS = TOTAL_ROUNDS * BOARDS_PER_ROUND;
const JOIN_CODE = `SMK${Date.now().toString(36).slice(-4).toUpperCase()}`;

const SAMPLE_DEALS = [
  {
    dealer: "N",
    vulnerable: "None",
    deal: "N:AKQ2.AKQ2.32.432 J98.J98.AKQ.AKQ5 T765.T765.J98.98 43.43.T7654.JT76",
  },
  {
    dealer: "E",
    vulnerable: "NS",
    deal: "E:KQJ.AQJ2.KQ2.432 A98.K98.AJ9.AKQ5 T765.T765.T84.98 432.43.7653.JT76",
  },
  {
    dealer: "S",
    vulnerable: "EW",
    deal: "S:AKJ2.KQ2.Q32.432 Q98.AJ9.AK9.AKQ5 T765.T765.J84.98 43.843.T765.JT76",
  },
  {
    dealer: "W",
    vulnerable: "All",
    deal: "W:AKQ.AKQ2.32.5432 J98.J98.AKQ.AKQ6 T765.T765.J98.98 432.43.T7654.JT7",
  },
  {
    dealer: "N",
    vulnerable: "NS",
    deal: "N:AQJ2.KQ2.AK2.432 K98.AJ9.Q93.AKQ5 T765.T765.J84.98 43.843.T765.JT76",
  },
  {
    dealer: "E",
    vulnerable: "EW",
    deal: "E:AKQ2.J98.Q32.432 J98.AKQ.AK9.AKQ5 T765.T765.J84.98 43.432.T765.JT76",
  },
];

function buildSamplePbn(title, count) {
  const blocks = [];
  for (let i = 0; i < count; i++) {
    const boardNo = i + 1;
    const d = SAMPLE_DEALS[i % SAMPLE_DEALS.length];
    blocks.push(
      [
        `[Event "${title}"]`,
        `[Site "MyBridge Smoke Test"]`,
        `[Date "${new Date().toISOString().slice(0, 10).replace(/-/g, ".")}"]`,
        `[Board "${boardNo}"]`,
        `[Dealer "${d.dealer}"]`,
        `[Vulnerable "${d.vulnerable}"]`,
        `[Deal "${d.deal}"]`,
      ].join("\n")
    );
  }
  return blocks.join("\n\n") + "\n";
}

function mapVulnerableForResult(pbnVul) {
  if (pbnVul === "NS") return "NS";
  if (pbnVul === "EW") return "EW";
  if (pbnVul === "All") return "both";
  return "none";
}

const mismatches = [];
const stepLogs = [];
let currentTournamentId = null;
let currentTdToken = null;
let isFinished = false;

function recordMismatch(step, message) {
  const entry = `${step}: ${message}`;
  mismatches.push(entry);
  console.warn(`  [MISMATCH] ${entry}`);
}

function expect(step, condition, message) {
  if (!condition) {
    recordMismatch(step, message);
  }
  return Boolean(condition);
}

async function api(step, method, path, { headers = {}, body } = {}) {
  const url = `${BASE_URL}${path}`;
  const reqHeaders = { ...headers };
  let reqBody;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    reqBody = JSON.stringify(body);
  }

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: reqBody,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  const idLabel = currentTournamentId || json?.tournament?.id || "-";
  const summary = `HTTP ${res.status} | tournamentId=${idLabel}`;
  console.log(`[${step}] ${method} ${path} -> ${summary}`);
  stepLogs.push({ step, method, path, status: res.status, tournamentId: idLabel });

  return { status: res.status, ok: res.ok, json, text };
}

function assertNoSecrets(step, payload, secrets) {
  const serialized = JSON.stringify(payload ?? "");
  const forbiddenKeys = [
    "tdToken",
    "tdTokenHash",
    "tdRecoveryCode",
    "tdRecoveryCodeHash",
    "joinCode",
    "joinCodeHash",
    "participantToken",
    "participantTokenHash",
    "recoveryCode",
    "recoveryCodeHash",
  ];
  for (const key of forbiddenKeys) {
    expect(step, !serialized.includes(`"${key}"`), `Verboden sleutel '${key}' gelekt in publieke response`);
  }
  for (const secret of secrets) {
    if (secret) {
      expect(step, !serialized.includes(secret), `Geheim gelekt in publieke response`);
    }
  }
}

async function cleanup() {
  if (!currentTournamentId || !currentTdToken) return;
  if (KEEP_OPEN) {
    console.log(`[cleanup] Overgeslagen (KEEP_OPEN=1) voor tournamentId=${currentTournamentId}`);
    return;
  }
  if (isFinished) {
    console.log(
      `[cleanup] Toernooi ${currentTournamentId} heeft status FINISHED (TTL/expiresAt gepland; API heeft geen hard DELETE).`
    );
    return;
  }
  try {
    const res = await api("cleanup", "PATCH", `/tournaments/${currentTournamentId}`, {
      headers: { "X-TD-Token": currentTdToken },
      body: { status: "FINISHED" },
    });
    if (res.status === 200) {
      isFinished = true;
      console.log(
        `[cleanup] Toernooi ${currentTournamentId} afgesloten (status=FINISHED, TTL/expiresAt gepland).`
      );
    } else {
      console.warn(`[cleanup] Kon toernooi ${currentTournamentId} niet afsluiten (HTTP ${res.status}).`);
    }
  } catch (err) {
    console.warn(`[cleanup] Fout bij afsluiten van ${currentTournamentId}:`, err.message);
  }
}

async function run() {
  const title = `${TEST_PREFIX} E2E Rooktest ${new Date().toISOString()}`;
  console.log(`Start E2E rooktest tegen ${BASE_URL}`);
  console.log(`Config: 4 paren, ${TOTAL_ROUNDS} ronden, ${BOARDS_PER_ROUND} spellen/ronde (${TOTAL_BOARDS} totaal)\n`);

  // 1. Toernooi aanmaken (tdk_...)
  const createRes = await api("create", "POST", "/tournaments", {
    headers: { "X-Admin-Key": ADMIN_KEY },
    body: {
      title,
      dateIso: new Date().toISOString(),
      scoringFormat: "MP",
      rounds: TOTAL_ROUNDS,
      boardsPerRound: BOARDS_PER_ROUND,
      maxPairs: 4,
      tdDisplayName: `${TEST_PREFIX} TD`,
      admissionMode: "OPEN",
      joinCode: JOIN_CODE,
    },
  });
  expect("create", createRes.status === 200, `Verwachtte HTTP 200, kreeg ${createRes.status}: ${createRes.text}`);
  if (!createRes.json?.tournament?.id || !createRes.json?.tdToken) {
    throw new Error(`Aanmaken mislukt (status=${createRes.status}): ${createRes.text}`);
  }

  currentTournamentId = createRes.json.tournament.id;
  currentTdToken = createRes.json.tdToken;
  const tdRecoveryCode = createRes.json.tdRecoveryCode;

  expect("create", currentTdToken.startsWith("tdk_"), `tdToken begint niet met 'tdk_'`);
  expect("create", typeof tdRecoveryCode === "string" && tdRecoveryCode.length > 0, "tdRecoveryCode ontbreekt");
  expect("create", createRes.json.tournament.status === "OPEN", `Verwachtte status OPEN, kreeg ${createRes.json.tournament.status}`);

  // 2. 4 paren inschrijven (ptk_...)
  const pairDefs = [
    { p1: `${TEST_PREFIX} Jan`, p2: "Piet" },
    { p1: `${TEST_PREFIX} Maria`, p2: "Eva" },
    { p1: `${TEST_PREFIX} Kees`, p2: "Anouk" },
    { p1: `${TEST_PREFIX} Lisa`, p2: "Bram" },
  ];
  const pairs = [];
  for (let i = 0; i < pairDefs.length; i++) {
    const def = pairDefs[i];
    const regRes = await api(`register-${i + 1}`, "POST", `/tournaments/${currentTournamentId}/register`, {
      body: {
        player1Name: def.p1,
        player2Name: def.p2,
        joinCode: JOIN_CODE,
      },
    });
    expect(`register-${i + 1}`, regRes.status === 200, `Verwachtte HTTP 200, kreeg ${regRes.status}: ${regRes.text}`);
    const reg = regRes.json?.registration;
    const ptk = regRes.json?.participantToken;
    expect(`register-${i + 1}`, typeof ptk === "string" && ptk.startsWith("ptk_"), "participantToken begint niet met 'ptk_'");
    expect(`register-${i + 1}`, reg?.status === "APPROVED", `Verwachtte APPROVED, kreeg ${reg?.status}`);
    if (reg?.pairId && ptk) {
      pairs.push({
        pairNumber: i + 1,
        pairId: reg.pairId,
        player1Name: reg.player1Name,
        player2Name: reg.player2Name,
        token: ptk,
        recoveryCode: regRes.json.recoveryCode,
      });
    }
  }
  if (pairs.length !== 4) {
    throw new Error(`Slechts ${pairs.length}/4 paren ingeschreven.`);
  }

  // Publieke detail check (geen geheimen)
  const pubRes = await api("public-detail", "GET", `/tournaments/${currentTournamentId}`);
  expect("public-detail", pubRes.status === 200, `Verwachtte HTTP 200, kreeg ${pubRes.status}`);
  expect(
    "public-detail",
    pubRes.json?.tournament?.registeredCount === 4,
    `Verwachtte registeredCount=4, kreeg ${pubRes.json?.tournament?.registeredCount}`
  );
  assertNoSecrets("public-detail", pubRes.json, [
    currentTdToken,
    tdRecoveryCode,
    JOIN_CODE,
    ...pairs.flatMap((p) => [p.token, p.recoveryCode]),
  ]);

  // 3. Schema / indeling (<tournamentId>-T1, <tournamentId>-T2)
  const table1Id = `${currentTournamentId}-T1`;
  const table2Id = `${currentTournamentId}-T2`;
  const assignments = [
    { round: 1, tableId: table1Id, nsPairId: pairs[0].pairId, ewPairId: pairs[1].pairId, boardGroup: 1 },
    { round: 1, tableId: table2Id, nsPairId: pairs[2].pairId, ewPairId: pairs[3].pairId, boardGroup: 2 },
    { round: 2, tableId: table1Id, nsPairId: pairs[0].pairId, ewPairId: pairs[2].pairId, boardGroup: 2 },
    { round: 2, tableId: table2Id, nsPairId: pairs[3].pairId, ewPairId: pairs[1].pairId, boardGroup: 1 },
  ];

  const mvRes = await api("movement", "PUT", `/tournaments/${currentTournamentId}/movement`, {
    headers: { "X-TD-Token": currentTdToken },
    body: {
      type: "HOWELL",
      name: `${TEST_PREFIX} 4-paren Howell (2 ronden)`,
      totalPairs: 4,
      isOdd: false,
      rounds: TOTAL_ROUNDS,
      boardsPerRound: BOARDS_PER_ROUND,
      assignments,
    },
  });
  expect("movement", mvRes.status === 200, `Verwachtte HTTP 200, kreeg ${mvRes.status}: ${mvRes.text}`);
  expect(
    "movement",
    mvRes.json?.movement?.assignments?.length === assignments.length,
    `Verwachtte ${assignments.length} assignments, kreeg ${mvRes.json?.movement?.assignments?.length}`
  );

  // 4. Spellen uploaden (PUT /boards met PBN)
  const pbnText = buildSamplePbn(title, TOTAL_BOARDS);
  const boardsRes = await api("boards", "PUT", `/tournaments/${currentTournamentId}/boards`, {
    headers: { "X-TD-Token": currentTdToken },
    body: {
      source: "PBN_IMPORT",
      count: TOTAL_BOARDS,
      pbnText,
    },
  });
  expect("boards", boardsRes.status === 200, `Verwachtte HTTP 200, kreeg ${boardsRes.status}: ${boardsRes.text}`);
  expect(
    "boards",
    boardsRes.json?.boards?.count === TOTAL_BOARDS,
    `Verwachtte count=${TOTAL_BOARDS}, kreeg ${boardsRes.json?.boards?.count}`
  );
  expect(
    "boards",
    boardsRes.json?.boards?.pbnText === pbnText,
    "Opgeslagen pbnText komt niet overeen met verzonden PBN"
  );

  // 5. Paren indelen (PUT /seating)
  const seatingRes = await api("seating", "PUT", `/tournaments/${currentTournamentId}/seating`, {
    headers: { "X-TD-Token": currentTdToken },
    body: {
      pairSeating: pairs.map((p) => ({ pairNumber: p.pairNumber, pairId: p.pairId })),
    },
  });
  expect("seating", seatingRes.status === 200, `Verwachtte HTTP 200, kreeg ${seatingRes.status}: ${seatingRes.text}`);
  expect(
    "seating",
    seatingRes.json?.pairSeating?.length === 4,
    `Verwachtte 4 pairSeating entries, kreeg ${seatingRes.json?.pairSeating?.length}`
  );

  // 6. Start toernooi
  const startRes = await api("start", "POST", `/tournaments/${currentTournamentId}/start`, {
    headers: { "X-TD-Token": currentTdToken },
  });
  expect("start", startRes.status === 200, `Verwachtte HTTP 200, kreeg ${startRes.status}: ${startRes.text}`);
  expect("start", startRes.json?.tournament?.status === "RUNNING", `Verwachtte RUNNING, kreeg ${startRes.json?.tournament?.status}`);
  expect("start", startRes.json?.runtime?.currentRound === 1, `Verwachtte currentRound=1, kreeg ${startRes.json?.runtime?.currentRound}`);
  expect(
    "start",
    Boolean(startRes.json?.runtime?.tables?.[table1Id] && startRes.json?.runtime?.tables?.[table2Id]),
    `Tafels ${table1Id} / ${table2Id} ontbreken in runtime.tables`
  );

  // 7. Spelerstoel check ronde 1 (paar 1 op T1 NS)
  const seat1Res = await api(
    "player-seat-r1",
    "GET",
    `/tournaments/${currentTournamentId}/player-seat`,
    { headers: { "X-Participant-Token": pairs[0].token } }
  );
  expect("player-seat-r1", seat1Res.status === 200, `Verwachtte HTTP 200, kreeg ${seat1Res.status}`);
  expect(
    "player-seat-r1",
    seat1Res.json?.tableId === table1Id,
    `Verwachtte tableId=${table1Id}, kreeg ${seat1Res.json?.tableId}`
  );
  expect(
    "player-seat-r1",
    seat1Res.json?.direction === "NS",
    `Verwachtte direction=NS, kreeg ${seat1Res.json?.direction}`
  );

  // 8. Borduitslagen ronde 1 opslaan + idempotency-check
  const pairScores = new Map(pairs.map((p) => [p.pairId, 0]));
  const boardGroups = {
    1: Array.from({ length: BOARDS_PER_ROUND }, (_, i) => i + 1),
    2: Array.from({ length: BOARDS_PER_ROUND }, (_, i) => BOARDS_PER_ROUND + i + 1),
  };

  async function submitBoardResult(step, round, assignment, boardNo, headers, scoreNS) {
    const deal = SAMPLE_DEALS[(boardNo - 1) % SAMPLE_DEALS.length];
    const body = {
      tableId: assignment.tableId,
      round,
      boardNo,
      contract: "3SA",
      declarer: "N",
      tricksWon: { NS: 9, EW: 4 },
      vulnerable: mapVulnerableForResult(deal.vulnerable),
      scoreNS,
      source: "tricks",
      idempotencyKey: `smoke-${currentTournamentId}-r${round}-${assignment.tableId}-b${boardNo}`,
    };
    const res = await api(step, "POST", `/tournaments/${currentTournamentId}/board-results`, {
      headers,
      body,
    });
    expect(step, res.status === 200, `Verwachtte HTTP 200, kreeg ${res.status}: ${res.text}`);
    pairScores.set(assignment.nsPairId, (pairScores.get(assignment.nsPairId) || 0) + scoreNS);
    pairScores.set(assignment.ewPairId, (pairScores.get(assignment.ewPairId) || 0) - scoreNS);
    return { res, body };
  }

  let firstRoundFirstResult = null;
  for (const a of assignments.filter((x) => x.round === 1)) {
    const isT1 = a.tableId === table1Id;
    const headers = isT1
      ? { "X-Participant-Token": pairs[0].token }
      : { "X-TD-Token": currentTdToken };
    for (const boardNo of boardGroups[a.boardGroup]) {
      const scoreNS = isT1 ? 400 + boardNo * 10 : 420 + boardNo * 10;
      const out = await submitBoardResult(
        `result-r1-${isT1 ? "T1" : "T2"}-b${boardNo}`,
        1,
        a,
        boardNo,
        headers,
        scoreNS
      );
      if (!firstRoundFirstResult) {
        firstRoundFirstResult = { headers, body: out.body };
      }
    }
  }

  // Idempotency check
  if (firstRoundFirstResult) {
    const dupRes = await api("result-idempotency", "POST", `/tournaments/${currentTournamentId}/board-results`, {
      headers: firstRoundFirstResult.headers,
      body: firstRoundFirstResult.body,
    });
    expect("result-idempotency", dupRes.status === 200, `Verwachtte HTTP 200, kreeg ${dupRes.status}`);
    expect(
      "result-idempotency",
      dupRes.json?.deduplicated === true,
      `Verwachtte deduplicated=true, kreeg ${dupRes.json?.deduplicated}`
    );
  }

  // 9. Ronde 2 vooruitzetten
  const advRes = await api("advance-r2", "POST", `/tournaments/${currentTournamentId}/rounds/2/advance`, {
    headers: { "X-TD-Token": currentTdToken },
  });
  expect("advance-r2", advRes.status === 200, `Verwachtte HTTP 200, kreeg ${advRes.status}: ${advRes.text}`);
  expect("advance-r2", advRes.json?.runtime?.currentRound === 2, `Verwachtte currentRound=2, kreeg ${advRes.json?.runtime?.currentRound}`);

  // 10. Spelerstoel check ronde 2 (paar 2 op T2 EW)
  const seat2Res = await api(
    "player-seat-r2",
    "GET",
    `/tournaments/${currentTournamentId}/player-seat`,
    { headers: { "X-Participant-Token": pairs[1].token } }
  );
  expect("player-seat-r2", seat2Res.status === 200, `Verwachtte HTTP 200, kreeg ${seat2Res.status}`);
  expect(
    "player-seat-r2",
    seat2Res.json?.tableId === table2Id,
    `Verwachtte tableId=${table2Id}, kreeg ${seat2Res.json?.tableId}`
  );
  expect(
    "player-seat-r2",
    seat2Res.json?.direction === "EW",
    `Verwachtte direction=EW, kreeg ${seat2Res.json?.direction}`
  );

  // 11. Borduitslagen ronde 2 opslaan
  for (const a of assignments.filter((x) => x.round === 2)) {
    const isT1 = a.tableId === table1Id;
    const headers = isT1
      ? { "X-Participant-Token": pairs[0].token }
      : { "X-TD-Token": currentTdToken };
    for (const boardNo of boardGroups[a.boardGroup]) {
      const scoreNS = isT1 ? -100 + boardNo * 20 : 120 + boardNo * 15;
      await submitBoardResult(
        `result-r2-${isT1 ? "T1" : "T2"}-b${boardNo}`,
        2,
        a,
        boardNo,
        headers,
        scoreNS
      );
    }
  }

  // 12. Alle borduitslagen opvragen als TD
  const expectedBoardResultCount = TOTAL_ROUNDS * 2 * BOARDS_PER_ROUND;
  const allResultsRes = await api(
    "board-results-get",
    "GET",
    `/tournaments/${currentTournamentId}/board-results`,
    { headers: { "X-TD-Token": currentTdToken } }
  );
  expect("board-results-get", allResultsRes.status === 200, `Verwachtte HTTP 200, kreeg ${allResultsRes.status}`);
  expect(
    "board-results-get",
    allResultsRes.json?.count === expectedBoardResultCount,
    `Verwachtte ${expectedBoardResultCount} borduitslagen, kreeg ${allResultsRes.json?.count}`
  );

  // 13. Toernooi afsluiten (POST /finalize)
  const rankedPairs = [...pairs].sort(
    (a, b) => (pairScores.get(b.pairId) || 0) - (pairScores.get(a.pairId) || 0)
  );
  const standings = rankedPairs.map((p, idx) => ({
    pairId: p.pairId,
    pairNumber: p.pairNumber,
    player1Name: p.player1Name,
    player2Name: p.player2Name,
    totalScore: pairScores.get(p.pairId) || 0,
    percentage: Number((65 - idx * 10).toFixed(2)),
    rank: idx + 1,
  }));

  const finRes = await api("finalize", "POST", `/tournaments/${currentTournamentId}/finalize`, {
    headers: { "X-TD-Token": currentTdToken },
    body: { standings },
  });
  expect("finalize", finRes.status === 200, `Verwachtte HTTP 200, kreeg ${finRes.status}: ${finRes.text}`);
  expect(
    "finalize",
    finRes.json?.tournament?.status === "FINISHED",
    `Verwachtte status=FINISHED, kreeg ${finRes.json?.tournament?.status}`
  );
  expect("finalize", typeof finRes.json?.expiresAt === "number", "expiresAt ontbreekt na finalize");
  if (finRes.status === 200) {
    isFinished = true;
  }

  // 14. Resultaat + PBN ophalen per rol (deelnemer + TD)
  const p1 = rankedPairs[0];
  const p1ResultRes = await api(
    "results-participant",
    "GET",
    `/tournaments/${currentTournamentId}/results/${p1.pairId}`,
    { headers: { "X-Participant-Token": p1.token } }
  );
  expect("results-participant", p1ResultRes.status === 200, `Verwachtte HTTP 200, kreeg ${p1ResultRes.status}`);
  expect(
    "results-participant",
    p1ResultRes.json?.result?.pairId === p1.pairId && p1ResultRes.json?.result?.rank === 1,
    `Verwachtte rank=1 voor ${p1.pairId}, kreeg ${JSON.stringify(p1ResultRes.json?.result)}`
  );
  expect(
    "results-participant",
    p1ResultRes.json?.pbnExport?.count === TOTAL_BOARDS &&
      p1ResultRes.json?.pbnExport?.pbnText === pbnText,
    "pbnExport in deelnemer-resultaat komt niet overeen met geüploade PBN"
  );

  const tdDetailRes = await api("td-detail", "GET", `/tournaments/${currentTournamentId}`, {
    headers: { "X-TD-Token": currentTdToken },
  });
  expect("td-detail", tdDetailRes.status === 200, `Verwachtte HTTP 200, kreeg ${tdDetailRes.status}`);
  expect(
    "td-detail",
    tdDetailRes.json?.boards?.pbnText === pbnText,
    "boards.pbnText in TD-detail komt niet overeen met geüploade PBN"
  );
  expect(
    "td-detail",
    tdDetailRes.json?.results?.standings?.length === 4,
    `Verwachtte 4 standings in TD-detail, kreeg ${tdDetailRes.json?.results?.standings?.length}`
  );
}

run()
  .catch((err) => {
    recordMismatch("fatal", err.message || String(err));
  })
  .finally(async () => {
    await cleanup();
    console.log("\n--- Samenvatting E2E Rooktest ---");
    console.log(`Target:       ${BASE_URL}`);
    console.log(`TournamentId: ${currentTournamentId || "-"}`);
    console.log(`Stappen:      ${stepLogs.length}`);
    console.log(`Mismatches:   ${mismatches.length}`);
    if (mismatches.length > 0) {
      for (const m of mismatches) {
        console.log(`  - ${m}`);
      }
      process.exitCode = 1;
    } else {
      console.log("Resultaat:    OK");
    }
  });
