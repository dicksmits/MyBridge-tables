// tests/test-integrity-signals-unit.mjs
// Draaien met:
//   node tests/test-integrity-signals-unit.mjs
// Controleert:
// - POST /integrity-signal vereist geldig goedgekeurd X-Participant-Token (ptk_...)
// - Validatie van body (type, deviceId/deviceSignature vereist bij "device")
// - Detectie van SAME_BROWSER (high) bij gelijke deviceId tussen twee verschillende spelers (geen dubbele SIMILAR_DEVICE)
// - Detectie van SIMILAR_DEVICE (low) bij alleen gelijke deviceSignature tussen twee verschillende spelers
// - Zelfde speler met zelfde deviceId triggert geen alert
// - Detectie van FOCUS_LOSS (low) met awayCount/awayMs
// - Deduplicatie zodat integrityAlerts[] rustig blijft (count loopt op)
// - Privacy: POST /integrity-signal lekt geen alerts; GET /detail toont integrityAlerts alleen aan TD (nooit publiek of deelnemer)
// - Verwijderen van toernooi wist ook KEY_INTEGRITY storage

import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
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

const tmpDir = await mkdtemp(join(tmpdir(), "mybridge-integrity-test-"));
const outFile = join(tmpDir, "tournamentDo.mjs");

try {
  await build({
    entryPoints: [join(rootDir, "src/tournaments/tournamentDo.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: outFile,
    plugins: [
      {
        name: "cf-workers-stub",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cf-workers-stub",
            namespace: "stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: CLOUDFLARE_WORKERS_STUB,
            loader: "js",
          }));
        },
      },
    ],
  });

  const { TournamentDO } = await import(pathToFileURL(outFile).href);
  const storage = createMockStorage();
  const ctx = {
    storage,
    waitUntil(p) {
      Promise.resolve(p).catch(() => {});
    },
  };
  const env = { ADMIN_KEY: "test-admin-key" };
  const doInst = new TournamentDO(ctx, env);

  async function req(path, { method = "GET", headers = {}, body } = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return doInst.fetch(new Request(`https://internal${path}`, init));
  }

  // 1. Maak toernooi aan
  const createRes = await req("/create", {
    method: "POST",
    body: {
      id: "t-int-1",
      title: "Integrity Test",
      dateIso: "2027-01-02",
      scoringFormat: "MP",
      rounds: 2,
      boardsPerRound: 4,
      admissionMode: "OPEN",
      tdDisplayName: "Test TD",
    },
  });
  assert.equal(createRes.status, 200);
  const { tdToken } = await createRes.json();

  // 2. Registreer 3 paren (A, B, C)
  const regA = await (
    await req("/register", {
      method: "POST",
      body: { player1Name: "Alice", player2Name: "Alan" },
    })
  ).json();
  const regB = await (
    await req("/register", {
      method: "POST",
      body: { player1Name: "Bob", player2Name: "Bea" },
    })
  ).json();
  const regC = await (
    await req("/register", {
      method: "POST",
      body: { player1Name: "Carol", player2Name: "Carl" },
    })
  ).json();

  // 3. Auth-checks
  assert.equal(
    (
      await req("/integrity-signal", {
        method: "POST",
        body: { type: "focus_loss" },
      })
    ).status,
    401
  );
  assert.equal(
    (
      await req("/integrity-signal", {
        method: "POST",
        headers: { "X-Participant-Token": "tdk_wrong" },
        body: { type: "focus_loss" },
      })
    ).status,
    401
  );
  assert.equal(
    (
      await req("/integrity-signal", {
        method: "POST",
        headers: { "X-Participant-Token": "ptk_nonexistent" },
        body: { type: "focus_loss" },
      })
    ).status,
    401
  );

  // 4. Validatie
  assert.equal(
    (
      await req("/integrity-signal", {
        method: "POST",
        headers: { "X-Participant-Token": regA.participantToken },
        body: { type: "invalid" },
      })
    ).status,
    400
  );
  assert.equal(
    (
      await req("/integrity-signal", {
        method: "POST",
        headers: { "X-Participant-Token": regA.participantToken },
        body: { type: "device" },
      })
    ).status,
    400
  );

  // 5. Alice stuurt apparaat-signaal (triggert nog geen alert)
  const sigARes = await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regA.participantToken },
    body: {
      type: "device",
      tableId: "t-int-1-T1",
      boardNo: 1,
      seatLabel: "N",
      deviceId: "uuid-browser-1",
      deviceSignature: "abcdef0123456789",
    },
  });
  assert.equal(sigARes.status, 200);
  const sigAData = await sigARes.json();
  assert.deepEqual(sigAData, { ok: true });

  // Alice stuurt opnieuw -> geen self-alert
  await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regA.participantToken },
    body: {
      type: "device",
      tableId: "t-int-1-T1",
      boardNo: 2,
      seatLabel: "N",
      deviceId: "uuid-browser-1",
      deviceSignature: "abcdef0123456789",
    },
  });

  // 6. Bob stuurt exact dezelfde deviceId EN deviceSignature -> SAME_BROWSER (high), GEEN dubbele SIMILAR_DEVICE
  const sigBRes = await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regB.participantToken },
    body: {
      type: "device",
      tableId: "t-int-1-T2",
      boardNo: 1,
      seatLabel: "E",
      deviceId: "uuid-browser-1",
      deviceSignature: "abcdef0123456789",
    },
  });
  assert.equal(sigBRes.status, 200);
  assert.deepEqual(await sigBRes.json(), { ok: true });

  // Bob stuurt nogmaals -> deduplicatie (count wordt 2)
  await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regB.participantToken },
    body: {
      type: "device",
      tableId: "t-int-1-T2",
      boardNo: 2,
      seatLabel: "E",
      deviceId: "uuid-browser-1",
      deviceSignature: "abcdef0123456789",
    },
  });

  // 7. Carol stuurt ANDERE deviceId maar ZELFDE deviceSignature -> SIMILAR_DEVICE (low)
  await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regC.participantToken },
    body: {
      type: "device",
      tableId: "t-int-1-T3",
      boardNo: 1,
      seatLabel: "S",
      deviceId: "uuid-browser-999",
      deviceSignature: "abcdef0123456789",
    },
  });

  // 8. Focusverlies (2x op zelfde bord -> gededupliceerd naar 1 alert met count 2)
  await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regA.participantToken },
    body: {
      type: "focus_loss",
      tableId: "t-int-1-T1",
      boardNo: 3,
      seatLabel: "N",
      awayCount: 1,
      awayMs: 4200,
    },
  });
  await req("/integrity-signal", {
    method: "POST",
    headers: { "X-Participant-Token": regA.participantToken },
    body: {
      type: "focus_loss",
      tableId: "t-int-1-T1",
      boardNo: 3,
      seatLabel: "N",
      awayCount: 2,
      awayMs: 9500,
    },
  });

  // 9. TD-detail bevat alle alerts
  const tdDetail = await (
    await req("/detail", { headers: { "X-TD-Token": tdToken } })
  ).json();
  assert.equal(tdDetail.ok, true);
  assert.ok(Array.isArray(tdDetail.integrityAlerts));

  const sameBrowser = tdDetail.integrityAlerts.filter(
    (a) => a.code === "SAME_BROWSER"
  );
  assert.equal(sameBrowser.length, 1);
  assert.equal(sameBrowser[0].severity, "high");
  assert.equal(sameBrowser[0].count, 2);

  const similarDevice = tdDetail.integrityAlerts.filter(
    (a) => a.code === "SIMILAR_DEVICE"
  );
  // A-C en B-C, maar NIET A-B (die hebben SAME_BROWSER)
  assert.equal(similarDevice.length, 2);
  for (const a of similarDevice) {
    assert.equal(a.severity, "low");
  }

  const focusLoss = tdDetail.integrityAlerts.filter(
    (a) => a.code === "FOCUS_LOSS"
  );
  assert.equal(focusLoss.length, 1);
  assert.equal(focusLoss[0].severity, "low");
  assert.equal(focusLoss[0].count, 2);
  assert.equal(focusLoss[0].awayCount, 2);
  assert.equal(focusLoss[0].awayMs, 9500);

  // 10. Privacy: participant en public zien NOOIT integrityAlerts
  const participantDetail = await (
    await req("/detail", {
      headers: { "X-Participant-Token": regA.participantToken },
    })
  ).json();
  assert.equal("integrityAlerts" in participantDetail, false);

  const publicDetail = await (await req("/detail")).json();
  assert.equal("integrityAlerts" in publicDetail, false);

  // 11. Storage-opslag is gescheiden onder KEY_INTEGRITY en wordt gewist bij delete
  assert.ok(storage._map.has("integrity"));
  const delRes = await req("/delete", {
    method: "DELETE",
    headers: { "X-Internal-Admin": "1" },
  });
  assert.equal(delRes.status, 200);
  assert.equal(storage._map.has("integrity"), false);

  console.log("OK: alle integrity-signal unit checks geslaagd!");
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}
