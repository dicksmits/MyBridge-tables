// tests/test-competitions-unit.mjs
// Draaien met:
//   node tests/test-competitions-unit.mjs
// Controleert:
// - POST /competitions & PATCH /competitions/:id met optionele competitieregels en validatie
// - pairKey-resolutie: gesorteerde paren (Anna/Bram == Bram/Anna) en teams (driemanschappen)
// - eindstandberekening (MP): minSessionsForRanking, missedSessionPercentage, qualified en rank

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
  return {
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
  };
}

async function bundleModule(entryPath, tmpDir, name) {
  const stubPath = join(tmpDir, "cf-workers-stub.mjs");
  const outPath = join(tmpDir, `${name}.mjs`);
  await writeFile(stubPath, CLOUDFLARE_WORKERS_STUB, "utf8");

  await build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    plugins: [
      {
        name: "stub-cf-workers",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: stubPath,
          }));
        },
      },
    ],
  });

  return import(pathToFileURL(outPath).href);
}

async function reqJson(target, path, opts = {}) {
  const headers = new Headers(opts.headers ?? {});
  let body;
  if (opts.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.body);
  }
  const res = await target.fetch(
    new Request(`https://internal${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
    })
  );
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function run() {
  const tmpDir = await mkdtemp(join(tmpdir(), "mybridge-comp-test-"));
  try {
    const registryMod = await bundleModule(
      join(rootDir, "src/tournaments/registryDo.ts"),
      tmpDir,
      "registryDo"
    );
    const compMod = await bundleModule(
      join(rootDir, "src/tournaments/competition.ts"),
      tmpDir,
      "competition"
    );

    const { computeCompetitionStandings } = compMod;
    const registryDo = new registryMod.TournamentRegistryDO(
      { storage: createMockStorage() },
      {}
    );

    // === 1. POST /competitions validatie & opslag ===
    const badMin = await reqJson(registryDo, "/competitions", {
      method: "POST",
      headers: { "X-Internal-Admin": "1" },
      body: {
        id: "bad-1",
        name: "Bad Min",
        scoringFormat: "MP",
        minSessionsForRanking: 0,
      },
    });
    assert.equal(badMin.status, 400);

    const badMinFloat = await reqJson(registryDo, "/competitions", {
      method: "POST",
      headers: { "X-Internal-Admin": "1" },
      body: {
        id: "bad-2",
        name: "Bad Min Float",
        scoringFormat: "MP",
        minSessionsForRanking: 2.5,
      },
    });
    assert.equal(badMinFloat.status, 400);

    const badPct = await reqJson(registryDo, "/competitions", {
      method: "POST",
      headers: { "X-Internal-Admin": "1" },
      body: {
        id: "bad-3",
        name: "Bad Pct",
        scoringFormat: "MP",
        missedSessionPercentage: 101,
      },
    });
    assert.equal(badPct.status, 400);

    const badTeam = await reqJson(registryDo, "/competitions", {
      method: "POST",
      headers: { "X-Internal-Admin": "1" },
      body: {
        id: "bad-4",
        name: "Bad Team",
        scoringFormat: "MP",
        teams: [{ id: "t1", label: "Solo", members: ["Anna"] }],
      },
    });
    assert.equal(badTeam.status, 400);

    const createRes = await reqJson(registryDo, "/competitions", {
      method: "POST",
      headers: { "X-Internal-Admin": "1" },
      body: {
        id: "comp-rules",
        name: "Clubcompetitie",
        scoringFormat: "MP",
        minSessionsForRanking: 3,
        missedSessionPercentage: 45,
        teams: [
          {
            id: "abc",
            label: "Team ABC",
            members: ["Anna", "Bram", "Clara"],
          },
        ],
      },
    });
    assert.equal(createRes.status, 200);
    const tdToken = createRes.data.tdToken;
    assert.equal(createRes.data.competition.minSessionsForRanking, 3);
    assert.equal(createRes.data.competition.missedSessionPercentage, 45);
    assert.deepEqual(createRes.data.competition.teams, [
      { id: "abc", label: "Team ABC", members: ["Anna", "Bram", "Clara"] },
    ]);

    // === 2. PATCH /competitions/:id autorisatie, update & clear ===
    const unauthPatch = await reqJson(registryDo, "/competitions/comp-rules", {
      method: "PATCH",
      body: { minSessionsForRanking: 4 },
    });
    assert.equal(unauthPatch.status, 401);

    const patchRes = await reqJson(registryDo, "/competitions/comp-rules", {
      method: "PATCH",
      headers: { "X-TD-Token": tdToken },
      body: {
        minSessionsForRanking: 2,
        missedSessionPercentage: 40,
        teams: [
          { id: "xyz", label: "Driemanschap XYZ", members: ["X", "Y", "Z"] },
        ],
      },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.competition.minSessionsForRanking, 2);
    assert.equal(patchRes.data.competition.missedSessionPercentage, 40);
    assert.equal(patchRes.data.competition.teams[0].id, "xyz");

    const clearRes = await reqJson(registryDo, "/competitions/comp-rules", {
      method: "PATCH",
      headers: { "X-TD-Token": tdToken },
      body: { missedSessionPercentage: null, teams: null },
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.data.competition.missedSessionPercentage, undefined);
    assert.equal(clearRes.data.competition.teams, undefined);

    // === 3. Anna / Bram + Bram / Anna -> 1 paar (tournamentsPlayed: 2) ===
    const swappedStandings = computeCompetitionStandings(
      { scoringFormat: "MP" },
      [
        {
          standings: [
            {
              pairId: "p1",
              player1Name: "Anna",
              player2Name: "Bram",
              totalScore: 100,
              percentage: 60,
            },
          ],
        },
        {
          standings: [
            {
              pairId: "p2",
              player1Name: "Bram",
              player2Name: "Anna",
              totalScore: 120,
              percentage: 50,
            },
          ],
        },
      ]
    );
    assert.equal(swappedStandings.length, 1);
    assert.equal(swappedStandings[0].pairKey, "anna|bram");
    assert.equal(swappedStandings[0].tournamentsPlayed, 2);
    assert.equal(swappedStandings[0].averagePercentage, 55);
    assert.equal(swappedStandings[0].qualified, true);
    assert.equal(swappedStandings[0].rank, 1);

    // === 4. Team ["Anna", "Bram", "Clara"] met Anna/Bram, Anna/Clara, Bram/Clara -> 1 team ===
    const teamStandings = computeCompetitionStandings(
      {
        scoringFormat: "MP",
        teams: [
          {
            id: "trio",
            label: "Driemanschap ABC",
            members: ["Anna", "Bram", "Clara"],
          },
        ],
      },
      [
        {
          standings: [
            {
              pairId: "p1",
              player1Name: "Anna",
              player2Name: "Bram",
              totalScore: 10,
              percentage: 60,
            },
          ],
        },
        {
          standings: [
            {
              pairId: "p2",
              player1Name: "Anna",
              player2Name: "Clara",
              totalScore: 20,
              percentage: 54,
            },
          ],
        },
        {
          standings: [
            {
              pairId: "p3",
              player1Name: "Bram",
              player2Name: "Clara",
              totalScore: 30,
              percentage: 51,
            },
          ],
        },
      ]
    );
    assert.equal(teamStandings.length, 1);
    assert.equal(teamStandings[0].pairKey, "team:trio");
    assert.equal(teamStandings[0].player1Name, "Driemanschap ABC");
    assert.equal(teamStandings[0].player2Name, undefined);
    assert.equal(teamStandings[0].tournamentsPlayed, 3);
    assert.equal(teamStandings[0].averagePercentage, 55);
    assert.equal(teamStandings[0].rank, 1);

    // === 5. 4 zittingen met minSessionsForRanking: 3, missedSessionPercentage: 45 ===
    // Paar A speelt 4 avonden: 50, 50, 50, 50 -> 50.00 (rank 1)
    // Paar B speelt 3 avonden: 60, 50, 40 -> sum=150 -> (150 + 45) / 4 = 48.75 (rank 2)
    // Paar C speelt 2 avonden: 70, 70 -> qualified: false, rank: null, avg 70.00 (onderaan)
    const rulesStandings = computeCompetitionStandings(
      {
        scoringFormat: "MP",
        minSessionsForRanking: 3,
        missedSessionPercentage: 45,
      },
      [
        {
          standings: [
            { pairId: "a", player1Name: "A1", player2Name: "A2", totalScore: 1, percentage: 50 },
            { pairId: "b", player1Name: "B1", player2Name: "B2", totalScore: 1, percentage: 60 },
            { pairId: "c", player1Name: "C1", player2Name: "C2", totalScore: 1, percentage: 70 },
          ],
        },
        {
          standings: [
            { pairId: "a", player1Name: "A1", player2Name: "A2", totalScore: 1, percentage: 50 },
            { pairId: "b", player1Name: "B1", player2Name: "B2", totalScore: 1, percentage: 50 },
            { pairId: "c", player1Name: "C1", player2Name: "C2", totalScore: 1, percentage: 70 },
          ],
        },
        {
          standings: [
            { pairId: "a", player1Name: "A1", player2Name: "A2", totalScore: 1, percentage: 50 },
            { pairId: "b", player1Name: "B1", player2Name: "B2", totalScore: 1, percentage: 40 },
          ],
        },
        {
          standings: [
            { pairId: "a", player1Name: "A1", player2Name: "A2", totalScore: 1, percentage: 50 },
          ],
        },
      ]
    );

    assert.equal(rulesStandings.length, 3);
    assert.deepEqual(
      rulesStandings.map((r) => ({
        pairKey: r.pairKey,
        tournamentsPlayed: r.tournamentsPlayed,
        averagePercentage: r.averagePercentage,
        qualified: r.qualified,
        rank: r.rank,
      })),
      [
        {
          pairKey: "a1|a2",
          tournamentsPlayed: 4,
          averagePercentage: 50,
          qualified: true,
          rank: 1,
        },
        {
          pairKey: "b1|b2",
          tournamentsPlayed: 3,
          averagePercentage: 48.75,
          qualified: true,
          rank: 2,
        },
        {
          pairKey: "c1|c2",
          tournamentsPlayed: 2,
          averagePercentage: 70,
          qualified: false,
          rank: null,
        },
      ]
    );

    console.log(
      "Competition unit tests OK (rules validation, PATCH, sorted pairKey, teams, minSessionsForRanking, missedSessionPercentage)"
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
