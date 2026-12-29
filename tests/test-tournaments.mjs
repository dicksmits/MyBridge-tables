// tests/test-tournaments.mjs
// Draaien tegen een lokale `npx wrangler dev` (bijv. http://127.0.0.1:8787):
//   BASE_URL=http://127.0.0.1:8787 ADMIN_KEY=... node tests/test-tournaments.mjs

import assert from "node:assert/strict";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY;

if (!ADMIN_KEY) {
  console.error("Fout: zet ADMIN_KEY (bijv. ADMIN_KEY=... node tests/test-tournaments.mjs)");
  process.exit(1);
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
    assert.ok(!json.includes(`"${key}"`), `Verboden sleutel '${key}' gelekt in: ${json}`);
  }
  for (const secret of secrets) {
    if (!secret) continue;
    assert.ok(!json.includes(secret), `Geheim '${secret}' gelekt in: ${json}`);
  }
}

async function run() {
  const joinCode = "CLUB2026";

  // 1a. POST /tournaments zonder geldige admin/TD-sleutel moet 401 geven
  const unauthRes = await fetch(`${BASE_URL}/tournaments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Ongeautoriseerd Toernooi",
      dateIso: "2026-12-31T19:00:00Z",
      scoringFormat: "MP",
      rounds: 5,
      boardsPerRound: 4,
      tdDisplayName: "Dick",
    }),
  });
  assert.equal(unauthRes.status, 401, "POST /tournaments zonder auth moet 401 geven");

  const badAuthRes = await fetch(`${BASE_URL}/tournaments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Key": "verkeerde-sleutel",
    },
    body: JSON.stringify({
      title: "Ongeautoriseerd Toernooi",
      dateIso: "2026-12-31T19:00:00Z",
      scoringFormat: "MP",
      rounds: 5,
      boardsPerRound: 4,
      tdDisplayName: "Dick",
    }),
  });
  assert.equal(badAuthRes.status, 401, "POST /tournaments met verkeerde sleutel moet 401 geven");

  // 1b. Maak toernooi aan mét geldige admin/TD-sleutel (admissionMode: "OPEN", met joinCode)
  const createRes = await fetch(`${BASE_URL}/tournaments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Key": ADMIN_KEY,
    },
    body: JSON.stringify({
      title: "Online E2E Paren",
      dateIso: "2026-12-31T19:00:00Z",
      scoringFormat: "MP",
      rounds: 5,
      boardsPerRound: 4,
      maxPairs: 12,
      tdDisplayName: "Dick",
      admissionMode: "OPEN",
      joinCode,
    }),
  });
  assert.equal(createRes.status, 200, "POST /tournaments met geldige sleutel moet 200 geven");
  const createJson = await createRes.json();
  assert.equal(createJson.ok, true);
  assert.ok(createJson.tournament?.id);
  assert.ok(createJson.tdToken);
  assert.ok(createJson.tdRecoveryCode);
  assert.ok(!/[0O1I]/.test(createJson.tdRecoveryCode));
  assert.equal(createJson.tournament.status, "OPEN");
  assert.equal(createJson.tournament.admissionMode, "OPEN");
  assert.equal(createJson.tournament.requiresJoinCode, true);
  assert.equal(createJson.tournament.registeredCount, 0);

  const tournamentId = createJson.tournament.id;
  let tdToken = createJson.tdToken;
  const tdRecoveryCode = createJson.tdRecoveryCode;

  // 2. Schrijf paar in met verkeerde joinCode (403) en juiste joinCode (200)
  const badJoinRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      player1Name: "Jan",
      player2Name: "Piet",
      joinCode: "FOUT",
    }),
  });
  assert.equal(badJoinRes.status, 403, "Verkeerde joinCode moet 403 geven");
  const badJoinJson = await badJoinRes.json();
  assert.equal(badJoinJson.error, "INVALID_JOIN_CODE");

  const reg1Res = await fetch(`${BASE_URL}/tournaments/${tournamentId}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      player1Name: "Jan",
      player2Name: "Piet",
      joinCode: joinCode.toLowerCase(), // case-insensitive check
    }),
  });
  assert.equal(reg1Res.status, 200, "Juiste joinCode moet 200 geven");
  const reg1Json = await reg1Res.json();
  assert.equal(reg1Json.ok, true);
  assert.equal(reg1Json.registration.status, "APPROVED");
  assert.ok(reg1Json.participantToken);
  assert.equal(reg1Json.recoveryCode.length, 6);
  assert.ok(!/[0O1I]/.test(reg1Json.recoveryCode));

  const pair1Id = reg1Json.registration.pairId;
  const oldParticipantToken = reg1Json.participantToken;
  const pair1RecoveryCode = reg1Json.recoveryCode;

  // Publieke lijst & detail lekken geen geheimen
  const secrets = [tdToken, tdRecoveryCode, joinCode, oldParticipantToken, pair1RecoveryCode];
  const listRes = await fetch(`${BASE_URL}/tournaments`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.ok, true);
  assert.ok(listJson.tournaments.some((t) => t.id === tournamentId && t.registeredCount === 1));
  assertNoSecrets(listJson, secrets);

  const pubDetailRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}`);
  assert.equal(pubDetailRes.status, 200);
  const pubDetailJson = await pubDetailRes.json();
  assert.equal(pubDetailJson.tournament.registeredCount, 1);
  assert.equal(pubDetailJson.tournament.pendingCount, undefined);
  assertNoSecrets(pubDetailJson, secrets);

  // 3. Paar wijzigt partnernaam met X-Participant-Token (200)
  const patchP1Res = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair1Id}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Participant-Token": oldParticipantToken,
      },
      body: JSON.stringify({ player2Name: "Klaas" }),
    }
  );
  assert.equal(patchP1Res.status, 200, "Partnernaam wijzigen moet 200 geven");
  const patchP1Json = await patchP1Res.json();
  assert.equal(patchP1Json.registration.player2Name, "Klaas");

  // 4. Recover met recoveryCode op "tweede apparaat" -> nieuw token werkt, oud token 401
  const badRecoverRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}/recover`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "participant", recoveryCode: "ZZZZZZ" }),
  });
  assert.equal(badRecoverRes.status, 401);
  assert.equal((await badRecoverRes.json()).error, "INVALID_RECOVERY_CODE");

  const recoverRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}/recover`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      role: "participant",
      recoveryCode: ` ${pair1RecoveryCode.toLowerCase()} `,
    }),
  });
  assert.equal(recoverRes.status, 200);
  const recoverJson = await recoverRes.json();
  assert.equal(recoverJson.ok, true);
  assert.equal(recoverJson.pairId, pair1Id);
  assert.ok(recoverJson.participantToken);
  assert.notEqual(recoverJson.participantToken, oldParticipantToken);
  const newParticipantToken = recoverJson.participantToken;

  const oldTokRes = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair1Id}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Participant-Token": oldParticipantToken,
      },
      body: JSON.stringify({ player2Name: "Oud" }),
    }
  );
  assert.equal(oldTokRes.status, 401, "Oud participantToken moet na recover 401 krijgen");

  const newTokRes = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair1Id}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Participant-Token": newParticipantToken,
      },
      body: JSON.stringify({ player2Name: "Henk" }),
    }
  );
  assert.equal(newTokRes.status, 200, "Nieuw participantToken moet werken");
  assert.equal((await newTokRes.json()).registration.player2Name, "Henk");

  // 5. TD schakelt admissionMode naar TD_APPROVAL -> tweede inschrijving PENDING -> TD keurt goed
  const modeRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-TD-Token": tdToken,
    },
    body: JSON.stringify({ admissionMode: "TD_APPROVAL" }),
  });
  assert.equal(modeRes.status, 200);
  assert.equal((await modeRes.json()).tournament.admissionMode, "TD_APPROVAL");

  const reg2Res = await fetch(`${BASE_URL}/tournaments/${tournamentId}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      player1Name: "Maria",
      player2Name: "Eva",
      joinCode,
    }),
  });
  assert.equal(reg2Res.status, 200);
  const reg2Json = await reg2Res.json();
  assert.equal(reg2Json.registration.status, "PENDING");
  const pair2Id = reg2Json.registration.pairId;

  // Publiek ziet nog steeds 1 APPROVED; TD ziet pendingCount: 1 en beide paren
  const pubAfterPending = await (await fetch(`${BASE_URL}/tournaments/${tournamentId}`)).json();
  assert.equal(pubAfterPending.registrations.length, 1);
  assert.equal(pubAfterPending.tournament.pendingCount, undefined);

  const tdDetail = await (
    await fetch(`${BASE_URL}/tournaments/${tournamentId}`, {
      headers: { "X-TD-Token": tdToken },
    })
  ).json();
  assert.equal(tdDetail.tournament.pendingCount, 1);
  assert.equal(tdDetail.registrations.length, 2);

  const approveRes = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair2Id}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-TD-Token": tdToken,
      },
      body: JSON.stringify({ status: "APPROVED" }),
    }
  );
  assert.equal(approveRes.status, 200);
  assert.equal((await approveRes.json()).registration.status, "APPROVED");

  // 6. TD zet status op CLOSED -> speler mag niet meer wijzigen/verwijderen (409), TD nog wel
  const closeRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-TD-Token": tdToken,
    },
    body: JSON.stringify({ status: "CLOSED" }),
  });
  assert.equal(closeRes.status, 200);
  assert.equal((await closeRes.json()).tournament.status, "CLOSED");

  const playerPatchClosed = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair1Id}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Participant-Token": newParticipantToken,
      },
      body: JSON.stringify({ player2Name: "MagNiet" }),
    }
  );
  assert.equal(playerPatchClosed.status, 409);

  const playerDeleteClosed = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair1Id}`,
    {
      method: "DELETE",
      headers: { "X-Participant-Token": newParticipantToken },
    }
  );
  assert.equal(playerDeleteClosed.status, 409);

  const tdDeleteClosed = await fetch(
    `${BASE_URL}/tournaments/${tournamentId}/registrations/${pair2Id}`,
    {
      method: "DELETE",
      headers: { "X-TD-Token": tdToken },
    }
  );
  assert.equal(tdDeleteClosed.status, 200);

  // Cleanup: zet op FINISHED (zodat expiresAt wordt ingesteld)
  const finishRes = await fetch(`${BASE_URL}/tournaments/${tournamentId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-TD-Token": tdToken,
    },
    body: JSON.stringify({ status: "FINISHED" }),
  });
  assert.equal(finishRes.status, 200);

  console.log("E2E online tournaments test OK");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
