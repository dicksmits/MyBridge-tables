// tests/test-tournaments-unit.mjs
// Draaien met:
//   node tests/test-tournaments-unit.mjs
// Controleert dat src/tournaments/crypto.ts geen tokens, hashes, herstelcodes of joinCodes lekt.

import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = resolve(import.meta.dirname, "..");

async function loadCryptoModule() {
  const result = await build({
    entryPoints: [join(rootDir, "src", "tournaments", "crypto.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  });
  const dir = await mkdtemp(join(tmpdir(), "mybridge-tournaments-test-"));
  const outFile = join(dir, "crypto.mjs");
  await writeFile(outFile, result.outputFiles[0].text, "utf8");
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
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

function assertNoSecrets(obj, secrets) {
  const json = JSON.stringify(obj);
  for (const key of FORBIDDEN_KEYS) {
    assert.ok(!json.includes(`"${key}"`), `Verboden sleutel '${key}' gevonden in: ${json}`);
  }
  for (const val of secrets) {
    assert.ok(!json.includes(val), `Geheime waarde '${val}' gelekt in: ${json}`);
  }
}

const { mod, cleanup } = await loadCryptoModule();
try {
  // 1. Leesbare codes bevatten geen 0/O/1/I
  for (let i = 0; i < 100; i++) {
    const tdCode = mod.generateReadableCode(10);
    const pCode = mod.generateReadableCode(6);
    assert.equal(tdCode.length, 10);
    assert.equal(pCode.length, 6);
    assert.ok(!/[0O1I]/.test(tdCode), `Verwarrend teken in tdCode: ${tdCode}`);
    assert.ok(!/[0O1I]/.test(pCode), `Verwarrend teken in pCode: ${pCode}`);
  }

  // 2. Hash is case-insensitive & getrimd
  const h1 = await mod.hashCode("  ab23cd ");
  const h2 = await mod.hashCode("AB23CD");
  assert.equal(h1, h2);
  assert.equal(mod.timingSafeEqualHex(h1, h2), true);
  assert.equal(mod.timingSafeEqualHex(h1, "0".repeat(h1.length)), false);

  // 3. Privacy: GET /tournaments (list) en publieke GET /tournaments/:id lekken niets
  const tdToken = "tdk_super_secret_token_123";
  const tdRecoveryCode = "ABCD2345EF";
  const joinCode = "BRIDGE2026";
  const pToken1 = "ptk_pair1_secret_aaa";
  const pCode1 = "XY78ZW";
  const pToken2 = "ptk_pair2_secret_bbb";
  const pCode2 = "MN34PQ";

  const tdTokenHash = await mod.sha256Hex(tdToken);
  const tdRecoveryCodeHash = await mod.hashCode(tdRecoveryCode);
  const joinCodeHash = await mod.hashCode(joinCode);
  const pToken1Hash = await mod.sha256Hex(pToken1);
  const pCode1Hash = await mod.hashCode(pCode1);
  const pToken2Hash = await mod.sha256Hex(pToken2);
  const pCode2Hash = await mod.hashCode(pCode2);

  const secrets = [
    tdToken,
    tdRecoveryCode,
    joinCode,
    pToken1,
    pCode1,
    pToken2,
    pCode2,
    tdTokenHash,
    tdRecoveryCodeHash,
    joinCodeHash,
    pToken1Hash,
    pCode1Hash,
    pToken2Hash,
    pCode2Hash,
  ];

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
    tdTokenHash,
    tdRecoveryCodeHash,
    joinCodeHash,
    registrations: [
      {
        pairId: "p-1",
        player1Name: "Alice",
        player2Name: "Bob",
        status: "APPROVED",
        participantTokenHash: pToken1Hash,
        recoveryCodeHash: pCode1Hash,
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        pairId: "p-2",
        player1Name: "Carol",
        player2Name: "Dave",
        status: "PENDING",
        participantTokenHash: pToken2Hash,
        recoveryCodeHash: pCode2Hash,
        createdAt: 2000,
        updatedAt: 2000,
      },
      {
        pairId: "p-3",
        player1Name: "Eve",
        status: "REJECTED",
        participantTokenHash: "deadbeef",
        recoveryCodeHash: "cafebabe",
        createdAt: 3000,
        updatedAt: 3000,
      },
    ],
    createdAt: 500,
    updatedAt: 3000,
  };

  // Publieke lijst mag geen tokens, hashes, herstelcodes, joinCode of pendingCount bevatten
  const list = mod.serializeTournamentList([
    { ...stored, registeredCount: 1, pendingCount: 1, requiresJoinCode: true },
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].requiresJoinCode, true);
  assert.equal(list[0].pendingCount, undefined);
  assertNoSecrets(list, secrets);

  // Publieke detail-view toont alleen APPROVED paren en geen pendingCount
  const publicDetail = mod.serializeTournamentDetail(stored, false);
  assert.equal(publicDetail.tournament.registeredCount, 1);
  assert.equal(publicDetail.tournament.pendingCount, undefined);
  assert.equal(publicDetail.registrations.length, 1);
  assert.equal(publicDetail.registrations[0].pairId, "p-1");
  assertNoSecrets(publicDetail, secrets);

  // TD detail-view toont pendingCount + alle statussen, maar nog steeds geen tokens/hashes/codes
  const tdDetail = mod.serializeTournamentDetail(stored, true);
  assert.equal(tdDetail.tournament.registeredCount, 1);
  assert.equal(tdDetail.tournament.pendingCount, 1);
  assert.equal(tdDetail.registrations.length, 3);
  assertNoSecrets(tdDetail, secrets);

  console.log("Tournament unit tests OK (privacy, hashes, readable codes)");
} finally {
  await cleanup();
}
