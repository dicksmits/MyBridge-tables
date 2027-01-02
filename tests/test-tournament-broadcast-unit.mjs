// tests/test-tournament-broadcast-unit.mjs
// Draaien met:
//   node tests/test-tournament-broadcast-unit.mjs
// Controleert:
// - POST /tournaments/:id/broadcast weigert lege tekst (400), >280 tekens (400) en ongeldig X-TD-Token (401)
// - POST /tournaments/:id/broadcast levert td_announcement (type: "broadcast") af op alle actieve tafels en bewaart lastAnnouncement + tdAnnouncement in snapshot
// - POST /tournaments/:id/runtime/restart weigert lege message (400 MESSAGE_REQUIRED)
// - POST /tournaments/:id/runtime/restart levert td_announcement (type: "restart") af op alle tafels en reset runtime naar startstand (currentRound: 1, pausedAll: false) met behoud van lastAnnouncement
// - GET /connected-count telt alleen menselijke spelers (role !== "spec")
// - DELETE /tournaments/:id geeft 409 TOURNAMENT_HAS_CONNECTED_PLAYERS tijdens RUNNING met >= 1 verbonden speler, en staat force=1 toe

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

function createMockWebSocket(role, name) {
  const messages = [];
  let attachment = { role, name };
  return {
    messages,
    send(raw) {
      messages.push(JSON.parse(raw));
    },
    close() {},
    deserializeAttachment() {
      return attachment;
    },
    serializeAttachment(att) {
      attachment = att;
    },
    clear() {
      messages.length = 0;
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

  const result = await build({
    entryPoints: [join(rootDir, "src", "index.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    write: false,
    plugins: [stubPlugin],
  });

  const dir = await mkdtemp(join(tmpdir(), "mybridge-broadcast-test-"));
  const outFile = join(dir, "bundle.mjs");
  await writeFile(outFile, result.outputFiles[0].text, "utf8");
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function createEnv(mod) {
  const env = {
    ADMIN_KEY: "test-admin-key",
  };
  const tableSockets = new Map();
  const getSocketsFor = (name) => {
    if (!tableSockets.has(name)) tableSockets.set(name, []);
    return tableSockets.get(name);
  };

  env.TABLE_OBJECT = createNamespace((id) => {
    const storage = createMockStorage();
    const ctx = {
      id: { toString: () => id, name: id },
      storage,
      getWebSockets: () => getSocketsFor(id),
      acceptWebSocket: (ws) => getSocketsFor(id).push(ws),
    };
    const instance = new mod.TableObject(ctx, env);
    return {
      fetch: (req) => instance.fetch(req),
      storage,
      sockets: getSocketsFor(id),
      instance,
    };
  });

  env.TOURNAMENT_REGISTRY_DO = createNamespace((id) => {
    const storage = createMockStorage();
    const ctx = { id: { toString: () => id, name: id }, storage };
    const instance = new mod.TournamentRegistryDO(ctx, env);
    return { fetch: (req) => instance.fetch(req), storage };
  });

  env.TOURNAMENT_DO = createNamespace((id) => {
    const storage = createMockStorage();
    const ctx = { id: { toString: () => id, name: id }, storage };
    const instance = new mod.TournamentDO(ctx, env);
    return { fetch: (req) => instance.fetch(req), storage };
  });

  env.ADMIN_DIRECTORY = createNamespace((id) => {
    const storage = createMockStorage();
    const ctx = { id: { toString: () => id, name: id }, storage };
    const instance = new mod.AdminDirectoryObject(ctx, env);
    return { fetch: (req) => instance.fetch(req), storage };
  });

  return { env, worker: mod.default };
}

async function setupRunningTournament(worker, env) {
  const createRes = await worker.fetch(
    new Request("https://test.local/tournaments", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Key": env.ADMIN_KEY,
      },
      body: JSON.stringify({
        title: "Broadcast Test",
        dateIso: "2027-02-01",
        scoringFormat: "MP",
        rounds: 3,
        boardsPerRound: 2,
        admissionMode: "OPEN",
      }),
    }),
    env
  );
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  const tournamentId = created.tournament.id;
  const tdToken = created.tdToken;

  const reg1 = await (
    await worker.fetch(
      new Request(`https://test.local/tournaments/${tournamentId}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ player1Name: "Alice", player2Name: "Bob" }),
      }),
      env
    )
  ).json();
  const reg2 = await (
    await worker.fetch(
      new Request(`https://test.local/tournaments/${tournamentId}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ player1Name: "Carol", player2Name: "Dave" }),
      }),
      env
    )
  ).json();
  const reg3 = await (
    await worker.fetch(
      new Request(`https://test.local/tournaments/${tournamentId}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ player1Name: "Eve", player2Name: "Frank" }),
      }),
      env
    )
  ).json();
  const reg4 = await (
    await worker.fetch(
      new Request(`https://test.local/tournaments/${tournamentId}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ player1Name: "Grace", player2Name: "Heidi" }),
      }),
      env
    )
  ).json();

  const p1 = reg1.registration.pairId;
  const p2 = reg2.registration.pairId;
  const p3 = reg3.registration.pairId;
  const p4 = reg4.registration.pairId;

  const movRes = await worker.fetch(
    new Request(`https://test.local/tournaments/${tournamentId}/movement`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-TD-Token": tdToken,
      },
      body: JSON.stringify({
        type: "HOWELL",
        name: "Test Howell",
        totalPairs: 4,
        isOdd: false,
        rounds: 3,
        boardsPerRound: 2,
        assignments: [
          { round: 1, tableId: "T1", nsPairId: p1, ewPairId: p2, boardGroup: 1 },
          { round: 1, tableId: "T2", nsPairId: p3, ewPairId: p4, boardGroup: 2 },
          { round: 2, tableId: "T1", nsPairId: p1, ewPairId: p3, boardGroup: 2 },
          { round: 2, tableId: "T2", nsPairId: p4, ewPairId: p2, boardGroup: 1 },
        ],
      }),
    }),
    env
  );
  assert.equal(movRes.status, 200);

  const boardsRes = await worker.fetch(
    new Request(`https://test.local/tournaments/${tournamentId}/boards`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-TD-Token": tdToken,
      },
      body: JSON.stringify({ source: "GENERATED", count: 4 }),
    }),
    env
  );
  assert.equal(boardsRes.status, 200);

  const seatRes = await worker.fetch(
    new Request(`https://test.local/tournaments/${tournamentId}/seating`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-TD-Token": tdToken,
      },
      body: JSON.stringify({
        entries: [
          { pairNumber: 1, pairId: p1 },
          { pairNumber: 2, pairId: p2 },
          { pairNumber: 3, pairId: p3 },
          { pairNumber: 4, pairId: p4 },
        ],
      }),
    }),
    env
  );
  assert.equal(seatRes.status, 200);

  const startRes = await worker.fetch(
    new Request(`https://test.local/tournaments/${tournamentId}/start`, {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
    }),
    env
  );
  assert.equal(startRes.status, 200);

  // Initialiseer beide TableObject instanties
  const t1Name = `${tournamentId}-T1`;
  const t2Name = `${tournamentId}-T2`;
  const t1 = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(t1Name));
  const t2 = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(t2Name));

  for (const [name, tbl] of [
    [t1Name, t1],
    [t2Name, t2],
  ]) {
    const initRes = await tbl.fetch(
      new Request("https://internal/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": env.ADMIN_KEY,
        },
        body: JSON.stringify({
          tableId: name,
          managedByTournament: true,
          tournamentId,
        }),
      })
    );
    assert.equal(initRes.status, 200);
  }

  return { tournamentId, tdToken, t1Name, t2Name, t1, t2 };
}

async function main() {
  const { mod, cleanup } = await loadModules();
  try {
    const { env, worker } = createEnv(mod);
    const { tournamentId, tdToken, t1Name, t2Name, t1, t2 } =
      await setupRunningTournament(worker, env);

    // Verbind sockets op T1 (1 menselijke speler + 1 spectator) en T2 (1 menselijke speler)
    const t1Player = createMockWebSocket("N", "Alice");
    const t1Spec = createMockWebSocket("spec", "Watcher");
    const t2Player = createMockWebSocket("Z", "Eve");
    t1.sockets.push(t1Player, t1Spec);
    t2.sockets.push(t2Player);

    // 1. GET /connected-count telt alleen menselijke spelers (role !== "spec")
    {
      const res = await t1.fetch(new Request("https://internal/connected-count"));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.connectedPlayers, 1);
      assert.deepEqual(data.seats, ["N"]);
    }

    // 2. POST /tournaments/:id/broadcast weigert ongeldig X-TD-Token (401)
    {
      const res = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-TD-Token": "tdk_invalid",
          },
          body: JSON.stringify({ text: "Halloo" }),
        }),
        env
      );
      assert.equal(res.status, 401);
    }

    // 3. POST /tournaments/:id/broadcast weigert lege tekst (400) en >280 tekens (400)
    {
      const emptyRes = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-TD-Token": tdToken,
          },
          body: JSON.stringify({ text: "   " }),
        }),
        env
      );
      assert.equal(emptyRes.status, 400);

      const tooLongRes = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-TD-Token": tdToken,
          },
          body: JSON.stringify({ text: "a".repeat(281) }),
        }),
        env
      );
      assert.equal(tooLongRes.status, 400);
    }

    // 4. POST /tournaments/:id/broadcast levert td_announcement af op alle actieve tafels
    {
      t1Player.clear();
      t1Spec.clear();
      t2Player.clear();
      const longText = "Over 2 minuten wisselen naar ronde 2! " + "x".repeat(220); // ~258 tekens (>240, <=280)
      assert.ok(longText.length > 240 && longText.length <= 280);

      const res = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-TD-Token": tdToken,
          },
          body: JSON.stringify({ text: `${longText}\u0007` }),
        }),
        env
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.announcement.type, "broadcast");
      assert.equal(data.announcement.text, longText);
      assert.deepEqual(data.deliveredTables.sort(), [t1Name, t2Name].sort());

      // Controleer event + snapshot op beide tafels
      for (const sock of [t1Player, t1Spec, t2Player]) {
        const ev = sock.messages.find(
          (m) => m.type === "event" && m.eventType === "td_announcement"
        );
        assert.ok(ev, "td_announcement event ontbreekt");
        assert.equal(ev.payload.type, "broadcast");
        assert.equal(ev.payload.text, longText);

        const snap = sock.messages.find((m) => m.type === "snapshot");
        assert.ok(snap?.tdAnnouncement, "tdAnnouncement ontbreekt in snapshot");
        assert.equal(snap.tdAnnouncement.text, longText);
        assert.equal(snap.tdAnnouncement.type, "broadcast");
      }

      // Controleer lastAnnouncement in TournamentDO runtime
      const detail = await (
        await worker.fetch(
          new Request(`https://test.local/tournaments/${tournamentId}`, {
            headers: { "X-TD-Token": tdToken },
          }),
          env
        )
      ).json();
      assert.equal(detail.runtime.lastAnnouncement.text, longText);
      assert.equal(detail.runtime.lastAnnouncement.type, "broadcast");
    }

    // 4b. DELETE /tournaments/:id/broadcast weigert ongeldig X-TD-Token (401)
    {
      const res = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "DELETE",
          headers: { "X-TD-Token": "tdk_invalid" },
        }),
        env
      );
      assert.equal(res.status, 401);
    }

    // 4c. DELETE /tournaments/:id/broadcast wist lastAnnouncement en stuurt td_announcement_cleared naar alle actieve tafels
    {
      t1Player.clear();
      t1Spec.clear();
      t2Player.clear();

      const res = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "DELETE",
          headers: { "X-TD-Token": tdToken },
        }),
        env
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.deepEqual(data.clearedTables.sort(), [t1Name, t2Name].sort());

      for (const sock of [t1Player, t1Spec, t2Player]) {
        const ev = sock.messages.find(
          (m) => m.type === "event" && m.eventType === "td_announcement_cleared"
        );
        assert.ok(ev, "td_announcement_cleared event ontbreekt");
        assert.deepEqual(ev.payload, {});

        const snap = sock.messages.find((m) => m.type === "snapshot");
        assert.ok(snap, "snapshot ontbreekt");
        assert.equal("tdAnnouncement" in snap, false, "tdAnnouncement moet weggelaten zijn uit snapshot");
      }

      const detail = await (
        await worker.fetch(
          new Request(`https://test.local/tournaments/${tournamentId}`, {
            headers: { "X-TD-Token": tdToken },
          }),
          env
        )
      ).json();
      assert.equal(detail.runtime.lastAnnouncement, undefined);

      // Idempotent: nogmaals wissen zonder actief bericht slaagt gewoon
      const repeatRes = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}/broadcast`, {
          method: "DELETE",
          headers: { "X-TD-Token": tdToken },
        }),
        env
      );
      assert.equal(repeatRes.status, 200);
    }

    // 5. Zet ronde vooruit en pauzeer zodat we restart-reset echt testen
    {
      const advRes = await worker.fetch(
        new Request(
          `https://test.local/tournaments/${tournamentId}/rounds/2/advance`,
          { method: "POST", headers: { "X-TD-Token": tdToken } }
        ),
        env
      );
      assert.equal(advRes.status, 200);
      const pauseRes = await worker.fetch(
        new Request(
          `https://test.local/tournaments/${tournamentId}/runtime/pause`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-TD-Token": tdToken,
            },
            body: JSON.stringify({ reason: "Storing" }),
          }
        ),
        env
      );
      assert.equal(pauseRes.status, 200);
    }

    // 6. POST /tournaments/:id/runtime/restart weigert lege message (400 MESSAGE_REQUIRED)
    {
      const res = await worker.fetch(
        new Request(
          `https://test.local/tournaments/${tournamentId}/runtime/restart`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-TD-Token": tdToken,
            },
            body: JSON.stringify({ message: "   " }),
          }
        ),
        env
      );
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error, "MESSAGE_REQUIRED");
    }

    // 7. POST /tournaments/:id/runtime/restart met geldige message levert td_announcement (restart) en reset runtime
    {
      t1Player.clear();
      t2Player.clear();
      const restartMsg = "Toernooi wordt opnieuw gestart vanwege technische fout.";
      const res = await worker.fetch(
        new Request(
          `https://test.local/tournaments/${tournamentId}/runtime/restart`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-TD-Token": tdToken,
            },
            body: JSON.stringify({ message: restartMsg }),
          }
        ),
        env
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.announcement.type, "restart");
      assert.equal(data.announcement.text, restartMsg);
      assert.equal(data.runtime.currentRound, 1);
      assert.equal(data.runtime.pausedAll, false);
      assert.equal(data.runtime.tables.T1.status, "READY");
      assert.equal(data.runtime.tables.T2.status, "READY");
      assert.equal(data.runtime.lastAnnouncement.text, restartMsg);
      assert.equal(data.runtime.lastAnnouncement.type, "restart");

      for (const sock of [t1Player, t2Player]) {
        const ev = sock.messages.find(
          (m) => m.type === "event" && m.eventType === "td_announcement"
        );
        assert.ok(ev, "restart td_announcement event ontbreekt");
        assert.equal(ev.payload.type, "restart");
        assert.equal(ev.payload.text, restartMsg);
      }
    }

    // 8. DELETE /tournaments/:id geeft 409 TOURNAMENT_HAS_CONNECTED_PLAYERS tijdens RUNNING met >= 1 verbonden speler
    {
      const delRes = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}`, {
          method: "DELETE",
          headers: { "X-Admin-Key": env.ADMIN_KEY },
        }),
        env
      );
      assert.equal(delRes.status, 409);
      const data = await delRes.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, "TOURNAMENT_HAS_CONNECTED_PLAYERS");
      assert.equal(data.connectedPlayers, 2);
    }

    // 9. DELETE /tournaments/:id?force=1 staat superadmin expliciet verwijderen toe
    {
      const forceRes = await worker.fetch(
        new Request(`https://test.local/tournaments/${tournamentId}?force=1`, {
          method: "DELETE",
          headers: { "X-Admin-Key": env.ADMIN_KEY },
        }),
        env
      );
      assert.equal(forceRes.status, 200);
      const data = await forceRes.json();
      assert.equal(data.ok, true);
      assert.equal(data.deletedTournamentId, tournamentId);
    }

    console.log("PASS: alle tournament-broadcast, restart en delete-guard tests geslaagd!");
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
