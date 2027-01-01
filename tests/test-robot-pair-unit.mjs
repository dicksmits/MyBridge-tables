// tests/test-robot-pair-unit.mjs
// Draaien met:
//   node tests/test-robot-pair-unit.mjs
// Controleert:
// - POST /registrations/by-td met isRobot: true weigert niet-TD (401)
// - POST /registrations/by-td met isRobot: true gebruikt standaardnamen "Robot 1" / "Robot 2", forceert APPROVED, zonder joinCode/participantToken/recoveryCode
// - isRobot wordt meegegeven in publieke registratie-/seating-overzichten (TD detail, participant detail, PUT /seating)
// - POST /start en POST /rounds/:round/advance initialiseren rondetafels met robotparen via TABLE_OBJECT /init met { name, isRobot: true, pairId } op beide stoelen van het robotpaar
// - buildDefaultStandings (default-tak en providedStandings-tak) filtert robotparen uit standings
// - GET /competition-export filtert robotparen uit standings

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
  return {
    _map: map,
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
      map.clear();
      alarm = null;
    },
    async setAlarm(t) {
      alarm = t instanceof Date ? t.getTime() : Number(t);
    },
    async getAlarm() {
      return alarm;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
}

async function bundleTournamentDO() {
  const dir = await mkdtemp(join(tmpdir(), "mybridge-robot-pair-test-"));
  const stubPath = join(dir, "cf-workers-stub.mjs");
  const outPath = join(dir, "tournamentDo.mjs");
  await writeFile(stubPath, CLOUDFLARE_WORKERS_STUB, "utf8");
  await build({
    entryPoints: [join(rootDir, "src/tournaments/tournamentDo.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: outPath,
    plugins: [
      {
        name: "cf-workers-stub",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: stubPath }));
        },
      },
    ],
  });
  const mod = await import(pathToFileURL(outPath).href);
  return { TournamentDO: mod.TournamentDO, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function createMockTableNamespace() {
  const initCalls = [];
  return {
    initCalls,
    idFromName(name) {
      return { name };
    },
    get(id) {
      return {
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/init" && req.method === "POST") {
            const body = await req.json();
            initCalls.push({ doName: id.name, body });
            return Response.json({ ok: true, tableId: body.tableId });
          }
          return Response.json({ ok: true });
        },
      };
    },
  };
}

async function run() {
  const { TournamentDO, cleanup } = await bundleTournamentDO();
  try {
    const storage = createMockStorage();
    const tableNs = createMockTableNamespace();
    const tdo = new TournamentDO(
      { storage },
      { TABLE_OBJECT: tableNs, ADMIN_KEY: "test-admin-key" }
    );

    const call = async (path, init = {}) =>
      tdo.fetch(
        new Request(`https://internal${path}`, {
          ...init,
          headers: {
            "Content-Type": "application/json",
            ...(init.headers ?? {}),
          },
        })
      );

    // 1. Maak toernooi aan met joinCode en TD_APPROVAL
    const createRes = await call("/create", {
      method: "POST",
      body: JSON.stringify({
        id: "t-robot-1",
        title: "Clubavond met robotpaar",
        dateIso: "2027-01-01T20:00:00.000Z",
        scoringFormat: "MP",
        rounds: 2,
        boardsPerRound: 4,
        admissionMode: "TD_APPROVAL",
        joinCode: "GEHEIM",
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    const tdToken = created.tdToken;
    const tdHeaders = { "X-TD-Token": tdToken };

    // 2. Menselijke paren registreren (met joinCode) en goedkeuren
    const regHuman = async (p1, p2) => {
      const res = await call("/register", {
        method: "POST",
        body: JSON.stringify({ player1Name: p1, player2Name: p2, joinCode: "GEHEIM" }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      const approveRes = await call(`/registrations/${encodeURIComponent(data.registration.pairId)}`, {
        method: "PATCH",
        headers: tdHeaders,
        body: JSON.stringify({ status: "APPROVED" }),
      });
      assert.equal(approveRes.status, 200);
      return data;
    };

    const h1 = await regHuman("Anna", "Ben");
    const h2 = await regHuman("Clara", "Daan");
    const h3 = await regHuman("Eva", "Freek");

    // 3. Robotpaar aanmaken door niet-TD -> 401
    const unauthBotRes = await call("/registrations/by-td", {
      method: "POST",
      body: JSON.stringify({ isRobot: true }),
    });
    assert.equal(unauthBotRes.status, 401);

    // 4. Robotpaar aanmaken door TD met lege namen -> standaardnamen, APPROVED, geen tokens
    const botRes = await call("/registrations/by-td", {
      method: "POST",
      headers: tdHeaders,
      body: JSON.stringify({ isRobot: true, status: "PENDING" }),
    });
    assert.equal(botRes.status, 201);
    const botData = await botRes.json();
    assert.equal(botData.ok, true);
    assert.equal(botData.registration.isRobot, true);
    assert.equal(botData.registration.status, "APPROVED");
    assert.equal(botData.registration.player1Name, "Robot 1");
    assert.equal(botData.registration.player2Name, "Robot 2");
    assert.equal(botData.participantToken, undefined);
    assert.equal(botData.recoveryCode, undefined);
    const botPairId = botData.registration.pairId;

    // 5. Movement en seating instellen
    const movRes = await call("/movement", {
      method: "PUT",
      headers: tdHeaders,
      body: JSON.stringify({
        type: "HOWELL",
        name: "Test 4 paren",
        totalPairs: 4,
        isOdd: false,
        rounds: 2,
        boardsPerRound: 4,
        assignments: [
          { round: 1, tableId: "T1", nsPairId: "1", ewPairId: "2", boardGroup: 1 },
          { round: 1, tableId: "T2", nsPairId: "3", ewPairId: "4", boardGroup: 2 },
          { round: 2, tableId: "T1", nsPairId: "4", ewPairId: "1", boardGroup: 1 },
          { round: 2, tableId: "T2", nsPairId: "2", ewPairId: "3", boardGroup: 2 },
        ],
      }),
    });
    assert.equal(movRes.status, 200);

    const boardsRes = await call("/boards", {
      method: "PUT",
      headers: tdHeaders,
      body: JSON.stringify({ source: "GENERATED", count: 8 }),
    });
    assert.equal(boardsRes.status, 200);

    const seatingRes = await call("/seating", {
      method: "PUT",
      headers: tdHeaders,
      body: JSON.stringify({
        entries: [
          { pairNumber: 1, pairId: h1.registration.pairId },
          { pairNumber: 2, pairId: h2.registration.pairId },
          { pairNumber: 3, pairId: h3.registration.pairId },
          { pairNumber: 4, pairId: botPairId },
        ],
      }),
    });
    assert.equal(seatingRes.status, 200);
    const seatingData = await seatingRes.json();
    assert.equal(seatingData.pairSeating.find((s) => s.pairId === botPairId)?.isRobot, true);
    assert.equal(seatingData.pairSeating.find((s) => s.pairId === h1.registration.pairId)?.isRobot, undefined);

    // 6. Publieke registratie-/seating-overzichten bevatten isRobot
    const tdDetailRes = await call("/detail", { headers: tdHeaders });
    assert.equal(tdDetailRes.status, 200);
    const tdDetail = await tdDetailRes.json();
    assert.equal(tdDetail.registrations.find((r) => r.pairId === botPairId)?.isRobot, true);
    assert.equal(tdDetail.registrations.find((r) => r.pairId === h1.registration.pairId)?.isRobot, undefined);
    assert.equal(tdDetail.pairSeating.find((s) => s.pairId === botPairId)?.isRobot, true);

    const pDetailRes = await call("/detail", {
      headers: { "X-Participant-Token": h1.participantToken },
    });
    assert.equal(pDetailRes.status, 200);
    const pDetail = await pDetailRes.json();
    assert.equal(pDetail.approvedRegistrations.find((r) => r.pairId === botPairId)?.isRobot, true);
    assert.equal(pDetail.approvedRegistrations.find((r) => r.pairId === h1.registration.pairId)?.isRobot, undefined);

    // 7. Start toernooi (ronde 1): alleen T2 heeft robotpaar (op EW = O/W)
    const startRes = await call("/start", { method: "POST", headers: tdHeaders });
    assert.equal(startRes.status, 200);
    assert.equal(tableNs.initCalls.length, 1);
    assert.equal(tableNs.initCalls[0].doName, "t-robot-1-T2");
    assert.deepEqual(tableNs.initCalls[0].body.seats, {
      N: { name: "Eva", isRobot: false, pairId: h3.registration.pairId },
      Z: { name: "Freek", isRobot: false, pairId: h3.registration.pairId },
      O: { name: "Robot 1", isRobot: true, pairId: botPairId },
      W: { name: "Robot 2", isRobot: true, pairId: botPairId },
    });

    // 8. Ronde 2 advance: alleen T1 heeft robotpaar (op NS = N/Z)
    tableNs.initCalls.length = 0;
    const advRes = await call("/rounds/2/advance", { method: "POST", headers: tdHeaders });
    assert.equal(advRes.status, 200);
    assert.equal(tableNs.initCalls.length, 1);
    assert.equal(tableNs.initCalls[0].doName, "t-robot-1-T1");
    assert.deepEqual(tableNs.initCalls[0].body.seats, {
      N: { name: "Robot 1", isRobot: true, pairId: botPairId },
      Z: { name: "Robot 2", isRobot: true, pairId: botPairId },
      O: { name: "Anna", isRobot: false, pairId: h1.registration.pairId },
      W: { name: "Ben", isRobot: false, pairId: h1.registration.pairId },
    });

    // 9. Finalize (default-tak): robotpaar mag niet in standings staan
    const finDefaultRes = await call("/finalize", {
      method: "POST",
      headers: tdHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(finDefaultRes.status, 200);
    const finDefault = await finDefaultRes.json();
    assert.equal(finDefault.results.standings.length, 3);
    assert.equal(finDefault.results.standings.some((s) => s.pairId === botPairId), false);

    // 10. Finalize (providedStandings-tak): robotpaar mag niet in standings staan
    const finProvidedRes = await call("/finalize", {
      method: "POST",
      headers: tdHeaders,
      body: JSON.stringify({
        standings: [
          { pairId: botPairId, pairNumber: 4, totalScore: 999, percentage: 95 },
          { pairId: h1.registration.pairId, pairNumber: 1, totalScore: 100, percentage: 60 },
          { pairId: h2.registration.pairId, pairNumber: 2, totalScore: 80, percentage: 50 },
          { pairId: h3.registration.pairId, pairNumber: 3, totalScore: 60, percentage: 40 },
        ],
      }),
    });
    assert.equal(finProvidedRes.status, 200);
    const finProvided = await finProvidedRes.json();
    assert.equal(finProvided.results.standings.length, 3);
    assert.equal(finProvided.results.standings.some((s) => s.pairId === botPairId), false);
    assert.deepEqual(
      finProvided.results.standings.map((s) => ({ pairId: s.pairId, rank: s.rank })),
      [
        { pairId: h1.registration.pairId, rank: 1 },
        { pairId: h2.registration.pairId, rank: 2 },
        { pairId: h3.registration.pairId, rank: 3 },
      ]
    );

    // 11. Competition export filtert robotpaar ook uit eventueel legacy opgeslagen results
    const existingResults = await storage.get("results");
    await storage.put("results", {
      ...existingResults,
      standings: [
        { pairId: botPairId, pairNumber: 4, player1Name: "Robot 1", player2Name: "Robot 2", totalScore: 999, percentage: 99, rank: 1 },
        ...existingResults.standings,
      ],
    });
    const exportRes = await call("/competition-export", {
      method: "GET",
      headers: { "X-Internal-Admin": "1" },
    });
    assert.equal(exportRes.status, 200);
    const exportData = await exportRes.json();
    assert.equal(exportData.results.standings.length, 3);
    assert.equal(exportData.results.standings.some((s) => s.pairId === botPairId), false);

    console.log("PASS: alle robotpaar-unit tests geslaagd!");
  } finally {
    await cleanup();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
