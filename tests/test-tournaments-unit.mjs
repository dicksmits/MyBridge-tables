// tests/test-tournaments-unit.mjs
// Draaien met:
//   node tests/test-tournaments-unit.mjs
// Controleert:
// - crypto, leesbare codes en strikte privacy (geen tokens/hashes/codes in responses)
// - rol-afscherming op GET /tournaments/:id (bezoeker vs. deelnemer vs. TD)
// - movement (incl. CUSTOM_JSON), boards en pairSeating met "BYE" (oneven aantal)
// - lifecycle: start -> pause/resume/substitute/reset-table -> flags -> finalize -> results/:pairId
// - retentie & auto-cleanup (alarm op +90d open, +30d finished, deleteAll + registry cleanup)
// - competitie aanmaken en FINISHED toernooi koppelen

import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = resolve(import.meta.dirname, "..");

const CLOUDFLARE_WORKERS_STUB = `
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
`;

function createMockStorage() {
  const map = new Map();
  let alarm = null;
  let deleteAllCalls = 0;

  return {
    _map: map,
    getAlarmValue: () => alarm,
    getDeleteAllCalls: () => deleteAllCalls,
    async get(key) {
      const val = map.get(key);
      return val === undefined ? undefined : structuredClone(val);
    },
    async put(keyOrObj, value) {
      if (typeof keyOrObj === "string") {
        map.set(keyOrObj, structuredClone(value));
      } else {
        for (const [k, v] of Object.entries(keyOrObj)) {
          map.set(k, structuredClone(v));
        }
      }
    },
    async delete(key) {
      return map.delete(key);
    },
    async deleteAll() {
      deleteAllCalls += 1;
      map.clear();
      alarm = null;
    },
    async setAlarm(scheduledTime) {
      alarm =
        scheduledTime instanceof Date
          ? scheduledTime.getTime()
          : Number(scheduledTime);
    },
    async getAlarm() {
      return alarm;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
}

function createNamespace(doFactory) {
  const instances = new Map();
  return {
    _instances: instances,
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!instances.has(id)) {
        instances.set(id, doFactory(id));
      }
      return instances.get(id);
    },
  };
}

async function loadModules() {
  const stubPlugin = {
    name: "cf-workers-stub",
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
        path: "cloudflare:workers",
        namespace: "stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: CLOUDFLARE_WORKERS_STUB,
        loader: "js",
      }));
    },
  };

  const dir = await mkdtemp(join(tmpdir(), "mybridge-tournaments-test-"));
  const entry = async (srcRel, outName) => {
    const result = await build({
      entryPoints: [join(rootDir, srcRel)],
      bundle: true,
      format: "esm",
      platform: "neutral",
      plugins: [stubPlugin],
      write: false,
    });
    const outFile = join(dir, outName);
    await writeFile(outFile, result.outputFiles[0].text, "utf8");
    return import(pathToFileURL(outFile).href);
  };

  const [cryptoMod, registryMod, tournamentMod] = await Promise.all([
    entry("src/tournaments/crypto.ts", "crypto.mjs"),
    entry("src/tournaments/registryDo.ts", "registryDo.mjs"),
    entry("src/tournaments/tournamentDo.ts", "tournamentDo.mjs"),
  ]);

  return {
    cryptoMod,
    registryMod,
    tournamentMod,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

const FORBIDDEN_KEYS = [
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

function assertNoSecrets(obj, secrets = []) {
  const json = JSON.stringify(obj);
  for (const key of FORBIDDEN_KEYS) {
    assert.ok(
      !json.includes(`"${key}"`),
      `Verboden sleutel '${key}' gevonden in: ${json}`
    );
  }
  for (const val of secrets) {
    assert.ok(!json.includes(val), `Geheime waarde '${val}' gelekt in: ${json}`);
  }
}

async function reqJson(doInstance, path, { method = "GET", headers = {}, body } = {}) {
  const reqHeaders = new Headers(headers);
  if (body !== undefined && !reqHeaders.has("Content-Type")) {
    reqHeaders.set("Content-Type", "application/json");
  }
  const res = await doInstance.fetch(
    new Request(`https://internal${path}`, {
      method,
      headers: reqHeaders,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
  const data = await res.json();
  return { status: res.status, data };
}

const DAY_MS = 24 * 60 * 60 * 1000;

const { cryptoMod, registryMod, tournamentMod, cleanup } = await loadModules();
try {
  // === 1. Crypto & legacy privacy helpers ===
  for (let i = 0; i < 100; i++) {
    const tdCode = cryptoMod.generateReadableCode(10);
    const pCode = cryptoMod.generateReadableCode(6);
    assert.equal(tdCode.length, 10);
    assert.equal(pCode.length, 6);
    assert.ok(!/[0O1I]/.test(tdCode));
    assert.ok(!/[0O1I]/.test(pCode));
  }
  const h1 = await cryptoMod.hashCode("  ab23cd ");
  const h2 = await cryptoMod.hashCode("AB23CD");
  assert.equal(h1, h2);
  assert.equal(cryptoMod.timingSafeEqualHex(h1, h2), true);
  assert.equal(cryptoMod.timingSafeEqualHex(h1, "0".repeat(h1.length)), false);

  const stored = {
    id: "t-unit-1",
    title: "Avondtoernooi",
    dateIso: "2026-12-30T19:30:00Z",
    scoringFormat: "MP",
    rounds: 6,
    boardsPerRound: 4,
    maxPairs: 16,
    tdDisplayName: "Dick",
    admissionMode: "TD_APPROVAL",
    status: "OPEN",
    tdTokenHash: await cryptoMod.sha256Hex("tdk_secret"),
    tdRecoveryCodeHash: await cryptoMod.hashCode("ABCD2345EF"),
    joinCodeHash: await cryptoMod.hashCode("BRIDGE2026"),
    registrations: [
      {
        pairId: "p-1",
        player1Name: "Alice",
        player2Name: "Bob",
        status: "APPROVED",
        participantTokenHash: await cryptoMod.sha256Hex("ptk_1"),
        recoveryCodeHash: await cryptoMod.hashCode("XY78ZW"),
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        pairId: "p-2",
        player1Name: "Carol",
        player2Name: "Dave",
        status: "PENDING",
        participantTokenHash: await cryptoMod.sha256Hex("ptk_2"),
        recoveryCodeHash: await cryptoMod.hashCode("MN34PQ"),
        createdAt: 2000,
        updatedAt: 2000,
      },
    ],
    createdAt: 500,
    updatedAt: 3000,
  };

  // Publieke lijst mag geen secrets/pendingCount lekken
  const list = cryptoMod.serializeTournamentList([
    { ...stored, registeredCount: 1, pendingCount: 1, requiresJoinCode: true },
  ]);
  assert.equal(list[0].pendingCount, undefined);
  assertNoSecrets(list);

  // Publieke detail-view via serializeTournamentDetail lekt GEEN registrations meer
  const publicDetail = cryptoMod.serializeTournamentDetail(stored, false);
  assert.equal(publicDetail.registrations, undefined);
  assert.equal(publicDetail.tournament.registeredCount, 1);
  assertNoSecrets(publicDetail);

  // TD detail-view bevat alle registrations en pendingCount, zonder hashes
  const tdDetail = cryptoMod.serializeTournamentDetail(stored, true);
  assert.equal(tdDetail.tournament.pendingCount, 1);
  assert.equal(tdDetail.registrations.length, 2);
  assertNoSecrets(tdDetail);

  // === 2. End-to-end DO simulatie: RegistryDO + TournamentDO ===
  const regStorage = createMockStorage();
  const registryDo = new registryMod.TournamentRegistryDO(
    { storage: regStorage },
    {}
  );
  const registryNs = createNamespace(() => registryDo);

  const tStorage = createMockStorage();
  const tournamentDo = new tournamentMod.TournamentDO(
    { storage: tStorage },
    {
      TOURNAMENT_REGISTRY_DO: registryNs,
      FINISHED_RETENTION_DAYS: "30",
      MAX_OPEN_RETENTION_DAYS: "90",
    }
  );
  // Koppel registryNs zodat registryDo direct hergebruikt wordt
  registryNs._instances.set("global", registryDo);

  // Stap 1: Aanmaken (OPEN) -> expiresAt & alarm op ~+90 dagen
  const beforeCreate = Date.now();
  const created = await reqJson(tournamentDo, "/create", {
    method: "POST",
    body: {
      id: "tour-1",
      title: "Winterdrive",
      dateIso: "2020-01-01T19:00:00Z", // verleden -> anchor op createdAt/now
      scoringFormat: "MP",
      rounds: 3,
      boardsPerRound: 2,
      tdDisplayName: "Dick",
      admissionMode: "TD_APPROVAL",
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.ok, true);
  const tdToken = created.data.tdToken;
  assert.ok(tdToken.startsWith("tdk_"));

  const openAlarm = await tStorage.getAlarm();
  assert.ok(openAlarm !== null, "Alarm moet gezet zijn bij aanmaken");
  assert.ok(
    Math.abs(openAlarm - (beforeCreate + 90 * DAY_MS)) < 5000,
    "Alarm voor nieuw OPEN toernooi moet ~90 dagen vooruit liggen"
  );
  assert.equal(created.data.expiresAt, openAlarm);

  // Registreer in TournamentRegistryDO (zoals Worker doet)
  await reqJson(registryDo, "/tournaments/tour-1", {
    method: "PUT",
    body: { summary: created.data.tournament, expiresAt: openAlarm },
  });

  // Inschrijven (3 paren: oneven!)
  const p1 = await reqJson(tournamentDo, "/register", {
    method: "POST",
    body: { player1Name: "Alice", player2Name: "Bob" },
  });
  const p2 = await reqJson(tournamentDo, "/register", {
    method: "POST",
    body: { player1Name: "Carol", player2Name: "Dave" },
  });
  const p3 = await reqJson(tournamentDo, "/register", {
    method: "POST",
    body: { player1Name: "Eve", player2Name: "Frank" },
  });
  assert.equal(p1.data.ok, true);
  assert.equal(p2.data.ok, true);
  assert.equal(p3.data.ok, true);

  // Keur p1 en p2 en p3 goed als TD (laat even testen met PENDING eerst op rol-afscherming)
  await reqJson(tournamentDo, `/registrations/${p1.data.registration.pairId}`, {
    method: "PATCH",
    headers: { "X-TD-Token": tdToken },
    body: { status: "APPROVED" },
  });
  await reqJson(tournamentDo, `/registrations/${p2.data.registration.pairId}`, {
    method: "PATCH",
    headers: { "X-TD-Token": tdToken },
    body: { status: "APPROVED" },
  });

  // === 3. Rol-afscherming op GET /detail ===
  // 3a. Bezoeker zonder token
  const anon = await reqJson(tournamentDo, "/detail");
  assert.equal(anon.status, 200);
  assert.equal(anon.data.tournament.id, "tour-1");
  assert.equal(anon.data.tournament.registeredCount, 2);
  assert.equal(anon.data.registrations, undefined);
  assert.equal(anon.data.movement, undefined);
  assert.equal(anon.data.boards, undefined);
  assert.equal(anon.data.runtime, undefined);
  assertNoSecrets(anon.data, [tdToken, p1.data.participantToken]);

  // 3b. Deelnemer (p1)
  const part = await reqJson(tournamentDo, "/detail", {
    headers: { "X-Participant-Token": p1.data.participantToken },
  });
  assert.equal(part.status, 200);
  assert.equal(part.data.myRegistration.pairId, p1.data.registration.pairId);
  assert.equal(part.data.approvedRegistrations.length, 2); // p3 is nog PENDING -> onzichtbaar!
  assert.equal(part.data.registrations, undefined);
  assert.equal(part.data.movement, undefined);
  assert.equal(part.data.boards, undefined);
  assert.equal(part.data.runtime, undefined);
  assertNoSecrets(part.data, [tdToken, p1.data.participantToken]);

  // 3c. TD ziet alles (zonder hashes)
  const tdView = await reqJson(tournamentDo, "/detail", {
    headers: { "X-TD-Token": tdToken },
  });
  assert.equal(tdView.status, 200);
  assert.equal(tdView.data.meta.id, "tour-1");
  assert.equal(tdView.data.registrations.length, 3);
  assert.equal(tdView.data.tournament.pendingCount, 1);
  assertNoSecrets(tdView.data, [tdToken, p1.data.participantToken]);

  // Keur p3 nu ook goed
  await reqJson(tournamentDo, `/registrations/${p3.data.registration.pairId}`, {
    method: "PATCH",
    headers: { "X-TD-Token": tdToken },
    body: { status: "APPROVED" },
  });

  // === 4. Opslaan & ophalen van movement (CUSTOM_JSON), boards, pairSeating met BYE ===
  const mvRes = await reqJson(tournamentDo, "/movement", {
    method: "PUT",
    headers: { "X-TD-Token": tdToken },
    body: {
      type: "CUSTOM_JSON",
      name: "Oneven 3-paren schema",
      totalPairs: 3,
      isOdd: true,
      rounds: 3,
      boardsPerRound: 2,
      assignments: [
        { round: 1, tableId: "T1", nsPairId: "1", ewPairId: "2", boardGroup: 1 },
        { round: 1, tableId: "T2", nsPairId: "3", ewPairId: "BYE", boardGroup: 2 },
        { round: 2, tableId: "T1", nsPairId: "1", ewPairId: "3", boardGroup: 1 },
        { round: 2, tableId: "T2", nsPairId: "2", ewPairId: "BYE", boardGroup: 2 },
      ],
    },
  });
  assert.equal(mvRes.status, 200);
  assert.equal(mvRes.data.movement.type, "CUSTOM_JSON");
  assert.equal(mvRes.data.movement.isOdd, true);

  const boardsRes = await reqJson(tournamentDo, "/boards", {
    method: "PUT",
    headers: { "X-TD-Token": tdToken },
    body: {
      source: "PBN_IMPORT",
      count: 2,
      pbnText: '[Event "Winterdrive"]\n[Board "1"]\n',
      ddResults: { 1: { N: { NT: 9 } } },
    },
  });
  assert.equal(boardsRes.status, 200);
  assert.equal(boardsRes.data.boards.source, "PBN_IMPORT");
  assert.equal(boardsRes.data.boards.count, 2);

  // Starten zonder seating moet falen (409)
  const failStart = await reqJson(tournamentDo, "/start", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
  });
  assert.equal(failStart.status, 409);

  // Pair seating incl. "BYE"
  const seatRes = await reqJson(tournamentDo, "/seating", {
    method: "PUT",
    headers: { "X-TD-Token": tdToken },
    body: {
      pairSeating: [
        { pairNumber: 1, pairId: p1.data.registration.pairId },
        { pairNumber: 2, pairId: p2.data.registration.pairId },
        { pairNumber: 3, pairId: p3.data.registration.pairId },
        { pairNumber: 4, pairId: "BYE" },
      ],
    },
  });
  assert.equal(seatRes.status, 200);
  assert.equal(seatRes.data.pairSeating[3].pairId, "BYE");

  // === 5. Starten -> pauzeren/hervatten/vervangen/reset/flags -> finalize ===
  const startRes = await reqJson(tournamentDo, "/start", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.tournament.status, "RUNNING");
  assert.equal(startRes.data.runtime.currentRound, 1);
  assert.equal(startRes.data.runtime.tables.T1.status, "READY");
  assert.equal(startRes.data.runtime.tables.T2.status, "FINISHED"); // BYE tafel

  // Deelnemer p1 ziet eigen tafeltoewijzing tijdens RUNNING
  const partRunning = await reqJson(tournamentDo, "/detail", {
    headers: { "X-Participant-Token": p1.data.participantToken },
  });
  assert.equal(partRunning.data.currentAssignment.tableId, "T1");

  // GET /player-seat op TournamentDO (query ?token= of header X-Participant-Token)
  const seatMissing = await reqJson(tournamentDo, "/player-seat");
  assert.equal(seatMissing.status, 400);

  const seatInvalid = await reqJson(tournamentDo, "/player-seat?token=ptk_ongeldig");
  assert.equal(seatInvalid.status, 404);

  const seatP1 = await reqJson(
    tournamentDo,
    `/player-seat?token=${encodeURIComponent(p1.data.participantToken)}`
  );
  assert.equal(seatP1.status, 200);
  assert.equal(seatP1.data.pairId, p1.data.registration.pairId);
  assert.equal(seatP1.data.pairNumber, 1);
  assert.equal(seatP1.data.round, 1);
  assert.equal(seatP1.data.tableId, "T1");
  assert.equal(seatP1.data.direction, "NS");
  assert.equal(seatP1.data.seat, "N");
  assert.equal(seatP1.data.isBye, false);

  const seatP2 = await reqJson(tournamentDo, "/player-seat", {
    headers: { "X-Participant-Token": p2.data.participantToken },
  });
  assert.equal(seatP2.status, 200);
  assert.equal(seatP2.data.tableId, "T1");
  assert.equal(seatP2.data.direction, "EW");
  assert.equal(seatP2.data.seat, "O");

  const seatP3 = await reqJson(
    tournamentDo,
    `/player-seat?token=${encodeURIComponent(p3.data.participantToken)}`
  );
  assert.equal(seatP3.status, 200);
  assert.equal(seatP3.data.tableId, "T2");
  assert.equal(seatP3.data.isBye, true);

  // Ronde vooruitzetten
  const advRes = await reqJson(tournamentDo, "/rounds/2/advance", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
  });
  assert.equal(advRes.data.runtime.currentRound, 2);

  // Pauzeren & hervatten (tafel + zaal)
  const pauseTable = await reqJson(tournamentDo, "/runtime/pause", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: { tableId: "T1", reason: "Arbitrage" },
  });
  assert.equal(pauseTable.data.runtime.tables.T1.status, "PAUSED");
  assert.equal(pauseTable.data.runtime.tables.T1.pausedReason, "Arbitrage");

  const resumeTable = await reqJson(tournamentDo, "/runtime/resume", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: { tableId: "T1" },
  });
  assert.equal(resumeTable.data.runtime.tables.T1.status, "PLAYING");

  // Speler vervangen
  const subRes = await reqJson(tournamentDo, "/runtime/substitute", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: { tableId: "T1", seat: "N", newName: "Grace" },
  });
  assert.equal(subRes.data.runtime.tables.T1.substitutions.N, "Grace");

  // Tafel resetten
  const resetRes = await reqJson(tournamentDo, "/runtime/reset-table", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: { tableId: "T1" },
  });
  assert.equal(resetRes.data.runtime.tables.T1.status, "READY");

  // Review flag aanmaken & afhandelen
  const flagRes = await reqJson(tournamentDo, "/flags", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: { tableId: "T1", round: 2, board: 3, reason: "Verzaking" },
  });
  assert.equal(flagRes.data.flag.status, "OPEN");
  const flagPatch = await reqJson(
    tournamentDo,
    `/flags/${flagRes.data.flag.id}`,
    {
      method: "PATCH",
      headers: { "X-TD-Token": tdToken },
      body: { status: "RESOLVED", resolution: "1 slag overgedragen" },
    }
  );
  assert.equal(flagPatch.data.flag.status, "RESOLVED");

  // Losse borduitslagen (POST /board-results + GET /board-results)
  // In ronde 1 speelt p1 (paar 1) tegen p2 (paar 2) op T1; p3 (paar 3) zit op T2 tegen BYE.
  const brUnauth = await reqJson(tournamentDo, "/board-results", {
    method: "POST",
    body: {
      tableId: "T1",
      round: 1,
      boardNo: 1,
      contract: "3NT",
      declarer: "N",
      tricksWon: { NS: 9, EW: 4 },
      vulnerable: "none",
      scoreNS: 400,
      source: "tricks",
    },
  });
  assert.equal(brUnauth.status, 401);

  // p3 speelt NIET op T1 in ronde 1 -> 403
  const brWrongPair = await reqJson(tournamentDo, "/board-results", {
    method: "POST",
    headers: { "X-Participant-Token": p3.data.participantToken },
    body: {
      tableId: "T1",
      round: 1,
      boardNo: 1,
      contract: "3NT",
      declarer: "N",
      tricksWon: { NS: 9, EW: 4 },
      vulnerable: "none",
      scoreNS: 400,
      source: "tricks",
    },
  });
  assert.equal(brWrongPair.status, 403);

  // p1 speelt WEL op T1 in ronde 1 -> 200
  const brP1 = await reqJson(tournamentDo, "/board-results", {
    method: "POST",
    headers: { "X-Participant-Token": p1.data.participantToken },
    body: {
      tableId: "T1",
      round: 1,
      boardNo: 1,
      contract: "3NT",
      declarer: "N",
      doubled: "X",
      tricksWon: { NS: 9, EW: 4 },
      vulnerable: "none",
      scoreNS: 550,
      source: "tricks",
    },
  });
  assert.equal(brP1.status, 200);
  assert.equal(brP1.data.ok, true);
  assert.equal(brP1.data.boardResult.key, "T1:1:1");
  assert.equal(brP1.data.boardResult.idempotencyKey, "T1:1:1");
  assert.equal(brP1.data.boardResult.scoreNS, 550);
  assert.equal(brP1.data.boardResult.doubled, "X");
  assert.equal(brP1.data.boardResult.submittedBy, "participant");
  assert.equal(brP1.data.boardResult.submittedByPairId, p1.data.registration.pairId);

  // Idempotent: zelfde round + tableId + boardNo door p2 geeft bestaand resultaat terug
  const brDup = await reqJson(tournamentDo, "/board-results", {
    method: "POST",
    headers: { "X-Participant-Token": p2.data.participantToken },
    body: {
      tableId: "T1",
      round: 1,
      boardNo: 1,
      contract: "4H",
      declarer: "O",
      tricksWon: { NS: 6, EW: 7 },
      vulnerable: "NS",
      scoreNS: -100,
      source: "claim",
    },
  });
  assert.equal(brDup.status, 200);
  assert.equal(brDup.data.deduplicated, true);
  assert.equal(brDup.data.boardResult.scoreNS, 550);

  // TD kan altijd een uitslag insturen (ook voor andere tafels/ronden)
  const brTd = await reqJson(tournamentDo, "/board-results", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: {
      tableId: "T1",
      round: 1,
      boardNo: 2,
      contract: null,
      declarer: null,
      tricksWon: { NS: 0, EW: 0 },
      vulnerable: "both",
      scoreNS: 0,
      source: "claim",
      idempotencyKey: "custom-key-2",
    },
  });
  assert.equal(brTd.status, 200);
  assert.equal(brTd.data.boardResult.idempotencyKey, "custom-key-2");
  assert.equal(brTd.data.boardResult.submittedBy, "td");

  // GET /board-results alleen voor TD/Admin
  const brGetDenied = await reqJson(tournamentDo, "/board-results", {
    headers: { "X-Participant-Token": p1.data.participantToken },
  });
  assert.equal(brGetDenied.status, 401);

  const brGetTd = await reqJson(tournamentDo, "/board-results", {
    headers: { "X-TD-Token": tdToken },
  });
  assert.equal(brGetTd.status, 200);
  assert.equal(brGetTd.data.count, 2);
  assert.equal(brGetTd.data.boardResults.length, 2);
  assert.equal(brGetTd.data.boardResults[0].boardNo, 1);
  assert.equal(brGetTd.data.boardResults[1].boardNo, 2);

  // GET /board-results werkt ook met X-Internal-Admin (X-Admin-Key)
  const brGetAdmin = await reqJson(tournamentDo, "/board-results", {
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(brGetAdmin.status, 200);
  assert.equal(brGetAdmin.data.count, 2);

  // Finalize -> status FINISHED, expiresAt op +30 dagen & alarm ingekort
  const beforeFinalize = Date.now();
  const finRes = await reqJson(tournamentDo, "/finalize", {
    method: "POST",
    headers: { "X-TD-Token": tdToken },
    body: {
      standings: [
        { pairId: p1.data.registration.pairId, totalScore: 120, percentage: 62.5 },
        { pairId: p2.data.registration.pairId, totalScore: 95, percentage: 50.0 },
        { pairId: p3.data.registration.pairId, totalScore: 80, percentage: 37.5 },
      ],
    },
  });
  assert.equal(finRes.status, 200);
  assert.equal(finRes.data.tournament.status, "FINISHED");
  assert.equal(finRes.data.results.standings[0].rank, 1);

  const finishedAlarm = await tStorage.getAlarm();
  assert.ok(finishedAlarm !== null);
  assert.ok(
    Math.abs(finishedAlarm - (beforeFinalize + 30 * DAY_MS)) < 5000,
    "Alarm na finalize moet ~30 dagen vooruit liggen"
  );
  assert.equal(finRes.data.expiresAt, finishedAlarm);

  // Individueel resultaat opvragen: p1 mag eigen resultaat zien, niet die van p2
  const ownResult = await reqJson(
    tournamentDo,
    `/results/${p1.data.registration.pairId}`,
    { headers: { "X-Participant-Token": p1.data.participantToken } }
  );
  assert.equal(ownResult.status, 200);
  assert.equal(ownResult.data.result.rank, 1);
  assert.equal(ownResult.data.pbnExport.source, "PBN_IMPORT");

  const otherResult = await reqJson(
    tournamentDo,
    `/results/${p2.data.registration.pairId}`,
    { headers: { "X-Participant-Token": p1.data.participantToken } }
  );
  assert.equal(otherResult.status, 401);

  // === 6. Competitie aanmaken & FINISHED toernooi koppelen ===
  const compRes = await reqJson(registryDo, "/competitions", {
    method: "POST",
    headers: { "X-Internal-Admin": "1" },
    body: { id: "comp-1", name: "Wintercompetitie", scoringFormat: "MP" },
  });
  assert.equal(compRes.status, 200);
  const compToken = compRes.data.tdToken;
  assert.ok(compToken.startsWith("ctk_"));

  const linkRes = await reqJson(registryDo, "/competitions/comp-1/tournaments", {
    method: "POST",
    headers: { "X-TD-Token": compToken },
    body: { tournamentId: "tour-1" },
  });
  assert.equal(linkRes.status, 200);
  assert.deepEqual(linkRes.data.competition.tournamentIds, ["tour-1"]);

  const compGet = await reqJson(registryDo, "/competitions/comp-1", {
    headers: { "X-TD-Token": compToken },
  });
  assert.equal(compGet.status, 200);
  assert.equal(compGet.data.competition.name, "Wintercompetitie");
  assertNoSecrets(compGet.data, [compToken]);

  // === 7. alarm() ruimt zowel TournamentDO storage als TournamentRegistryDO op ===
  const listBeforeAlarm = await reqJson(registryDo, "/tournaments");
  assert.equal(listBeforeAlarm.data.tournaments.length, 1);

  await tournamentDo.alarm();

  assert.equal(tStorage.getDeleteAllCalls(), 1);
  assert.equal(tStorage._map.size, 0);

  const listAfterAlarm = await reqJson(registryDo, "/tournaments");
  assert.equal(
    listAfterAlarm.data.tournaments.length,
    0,
    "TournamentRegistryDO moet opgeruimd zijn na alarm()"
  );

  // === 8. Handmatig paar inschrijven door TD (POST /registrations/by-td) ===
  const byTdStorage = createMockStorage();
  const byTdDo = new tournamentMod.TournamentDO(
    { storage: byTdStorage },
    {
      TOURNAMENT_REGISTRY_DO: registryNs,
      FINISHED_RETENTION_DAYS: "30",
      MAX_OPEN_RETENTION_DAYS: "90",
    }
  );
  const byTdCreated = await reqJson(byTdDo, "/create", {
    method: "POST",
    body: {
      id: "tour-by-td",
      title: "TD Inschrijf Test",
      dateIso: "2026-12-30T19:00:00Z",
      scoringFormat: "MP",
      rounds: 2,
      boardsPerRound: 2,
      tdDisplayName: "Dick",
      admissionMode: "TD_APPROVAL",
      joinCode: "GEHEIM2026",
    },
  });
  assert.equal(byTdCreated.status, 200);
  const byTdToken = byTdCreated.data.tdToken;

  // Zonder TD-token of admin-key -> 401
  const byTdUnauth = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    body: { player1Name: "Geen Auth" },
  });
  assert.equal(byTdUnauth.status, 401);

  // Ongeldige status -> 400
  const byTdBadStatus = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-TD-Token": byTdToken },
    body: { player1Name: "Jan", status: "REJECTED" },
  });
  assert.equal(byTdBadStatus.status, 400);

  // In OPEN status (TD_APPROVAL + joinCode vereist, maar TD heeft geen joinCode nodig)
  const byTdOpen = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-TD-Token": byTdToken },
    body: { player1Name: "Jan", player2Name: "Piet" },
  });
  assert.equal(byTdOpen.status, 201);
  assert.equal(byTdOpen.data.ok, true);
  assert.equal(byTdOpen.data.registration.status, "APPROVED");
  assert.equal(byTdOpen.data.registration.player1Name, "Jan");
  assert.equal(byTdOpen.data.registration.player2Name, "Piet");
  assert.ok(byTdOpen.data.participantToken.startsWith("ptk_"));
  assert.equal(byTdOpen.data.recoveryCode.length, 6);

  // Controleer dat alleen hashes in storage staan (geen plaintext token/code)
  const storedRegs = await byTdStorage.get("registrations");
  assert.equal(storedRegs.length, 1);
  assert.equal(
    storedRegs[0].participantTokenHash,
    await cryptoMod.sha256Hex(byTdOpen.data.participantToken)
  );
  assert.equal(
    storedRegs[0].recoveryCodeHash,
    await cryptoMod.hashCode(byTdOpen.data.recoveryCode)
  );
  assert.ok(
    !JSON.stringify(storedRegs).includes(byTdOpen.data.participantToken),
    "participantToken mag niet plaintext in storage staan"
  );
  assert.ok(
    !JSON.stringify(storedRegs).includes(byTdOpen.data.recoveryCode),
    "recoveryCode mag niet plaintext in storage staan"
  );

  // Token uit OPEN werkt direct op GET /detail (GET /tournaments/:id)
  const openDetail = await reqJson(byTdDo, "/detail", {
    headers: { "X-Participant-Token": byTdOpen.data.participantToken },
  });
  assert.equal(openDetail.status, 200);
  assert.equal(
    openDetail.data.myRegistration.pairId,
    byTdOpen.data.registration.pairId
  );

  // Zet status op CLOSED
  const closeRes = await reqJson(byTdDo, "/update", {
    method: "PATCH",
    headers: { "X-TD-Token": byTdToken },
    body: { status: "CLOSED" },
  });
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.data.meta.status, "CLOSED");

  // In CLOSED status met X-TD-Token (default APPROVED)
  const byTdClosed = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-TD-Token": byTdToken },
    body: { player1Name: "Klaas", player2Name: "Anna" },
  });
  assert.equal(byTdClosed.status, 201);
  assert.equal(byTdClosed.data.registration.status, "APPROVED");
  assert.ok(byTdClosed.data.participantToken.startsWith("ptk_"));

  // Token uit CLOSED werkt direct op GET /detail
  const closedDetail = await reqJson(byTdDo, "/detail", {
    headers: { "X-Participant-Token": byTdClosed.data.participantToken },
  });
  assert.equal(closedDetail.status, 200);
  assert.equal(
    closedDetail.data.myRegistration.pairId,
    byTdClosed.data.registration.pairId
  );

  // In CLOSED status met X-Internal-Admin (X-Admin-Key) en expliciet PENDING
  const byTdAdminPending = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-Internal-Admin": "1" },
    body: { player1Name: "Lisa", status: "PENDING" },
  });
  assert.equal(byTdAdminPending.status, 201);
  assert.equal(byTdAdminPending.data.registration.status, "PENDING");
  const adminPendingDetail = await reqJson(byTdDo, "/detail", {
    headers: { "X-Participant-Token": byTdAdminPending.data.participantToken },
  });
  assert.equal(adminPendingDetail.status, 200);
  assert.equal(
    adminPendingDetail.data.myRegistration.pairId,
    byTdAdminPending.data.registration.pairId
  );

  // In RUNNING -> 409
  await reqJson(byTdDo, "/update", {
    method: "PATCH",
    headers: { "X-TD-Token": byTdToken },
    body: { status: "RUNNING" },
  });
  const byTdRunning = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-TD-Token": byTdToken },
    body: { player1Name: "Te Laat" },
  });
  assert.equal(byTdRunning.status, 409);

  // In FINISHED -> 409
  await reqJson(byTdDo, "/update", {
    method: "PATCH",
    headers: { "X-TD-Token": byTdToken },
    body: { status: "FINISHED" },
  });
  const byTdFinished = await reqJson(byTdDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-TD-Token": byTdToken },
    body: { player1Name: "Ook Te Laat" },
  });
  assert.equal(byTdFinished.status, 409);

  // ---------------------------------------------------------
  // 11. Superadmin transfer & GET /superadmin/tournaments
  // ---------------------------------------------------------
  const transferDo = new tournamentMod.TournamentDO(
    { storage: createMockStorage() },
    {
      TOURNAMENT_REGISTRY_DO: registryNs,
      FINISHED_RETENTION_DAYS: "30",
      MAX_OPEN_RETENTION_DAYS: "90",
    }
  );
  const transferCreate = await reqJson(transferDo, "/create", {
    method: "POST",
    body: {
      id: "t-transfer-1",
      title: "Overdracht Toernooi",
      dateIso: "2026-12-31",
      scoringFormat: "MP",
      rounds: 3,
      boardsPerRound: 4,
      tdDisplayName: "Alice TD",
      tdId: "Alice",
    },
  });
  assert.equal(transferCreate.status, 200);
  assert.equal(transferCreate.data.tdId, "alice");

  // Zonder X-Internal-Admin -> 401
  const transferUnauth = await reqJson(transferDo, "/transfer", {
    method: "POST",
    body: { newTdId: "bob" },
  });
  assert.equal(transferUnauth.status, 401);

  // Zonder newTdId -> 400
  const transferInvalid = await reqJson(transferDo, "/transfer", {
    method: "POST",
    headers: { "X-Internal-Admin": "1" },
    body: {},
  });
  assert.equal(transferInvalid.status, 400);

  // Geldige overdracht
  const transferOk = await reqJson(transferDo, "/transfer", {
    method: "POST",
    headers: { "X-Internal-Admin": "1" },
    body: { newTdId: "Bob" },
  });
  assert.equal(transferOk.status, 200);
  assert.equal(transferOk.data.ok, true);
  assert.equal(transferOk.data.tournamentId, "t-transfer-1");
  assert.equal(transferOk.data.previousTdId, "alice");
  assert.equal(transferOk.data.newTdId, "bob");

  // Check meta.tdId via admin detail
  const transferDetail = await reqJson(transferDo, "/detail", {
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(transferDetail.status, 200);
  assert.equal(transferDetail.data.meta.tdId, "bob");

  // Vervangende TD (bob) krijgt direct TD-toegang op basis van X-Auth-Role/X-TD-Id (zonder X-TD-Token)
  const bobDetail = await reqJson(transferDo, "/detail", {
    headers: { "X-Auth-Role": "td", "X-TD-Id": "bob" },
  });
  assert.equal(bobDetail.status, 200);
  assert.equal(bobDetail.data.meta.tdId, "bob");

  const bobUpdate = await reqJson(transferDo, "/update", {
    method: "PATCH",
    headers: { "X-Auth-Role": "td", "X-TD-Id": "bob" },
    body: { title: "Overdracht Toernooi (Bob)" },
  });
  assert.equal(bobUpdate.status, 200);
  assert.equal(bobUpdate.data.tournament.title, "Overdracht Toernooi (Bob)");

  const bobByTd = await reqJson(transferDo, "/registrations/by-td", {
    method: "POST",
    headers: { "X-Auth-Role": "td", "X-TD-Id": "bob" },
    body: { player1Name: "Bob Speler" },
  });
  assert.equal(bobByTd.status, 201);

  // Vorige TD (alice) heeft via Bearer/X-TD-Id geen TD-rechten meer
  const aliceDetail = await reqJson(transferDo, "/detail", {
    headers: { "X-Auth-Role": "td", "X-TD-Id": "alice" },
  });
  assert.equal(aliceDetail.status, 200);
  assert.equal(aliceDetail.data.meta, undefined);

  const aliceUpdate = await reqJson(transferDo, "/update", {
    method: "PATCH",
    headers: { "X-Auth-Role": "td", "X-TD-Id": "alice" },
    body: { title: "Niet toegestaan" },
  });
  assert.equal(aliceUpdate.status, 401);

  // Andere TD (carol) heeft geen TD-rechten
  const carolUpdate = await reqJson(transferDo, "/update", {
    method: "PATCH",
    headers: { "X-Auth-Role": "td", "X-TD-Id": "carol" },
    body: { title: "Ook niet toegestaan" },
  });
  assert.equal(carolUpdate.status, 401);

  // Registry: opslaan met tdId en checken dat publieke GET geen tdId lekt
  const superReg = new registryMod.TournamentRegistryDO(
    { storage: createMockStorage() },
    {}
  );
  const putRegRes = await reqJson(superReg, "/tournaments/t-transfer-1", {
    method: "PUT",
    body: {
      summary: transferCreate.data.tournament,
      tdId: "alice",
    },
  });
  assert.equal(putRegRes.status, 200);

  // Normale sync zonder tdId behoudt bestaande tdId
  const putRegKeepRes = await reqJson(superReg, "/tournaments/t-transfer-1", {
    method: "PUT",
    body: {
      summary: transferOk.data.tournament,
    },
  });
  assert.equal(putRegKeepRes.status, 200);

  // Publieke lijst bevat geen tdId
  const pubRegList = await reqJson(superReg, "/tournaments");
  assert.equal(pubRegList.status, 200);
  assert.equal(pubRegList.data.tournaments[0].tdId, undefined);

  // Superadmin lijst zonder header -> 401
  const superListUnauth = await reqJson(superReg, "/superadmin/tournaments");
  assert.equal(superListUnauth.status, 401);

  // Superadmin lijst met header -> geeft id, title, dateIso, status, tdId
  const superListRes = await reqJson(superReg, "/superadmin/tournaments", {
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(superListRes.status, 200);
  assert.equal(superListRes.data.ok, true);
  assert.deepEqual(superListRes.data.tournaments, [
    {
      id: "t-transfer-1",
      title: "Overdracht Toernooi",
      dateIso: "2026-12-31",
      status: "OPEN",
      tdId: "alice",
    },
  ]);

  // Update tdId via PUT (zoals /transfer sync doet)
  await reqJson(superReg, "/tournaments/t-transfer-1", {
    method: "PUT",
    body: {
      summary: transferOk.data.tournament,
      tdId: "bob",
    },
  });
  const superListAfter = await reqJson(superReg, "/superadmin/tournaments", {
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(superListAfter.data.tournaments[0].tdId, "bob");

  // Optionele tdDisplayName (leeg of ontbrekend) krijgt fallback "Wedstrijdleider"
  const emptyTdNameDo = new tournamentMod.TournamentDO(
    { storage: createMockStorage() },
    { FINISHED_RETENTION_DAYS: "30", MAX_OPEN_RETENTION_DAYS: "90" }
  );
  const emptyTdNameRes = await reqJson(emptyTdNameDo, "/create", {
    method: "POST",
    body: {
      id: "t-empty-td-name",
      title: "Hoera 2027",
      dateIso: "2027-01-01T18:30:00.000Z",
      scoringFormat: "MP",
      rounds: 4,
      boardsPerRound: 4,
      maxPairs: 8,
      admissionMode: "OPEN",
      tdDisplayName: "",
    },
  });
  assert.equal(emptyTdNameRes.status, 200);
  assert.equal(emptyTdNameRes.data.tournament.tdDisplayName, "Wedstrijdleider");

  const missingTdNameDo = new tournamentMod.TournamentDO(
    { storage: createMockStorage() },
    { FINISHED_RETENTION_DAYS: "30", MAX_OPEN_RETENTION_DAYS: "90" }
  );
  const missingTdNameRes = await reqJson(missingTdNameDo, "/create", {
    method: "POST",
    body: {
      id: "t-missing-td-name",
      title: "Zonder naam",
      dateIso: "2027-01-01T18:30:00.000Z",
      scoringFormat: "MP",
      rounds: 4,
      boardsPerRound: 4,
    },
  });
  assert.equal(missingTdNameRes.status, 200);
  assert.equal(
    missingTdNameRes.data.tournament.tdDisplayName,
    "Wedstrijdleider"
  );

  // =========================================================================
  // Superadmin: handmatig toernooi verwijderen (DELETE /delete op TournamentDO + registry)
  // =========================================================================
  const delStorage = createMockStorage();
  const delDo = new tournamentMod.TournamentDO(
    { storage: delStorage },
    { FINISHED_RETENTION_DAYS: "30", MAX_OPEN_RETENTION_DAYS: "90" }
  );
  const delCreate = await reqJson(delDo, "/create", {
    method: "POST",
    body: {
      id: "t-del-1",
      title: "Te Verwijderen Toernooi",
      dateIso: "2027-02-01T19:00:00.000Z",
      scoringFormat: "MP",
      rounds: 2,
      boardsPerRound: 2,
      tdId: "alice",
    },
  });
  assert.equal(delCreate.status, 200);
  const delTdToken = delCreate.data.tdToken;

  // Voeg movement toe zodat tableIds geretourneerd worden
  const delMove = await reqJson(delDo, "/movement", {
    method: "PUT",
    headers: { "X-TD-Token": delTdToken },
    body: {
      type: "CUSTOM_JSON",
      name: "Mini",
      totalPairs: 4,
      isOdd: false,
      rounds: 1,
      boardsPerRound: 2,
      assignments: [
        { round: 1, tableId: "T1", nsPairId: "1", ewPairId: "2", boardGroup: 1 },
        { round: 1, tableId: "T2", nsPairId: "3", ewPairId: "4", boardGroup: 2 },
      ],
    },
  });
  assert.equal(delMove.status, 200);

  // Niet-superadmin (geen header, tdk_ token, of gewone TD-login) krijgt 403
  const delNoAuth = await reqJson(delDo, "/delete", { method: "DELETE" });
  assert.equal(delNoAuth.status, 403);
  assert.equal(delNoAuth.data.error, "FORBIDDEN");

  const delTdTokenRes = await reqJson(delDo, "/delete", {
    method: "DELETE",
    headers: { "X-TD-Token": delTdToken },
  });
  assert.equal(delTdTokenRes.status, 403);
  assert.equal(delTdTokenRes.data.error, "FORBIDDEN");

  const delTdRoleRes = await reqJson(delDo, "/delete", {
    method: "DELETE",
    headers: { "X-Auth-Role": "td", "X-TD-Id": "alice" },
  });
  assert.equal(delTdRoleRes.status, 403);
  assert.equal(delTdRoleRes.data.error, "FORBIDDEN");

  // Superadmin verwijdert bestaand toernooi -> 200, deleteAll aangeroepen, alarm weg, tableIds meegegeven
  const delOk = await reqJson(delDo, "/delete", {
    method: "DELETE",
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(delOk.status, 200);
  assert.equal(delOk.data.ok, true);
  assert.equal(delOk.data.deletedTournamentId, "t-del-1");
  assert.deepEqual(delOk.data.tableIds.sort(), ["T1", "T2"]);
  assert.equal(delStorage.getDeleteAllCalls(), 1);
  assert.equal(delStorage.getAlarmValue(), null);

  // Nogmaals verwijderen -> 404
  const delAgain = await reqJson(delDo, "/delete", {
    method: "DELETE",
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(delAgain.status, 404);
  assert.equal(delAgain.data.error, "TOURNAMENT_NOT_FOUND");

  // --- Test 11: runtime/pause en runtime/resume propageren naar TableObject ---
  const pauseCalls = [];
  const pauseEnv = {
    TABLE_OBJECT: {
      idFromName(name) {
        return name;
      },
      get(id) {
        return {
          async fetch(req) {
            const url = new URL(req.url);
            const body = await req.json().catch(() => ({}));
            pauseCalls.push({
              tableDoName: String(id),
              method: req.method,
              pathname: url.pathname,
              internalAdmin: req.headers.get("X-Internal-Admin"),
              authRole: req.headers.get("X-Auth-Role"),
              body,
            });
            return Response.json({ ok: true });
          },
        };
      },
    },
  };
  const pauseStorage = createMockStorage();
  const pauseDo = new tournamentMod.TournamentDO(
    { storage: pauseStorage },
    pauseEnv
  );
  const pauseCreate = await reqJson(pauseDo, "/create", {
    method: "POST",
    body: {
      id: "t-pause-1",
      title: "Pauze Test",
      dateIso: "2027-02-01T19:00:00.000Z",
      scoringFormat: "MP",
      rounds: 1,
      boardsPerRound: 2,
      tdId: "alice",
    },
  });
  assert.equal(pauseCreate.status, 200);
  const pauseTdToken = pauseCreate.data.tdToken;
  const pauseMove = await reqJson(pauseDo, "/movement", {
    method: "PUT",
    headers: { "X-TD-Token": pauseTdToken },
    body: {
      type: "CUSTOM_JSON",
      name: "Mini",
      totalPairs: 4,
      isOdd: false,
      rounds: 1,
      boardsPerRound: 2,
      assignments: [
        { round: 1, tableId: "T1", nsPairId: "1", ewPairId: "2", boardGroup: 1 },
        { round: 1, tableId: "T2", nsPairId: "3", ewPairId: "4", boardGroup: 2 },
      ],
    },
  });
  assert.equal(pauseMove.status, 200);
  const pauseStart = await reqJson(pauseDo, "/rounds/1/advance", {
    method: "POST",
    headers: { "X-TD-Token": pauseTdToken },
  });
  assert.equal(pauseStart.status, 200);

  pauseCalls.length = 0;
  const pauseOneRes = await reqJson(pauseDo, "/runtime/pause", {
    method: "POST",
    headers: { "X-TD-Token": pauseTdToken },
    body: { tableId: "T1", reason: "Arbitrage" },
  });
  assert.equal(pauseOneRes.status, 200);
  assert.equal(pauseCalls.length, 1);
  assert.deepEqual(pauseCalls[0], {
    tableDoName: "t-pause-1-T1",
    method: "POST",
    pathname: "/pause",
    internalAdmin: "1",
    authRole: "superadmin",
    body: { reason: "Arbitrage" },
  });

  pauseCalls.length = 0;
  const resumeOneRes = await reqJson(pauseDo, "/runtime/resume", {
    method: "POST",
    headers: { "X-TD-Token": pauseTdToken },
    body: { tableId: "T1" },
  });
  assert.equal(resumeOneRes.status, 200);
  assert.equal(pauseCalls.length, 1);
  assert.deepEqual(pauseCalls[0], {
    tableDoName: "t-pause-1-T1",
    method: "POST",
    pathname: "/resume",
    internalAdmin: "1",
    authRole: "superadmin",
    body: {},
  });

  pauseCalls.length = 0;
  const pauseAllRes = await reqJson(pauseDo, "/runtime/pause", {
    method: "POST",
    headers: { "X-TD-Token": pauseTdToken },
    body: { reason: "Pauze hele zaal" },
  });
  assert.equal(pauseAllRes.status, 200);
  assert.deepEqual(
    pauseCalls.map((c) => c.tableDoName).sort(),
    ["t-pause-1-T1", "t-pause-1-T2"]
  );
  assert.ok(pauseCalls.every((c) => c.pathname === "/pause"));
  assert.ok(pauseCalls.every((c) => c.internalAdmin === "1"));
  assert.ok(pauseCalls.every((c) => c.body.reason === "Pauze hele zaal"));

  pauseCalls.length = 0;
  const resumeAllRes = await reqJson(pauseDo, "/runtime/resume", {
    method: "POST",
    headers: { "X-TD-Token": pauseTdToken },
    body: {},
  });
  assert.equal(resumeAllRes.status, 200);
  assert.deepEqual(
    pauseCalls.map((c) => c.tableDoName).sort(),
    ["t-pause-1-T1", "t-pause-1-T2"]
  );
  assert.ok(pauseCalls.every((c) => c.pathname === "/resume"));
  assert.ok(pauseCalls.every((c) => c.internalAdmin === "1"));

  console.log(
    "Tournament unit tests OK (crypto, privacy, roles, movement/BYE, lifecycle, retention alarm, competitions, by-td, transfer, optional tdDisplayName, superadmin delete, runtime pause/resume)"
  );
} finally {
  await cleanup();
}
