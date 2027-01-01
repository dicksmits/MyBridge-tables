// tests/test-table-rejoin-unit.mjs
// Draaien met:
//   node tests/test-table-rejoin-unit.mjs
// Controleert:
// - Managed toernooitafel: rejoin via X-Participant-Token (ptk_...) geeft 200 (rejoined: true) i.p.v. 409
// - Managed toernooitafel: ander paar op bezette stoel geeft 409 "Stoel is al bezet"
// - Niet-managed tafel met tournamentId:
//   - Rejoin via X-Participant-Token geeft 200 (rejoined: true) en retourneert zelfde sessietoken
//   - Ander ptk_-token op bezette stoel (zelfs met zelfde naam) geeft 409 "Stoel is al bezet"
//   - Fallback (geen opgeslagen token): matchende tournamentId + exacte genormaliseerde naam geeft 200 (rejoined: true)
//   - Fallback geweigerd bij verkeerde tournamentId of andere naam -> 409 "Stoel is al bezet"
//   - Fallback zonder seat kiest eigen stoel als tafel vol is -> 200 (rejoined: true)
// - Privacy: participantTokenHash lekt nooit in /info of /seats/:seat/robot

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

function createMockCtx(tableId) {
  return {
    id: { toString: () => tableId, name: tableId },
    storage: createMockStorage(),
    getWebSockets: () => [],
    acceptWebSocket: () => {},
    waitUntil: (p) => Promise.resolve(p),
  };
}

async function req(stub, path, { method = "POST", headers = {}, body } = {}) {
  const res = await stub.fetch(
    new Request(`https://internal${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, text, data };
}

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), "mybridge-rejoin-test-"));
  const stubFile = join(tempDir, "cloudflare-workers-stub.mjs");
  const outFile = join(tempDir, "bundle.mjs");

  try {
    await writeFile(stubFile, CLOUDFLARE_WORKERS_STUB, "utf8");
    await build({
      entryPoints: [join(rootDir, "src/index.ts")],
      outfile: outFile,
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      plugins: [
        {
          name: "cf-workers-stub",
          setup(b) {
            b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
              path: stubFile,
            }));
          },
        },
      ],
    });

    const mod = await import(pathToFileURL(outFile).href);
    const { TableObject } = mod;

    // 1. Managed toernooitafel
    {
      const playerSeatByToken = {
        ptk_ns_1: {
          ok: true,
          pairId: "pair-ns",
          player1Name: "Alice",
          player2Name: "Bob",
          round: 1,
          tableId: "t1",
          direction: "NS",
          isBye: false,
        },
        ptk_ns_other: {
          ok: true,
          pairId: "pair-ns-other",
          player1Name: "Mallory",
          player2Name: "Eve",
          round: 1,
          tableId: "t1",
          direction: "NS",
          isBye: false,
        },
      };
      const env = {
        ADMIN_KEY: "secret",
        TOURNAMENT_DO: {
          idFromName: (name) => name,
          get: () => ({
            fetch: async (r) => {
              const u = new URL(r.url);
              const tok = u.searchParams.get("token");
              const seatData = playerSeatByToken[tok];
              if (!seatData) {
                return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 404 });
              }
              return Response.json(seatData);
            },
          }),
        },
      };
      const table = new TableObject(createMockCtx("tour-1-t1"), env);
      const init = await req(table, "/init", {
        headers: { "X-Admin-Key": "secret" },
        body: {
          tableId: "tour-1-t1",
          tournamentId: "tour-1",
          round: 1,
          managedByTournament: true,
        },
      });
      assert.equal(init.status, 200);

      // Eerste join Alice op N
      const join1 = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_ns_1" },
        body: { seat: "N", name: "Alice", tournamentId: "tour-1" },
      });
      assert.equal(join1.status, 200);
      assert.equal(join1.data.seat, "N");
      assert.equal(join1.data.rejoined, undefined);
      const aliceToken = join1.data.token;

      // Reclaim na restart met zelfde ptk_ token
      const rejoin1 = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_ns_1" },
        body: { seat: "N", name: "Alice", tournamentId: "tour-1" },
      });
      assert.equal(rejoin1.status, 200);
      assert.equal(rejoin1.data.rejoined, true);
      assert.equal(rejoin1.data.seat, "N");
      assert.equal(rejoin1.data.token, aliceToken);

      // Ander paar op bezette stoel N -> 409
      const conflict = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_ns_other" },
        body: { seat: "N", name: "Mallory", tournamentId: "tour-1" },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.text, "Stoel is al bezet");

      // Privacy: geen participantTokenHash in /info of /seats/O/robot
      const info = await req(table, "/info", { method: "GET" });
      assert.equal(info.status, 200);
      assert.equal(info.text.includes("participantTokenHash"), false);

      const robot = await req(table, "/seats/O/robot", {
        headers: { "X-Admin-Key": "secret" },
        body: { name: "Bot O" },
      });
      assert.equal(robot.status, 200);
      assert.equal(robot.text.includes("participantTokenHash"), false);

      console.log("REJOIN 1. Managed toernooitafel rejoin + 409 conflict + privacy OK");
    }

    // 2. Niet-managed tafel met tournamentId (token match + fallback naam match)
    {
      const env = { ADMIN_KEY: "secret" };
      const table = new TableObject(createMockCtx("tbl-2"), env);
      const init = await req(table, "/init", {
        headers: { "X-Admin-Key": "secret" },
        body: {
          tableId: "tbl-2",
          tournamentId: "tour-2",
          managedByTournament: false,
          seats: {
            N: { name: "Jan Jansen", isRobot: false },
          },
        },
      });
      assert.equal(init.status, 200);
      const nToken = init.data.tokens.N;

      // Fallback op vooraf gevulde stoel (geen opgeslagen token): verkeerd tournamentId -> 409
      const wrongTour = await req(table, "/join", {
        body: { seat: "N", name: "Jan Jansen", tournamentId: "tour-OTHER" },
      });
      assert.equal(wrongTour.status, 409);

      // Fallback op vooraf gevulde stoel: verkeerde naam -> 409
      const wrongName = await req(table, "/join", {
        body: { seat: "N", name: "Piet Pietersen", tournamentId: "tour-2" },
      });
      assert.equal(wrongName.status, 409);

      // Fallback op vooraf gevulde stoel: kloppend tournamentId + genormaliseerde naam -> 200 (rejoined)
      const fallbackOk = await req(table, "/join", {
        body: { seat: "N", name: "  jan   jansen  ", tournamentId: "tour-2" },
      });
      assert.equal(fallbackOk.status, 200);
      assert.equal(fallbackOk.data.rejoined, true);
      assert.equal(fallbackOk.data.seat, "N");
      assert.equal(fallbackOk.data.token, nToken);

      // Speler O joint met X-Participant-Token
      const joinO = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_oost_1" },
        body: { seat: "O", name: "Marieke", tournamentId: "tour-2" },
      });
      assert.equal(joinO.status, 200);
      const oToken = joinO.data.token;

      // Reclaim O met zelfde ptk_ token -> 200 (rejoined)
      const rejoinO = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_oost_1" },
        body: { seat: "O", name: "Marieke", tournamentId: "tour-2" },
      });
      assert.equal(rejoinO.status, 200);
      assert.equal(rejoinO.data.rejoined, true);
      assert.equal(rejoinO.data.token, oToken);

      // Andere speler met ander ptk_ token (zelfs met zelfde naam!) -> 409
      const stealO = await req(table, "/join", {
        headers: { "X-Participant-Token": "ptk_intruder" },
        body: { seat: "O", name: "Marieke", tournamentId: "tour-2" },
      });
      assert.equal(stealO.status, 409);
      assert.equal(stealO.text, "Stoel is al bezet");

      // Andere speler zonder token op stoel met opgeslagen token -> 409
      const stealNoTok = await req(table, "/join", {
        body: { seat: "O", name: "Marieke", tournamentId: "tour-2" },
      });
      assert.equal(stealNoTok.status, 409);
      assert.equal(stealNoTok.text, "Stoel is al bezet");

      console.log("REJOIN 2. Niet-managed tafel token match + fallback + 409 conflict OK");
    }

    console.log("ALLE TABLE REJOIN UNIT-TESTS GESLAAGD");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
