// tests/test-td-actions-unit.mjs
// Draaien met:
//   node tests/test-td-actions-unit.mjs
// Controleert:
// - TD-oproep en undo/resolve worden geweigerd op niet-toernooitafels (403)
// - POST /td-call met geldig X-Participant-Token slaat oproep op, zet OPEN flag bij TournamentDO en broadcast naar alle 4 spelers
// - POST /td-undo-bid (alleen geldig tdk_... token) neemt laatste bod terug (ook na 3x Pas / rondpas), zet beurt terug, logt en broadcast
// - POST /td-undo-card (alleen geldig tdk_... token) neemt laatste kaart terug (open slag, zojuist gesloten slag, en terug naar OPENING_LEAD), zet beurt terug, logt en broadcast
// - POST /td-call/resolve (alleen geldig tdk_... token) markeert oproep als RESOLVED op tafel & toernooi en broadcast naar alle 4 spelers
// - Privacy: geen tokens, pairId, completedTricks of tdActionLog in snapshots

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
    platform: "neutral",
    plugins: [stubPlugin],
    write: false,
  });

  const dir = await mkdtemp(join(tmpdir(), "mybridge-td-actions-test-"));
  const outFile = join(dir, "bundle.mjs");
  await writeFile(outFile, result.outputFiles[0].text, "utf8");
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function makeEnv(mod) {
  const env = {
    ADMIN_KEY: "test-admin-key",
  };
  const tableSockets = new Map();

  env.TOURNAMENT_DO = createNamespace((id) => {
    const storage = createMockStorage();
    return new mod.TournamentDO({ id: { name: id }, storage }, env);
  });

  env.TOURNAMENT_REGISTRY_DO = createNamespace((id) => {
    const storage = createMockStorage();
    return new mod.TournamentRegistryDO({ id: { name: id }, storage }, env);
  });

  env.TABLE_OBJECT = createNamespace((id) => {
    const storage = createMockStorage();
    const sockets = [];
    tableSockets.set(id, sockets);
    const ctx = {
      id: { name: id },
      storage,
      getWebSockets() {
        return sockets;
      },
      acceptWebSocket(ws) {
        sockets.push(ws);
      },
    };
    const instance = new mod.TableObject(ctx, env);
    instance._storage = storage;
    instance._sockets = sockets;
    return instance;
  });

  return { env, tableSockets };
}

async function reqJson(stub, path, { method = "GET", headers = {}, body } = {}) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = await stub.fetch(new Request(`https://internal${path}`, init));
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function main() {
  const { mod, cleanup } = await loadModules();
  try {
    const { env } = makeEnv(mod);

    // 1. Maak toernooi + 2 paren + movement + seating + start
    const tournamentId = "tour-td-1";
    const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));

    const createRes = await reqJson(tStub, "/create", {
      method: "POST",
      body: {
        id: tournamentId,
        title: "TD Acties Test",
        dateIso: "2027-01-10",
        scoringFormat: "MP",
        rounds: 1,
        boardsPerRound: 2,
        admissionMode: "OPEN",
      },
    });
    assert.equal(createRes.status, 200);
    const tdToken = createRes.data.tdToken;
    assert.ok(tdToken.startsWith("tdk_"), "TD token moet beginnen met tdk_");

    const reg1 = await reqJson(tStub, "/register", {
      method: "POST",
      body: { player1Name: "Noord", player2Name: "Zuid" },
    });
    const reg2 = await reqJson(tStub, "/register", {
      method: "POST",
      body: { player1Name: "Oost", player2Name: "West" },
    });
    assert.equal(reg1.status, 200);
    assert.equal(reg2.status, 200);
    const p1Token = reg1.data.participantToken;
    const p2Token = reg2.data.participantToken;
    const pair1Id = reg1.data.registration.pairId;
    const pair2Id = reg2.data.registration.pairId;

    await reqJson(tStub, "/movement", {
      method: "PUT",
      headers: { "X-TD-Token": tdToken },
      body: {
        type: "CUSTOM_JSON",
        name: "1 Tafel",
        totalPairs: 2,
        rounds: 1,
        boardsPerRound: 2,
        assignments: [
          {
            round: 1,
            tableId: "T1",
            nsPairId: pair1Id,
            ewPairId: pair2Id,
            boardGroup: 1,
          },
        ],
      },
    });

    await reqJson(tStub, "/boards", {
      method: "PUT",
      headers: { "X-TD-Token": tdToken },
      body: { source: "GENERATED", count: 2 },
    });

    await reqJson(tStub, "/seating", {
      method: "PUT",
      headers: { "X-TD-Token": tdToken },
      body: {
        entries: [
          { pairNumber: 1, pairId: pair1Id },
          { pairNumber: 2, pairId: pair2Id },
        ],
      },
    });

    const startRes = await reqJson(tStub, "/start", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: {},
    });
    assert.equal(startRes.status, 200);

    // 2. Casual tafel weigert alle TD-acties met 403
    const casualStub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName("casual-1"));
    await reqJson(casualStub, "/init", {
      method: "POST",
      headers: { "X-Admin-Key": "test-admin-key" },
      body: { tableId: "casual-1", managedByTournament: false },
    });
    for (const [path, headers, body] of [
      ["/td-call", { "X-Participant-Token": p1Token }, { reason: "Vraag" }],
      ["/td-chat", { "X-TD-Token": tdToken }, { text: "Hallo" }],
      ["/td-undo-bid", { "X-TD-Token": tdToken }, {}],
      ["/td-undo-card", { "X-TD-Token": tdToken }, {}],
      ["/td-call/resolve", { "X-TD-Token": tdToken }, {}],
    ]) {
      const r = await reqJson(casualStub, path, { method: "POST", headers, body });
      assert.equal(r.status, 403, `Casual ${path} moet 403 geven, kreeg ${r.status}`);
      assert.equal(r.data.error, "NOT_TOURNAMENT_TABLE");
    }

    // 3. Initialiseer gekoppelde toernooitafel tour-td-1-T1 en verbind 4 spelers
    const tableId = `${tournamentId}-T1`;
    const tableStub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(tableId));
    const initRes = await reqJson(tableStub, "/init", {
      method: "POST",
      headers: { "X-Admin-Key": "test-admin-key" },
      body: {
        tableId,
        tournamentId,
        round: 1,
        managedByTournament: true,
        seats: {
          N: { name: "Noord", isRobot: false },
          O: { name: "Oost", isRobot: false },
          Z: { name: "Zuid", isRobot: false },
          W: { name: "West", isRobot: false },
        },
      },
    });
    assert.equal(initRes.status, 200);

    const sockets = {
      N: createMockWebSocket("N", "Noord"),
      O: createMockWebSocket("O", "Oost"),
      Z: createMockWebSocket("Z", "Zuid"),
      W: createMockWebSocket("W", "West"),
    };
    const specSocket = createMockWebSocket("spec", "Toeschouwer");
    tableStub._sockets.push(sockets.N, sockets.O, sockets.Z, sockets.W, specSocket);

    // Zet bord 1 in BIDDING met bekende handen
    const baseState = await tableStub._storage.get("state");
    baseState.boardNo = 1;
    baseState.dealer = "N";
    baseState.turn = "N";
    baseState.phase = "BIDDING";
    baseState.auction = [
      { seat: "N", call: "1♠" },
      { seat: "O", call: "Pas" },
    ];
    baseState.turn = "Z";
    baseState.hands = {
      N: ["♠A", "♠H", "♠2", "♥A"],
      O: ["♠V", "♠8", "♠5", "♥H"],
      Z: ["♠B", "♠9", "♠4", "♥9"],
      W: ["♠10", "♠7", "♠6", "♥10"],
    };
    await tableStub._storage.put("state", baseState);

    // 4a. TD-chat geblokkeerd vóór actieve TD-oproep
    await tableStub.webSocketMessage(
      sockets.N,
      JSON.stringify({ v: 1, type: "chat_message", text: "Mag dit?" })
    );
    const preCallChatErr = sockets.N.messages.find((m) => m.type === "error");
    assert.ok(preCallChatErr, "Speler moet error krijgen zonder actieve TD-oproep");
    assert.equal(preCallChatErr.code, "CHAT_DISABLED");
    sockets.N.clear();

    const preCallTdChat = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "TD bericht zonder oproep" },
    });
    assert.equal(preCallTdChat.status, 409);
    assert.equal(preCallTdChat.data.error, "NO_ACTIVE_TD_CALL");

    const preCallInvalidTd = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": "tdk_ongeldig_token" },
      body: { text: "Hack" },
    });
    assert.equal(preCallInvalidTd.status, 401);

    // 4. POST /td-call auth & validatie (incl. specifieke 401 foutcodes)
    const missingTok = await reqJson(tableStub, "/td-call", {
      method: "POST",
      body: { reason: "Vraag" },
    });
    assert.equal(missingTok.status, 401);
    assert.equal(missingTok.data.error, "MISSING_TOKEN");

    const wrongTypeTok = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": tdToken },
      body: { reason: "Verkeerd tokentype" },
    });
    assert.equal(wrongTypeTok.status, 401);
    assert.equal(wrongTypeTok.data.error, "WRONG_TOKEN_TYPE");

    const notFoundTok = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": "ptk_onbekend_token_123" },
      body: { reason: "Onbekend token" },
    });
    assert.equal(notFoundTok.status, 401);
    assert.equal(notFoundTok.data.error, "TOKEN_NOT_FOUND");
    assert.equal(notFoundTok.data.tournamentId, tournamentId);

    const mismatchRes = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": p1Token },
      body: { reason: "Mismatch", tableId: "ander-toernooi-T2" },
    });
    assert.equal(mismatchRes.status, 401);
    assert.equal(mismatchRes.data.error, "TOURNAMENT_MISMATCH");

    // POST /flags met ptk_ geeft nu duidelijke WRONG_TOKEN_TYPE i.p.v. generieke UNAUTHORIZED
    const flagsWithPlayerTok = await reqJson(tStub, "/flags", {
      method: "POST",
      headers: { "X-Participant-Token": p1Token },
      body: { tableId: `${tournamentId}-T1`, reason: "Speler via /flags" },
    });
    assert.equal(flagsWithPlayerTok.status, 401);
    assert.equal(flagsWithPlayerTok.data.error, "WRONG_TOKEN_TYPE");

    const wrongSeat = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": p1Token },
      body: { reason: "Verkeerde stoel", seat: "O" },
    });
    assert.equal(wrongSeat.status, 403);

    const callRes = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": p1Token },
      body: { reason: "Uitleg bod gevraagd", note: "Over 1♠ opening", seat: "N" },
    });
    assert.equal(callRes.status, 200);
    assert.equal(callRes.data.ok, true);
    assert.equal(callRes.data.tdCall.reason, "Uitleg bod gevraagd");
    assert.equal(callRes.data.tdCall.note, "Over 1♠ opening");
    assert.equal(callRes.data.tdCall.seat, "N");
    assert.equal(callRes.data.tdCall.board, 1);
    assert.equal(callRes.data.tdCall.round, 1);
    assert.ok(typeof callRes.data.tdCall.createdAt === "number");

    // Alle 4 spelers kregen td_call_created event + snapshot met tdCall & tdStatusMessage
    for (const seat of ["N", "O", "Z", "W"]) {
      const msgs = sockets[seat].messages;
      const ev = msgs.find((m) => m.type === "event" && m.eventType === "td_call_created");
      const snap = msgs.find((m) => m.type === "snapshot");
      assert.ok(ev, `Speler ${seat} moet td_call_created event ontvangen`);
      assert.ok(ev.payload.systemMessage, `Event moet systemMessage bevatten`);
      assert.ok(snap, `Speler ${seat} moet snapshot ontvangen`);
      assert.equal(snap.tdCall?.id, callRes.data.tdCall.id);
      assert.ok(snap.tdStatusMessage?.text);
      const raw = JSON.stringify(snap);
      assert.ok(!raw.includes(p1Token), "Participant token mag niet lekken");
      assert.ok(!raw.includes(tdToken), "TD token mag niet lekken");
      assert.ok(!raw.includes(pair1Id), "pairId mag niet lekken");
      assert.ok(!raw.includes("tdActionLog"), "tdActionLog mag niet in snapshot");
      assert.ok(!raw.includes("completedTricks"), "completedTricks mag niet in snapshot");
      sockets[seat].clear();
    }

    // Check OPEN review flag in TournamentDO
    const detailRes = await reqJson(tStub, "/detail", {
      headers: { "X-TD-Token": tdToken },
    });
    assert.equal(detailRes.status, 200);
    const activeFlag = detailRes.data.runtime.reviewFlags.find(
      (f) => f.id === callRes.data.tdCall.id
    );
    assert.ok(activeFlag, "TournamentDO moet actieve reviewFlag bevatten");
    assert.equal(activeFlag.status, "OPEN");
    assert.equal(activeFlag.tableId, "T1");
    assert.equal(activeFlag.seat, "N");
    assert.equal(activeFlag.board, 1);
    assert.equal(activeFlag.round, 1);
    assert.equal(activeFlag.note, "Over 1♠ opening");

    // 5. TD token checks op undo/resolve
    assert.equal(
      (await reqJson(tableStub, "/td-undo-bid", { method: "POST" })).status,
      401
    );
    assert.equal(
      (
        await reqJson(tableStub, "/td-undo-bid", {
          method: "POST",
          headers: { "X-TD-Token": "not-tdk-token" },
        })
      ).status,
      401
    );
    assert.equal(
      (
        await reqJson(tableStub, "/td-undo-bid", {
          method: "POST",
          headers: { "X-TD-Token": "tdk_wrongtoken123" },
        })
      ).status,
      401
    );

    // 6. POST /td-undo-bid neemt laatste bod (O: Pas) terug en zet beurt terug naar O
    const undoBidRes = await reqJson(tableStub, "/td-undo-bid", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
    });
    assert.equal(undoBidRes.status, 200);
    assert.equal(undoBidRes.data.undone.seat, "O");
    assert.equal(undoBidRes.data.undone.call, "Pas");
    assert.equal(undoBidRes.data.turn, "O");
    assert.equal(undoBidRes.data.phase, "BIDDING");
    assert.equal(undoBidRes.data.auctionLen, 1);

    for (const seat of ["N", "O", "Z", "W"]) {
      const ev = sockets[seat].messages.find((m) => m.eventType === "td_undo_bid");
      const snap = sockets[seat].messages.find((m) => m.type === "snapshot");
      assert.ok(ev, `Speler ${seat} moet td_undo_bid ontvangen`);
      assert.equal(snap.turn, "O");
      assert.equal(snap.auction.length, 1);
      sockets[seat].clear();
    }

    // 7. Test POST /td-undo-card na een zojuist gesloten slag
    const playState = await tableStub._storage.get("state");
    playState.phase = "PLAYING";
    playState.contract = { level: 1, strain: "♠", doubled: 0, by: "N" };
    playState.declarer = "N";
    playState.dummySeat = "Z";
    playState.dummyRevealed = true;
    playState.turn = "N";
    playState.trick = [];
    playState.tricksWon = { NS: 1, EW: 0 };
    playState.hands = {
      N: ["♠H", "♠2", "♥A"],
      O: ["♠8", "♠5", "♥H"],
      Z: ["♠9", "♠4", "♥9"],
      W: ["♠7", "♠6", "♥10"],
    };
    playState.completedTricks = [
      {
        cards: [
          { seat: "O", card: "♠V" },
          { seat: "Z", card: "♠B" },
          { seat: "W", card: "♠10" },
          { seat: "N", card: "♠A" },
        ],
        winner: "N",
      },
    ];
    await tableStub._storage.put("state", playState);

    // 1e undo: heropent slag 1 en geeft ♠A terug aan N
    const undoCard1 = await reqJson(tableStub, "/td-undo-card", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
    });
    assert.equal(undoCard1.status, 200);
    assert.equal(undoCard1.data.reopenedTrick, true);
    assert.equal(undoCard1.data.undone.seat, "N");
    assert.equal(undoCard1.data.undone.card, "♠A");
    assert.equal(undoCard1.data.turn, "N");
    assert.equal(undoCard1.data.trickLen, 3);
    assert.deepEqual(undoCard1.data.tricksWon, { NS: 0, EW: 0 });
    assert.equal(undoCard1.data.phase, "PLAYING");

    const snapN = sockets.N.messages.find((m) => m.type === "snapshot");
    assert.ok(snapN.hand.includes("♠A"), "N moet ♠A terug in hand hebben");
    assert.equal(snapN.trick.length, 3);
    assert.deepEqual(snapN.tricksWon, { NS: 0, EW: 0 });
    for (const seat of ["N", "O", "Z", "W"]) {
      const ev = sockets[seat].messages.find((m) => m.eventType === "td_undo_card");
      assert.ok(ev && ev.payload.reopenedTrick === true);
      sockets[seat].clear();
    }

    // Undo resterende 3 kaarten -> terug naar OPENING_LEAD met dummyRevealed=false
    for (const expectedSeat of ["W", "Z", "O"]) {
      const r = await reqJson(tableStub, "/td-undo-card", {
        method: "POST",
        headers: { "X-TD-Token": tdToken },
      });
      assert.equal(r.status, 200);
      assert.equal(r.data.reopenedTrick, false);
      assert.equal(r.data.turn, expectedSeat);
    }
    const afterAllUndos = await tableStub._storage.get("state");
    assert.equal(afterAllUndos.phase, "OPENING_LEAD");
    assert.equal(afterAllUndos.dummyRevealed, false);
    assert.equal(afterAllUndos.trick.length, 0);

    // 8. POST /td-call/resolve markeert oproep als RESOLVED op tafel & toernooi
    // Eerst: tijdens actieve TD-oproep mogen spelers en TD chatten, spec niet
    for (const seat of ["N", "O", "Z", "W"]) sockets[seat].clear();
    specSocket.clear();

    // Ongeldig TD-token op /td-chat -> 401
    const badTdChatTok = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": "tdk_fout" },
      body: { text: "Ongeautoriseerd" },
    });
    assert.equal(badTdChatTok.status, 401);

    // Leeg bericht op /td-chat -> 400 EMPTY_CHAT_MESSAGE
    const emptyTdChat = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "   " },
    });
    assert.equal(emptyTdChat.status, 400);
    assert.equal(emptyTdChat.data.error, "EMPTY_CHAT_MESSAGE");

    // Gewone spec mag ook tijdens actieve TD-oproep niet chatten
    await tableStub.webSocketMessage(
      specSocket,
      JSON.stringify({ v: 1, type: "chat_message", text: "Spec bericht" })
    );
    const specErr = specSocket.messages.find((m) => m.type === "error");
    assert.ok(specErr, "Spec moet error krijgen bij chat_message");
    assert.equal(specErr.code, "SPECTATOR_CANNOT_CHAT");
    specSocket.clear();

    // Speler N mag chatten tijdens actieve TD-oproep
    await tableStub.webSocketMessage(
      sockets.N,
      JSON.stringify({ v: 1, type: "chat_message", text: "Wat was het alert?" })
    );
    for (const ws of [...Object.values(sockets), specSocket]) {
      const ev = ws.messages.find((m) => m.eventType === "chat_message");
      assert.ok(ev, "Alle sockets moeten speler-chatbericht ontvangen");
      assert.equal(ev.payload.seat, "N");
      assert.equal(ev.payload.text, "Wat was het alert?");
      ws.clear();
    }

    // TD mag chatten via POST /td-chat met geldig X-TD-Token
    const tdChatRes = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "Ik kijk even mee naar het biedverloop." },
    });
    assert.equal(tdChatRes.status, 200);
    assert.equal(tdChatRes.data.ok, true);
    assert.equal(tdChatRes.data.message.seat, "TD");
    assert.equal(tdChatRes.data.message.text, "Ik kijk even mee naar het biedverloop.");
    assert.equal(typeof tdChatRes.data.seq, "number");
    for (const ws of [...Object.values(sockets), specSocket]) {
      const ev = ws.messages.find((m) => m.eventType === "chat_message");
      assert.ok(ev, "Alle sockets moeten TD-chatbericht ontvangen");
      assert.equal(ev.payload.seat, "TD");
      assert.equal(ev.payload.text, "Ik kijk even mee naar het biedverloop.");
      ws.clear();
    }

    // Snapshot bevat chat tijdens actieve oproep (incl. seat: "TD")
    const stateDuringCall = await tableStub._storage.get("state");
    const snapDuringCall = tableStub.buildSnapshot
      ? tableStub.buildSnapshot(stateDuringCall, "N")
      : null;
    assert.ok(Array.isArray(stateDuringCall.chat));
    assert.equal(stateDuringCall.chat.length, 2);
    assert.equal(stateDuringCall.chat[1].seat, "TD");
    if (snapDuringCall) {
      assert.equal(snapDuringCall.chat.length, 2);
      assert.equal(snapDuringCall.chat[1].seat, "TD");
    }

    const resolveRes = await reqJson(tableStub, "/td-call/resolve", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { resolution: "Uitleg gegeven, spel hervat" },
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.data.tdCall.status, "RESOLVED");
    assert.equal(resolveRes.data.tdCall.resolution, "Uitleg gegeven, spel hervat");

    // Na resolve blijft historie in snapshot zichtbaar, maar nieuwe berichten zijn weer geblokkeerd
    const snapAfterResolve = sockets.N.messages.find((m) => m.type === "snapshot");
    assert.ok(snapAfterResolve, "N moet snapshot ontvangen na resolve");
    assert.ok(Array.isArray(snapAfterResolve.chat), "Chat-historie moet zichtbaar blijven na resolve");
    assert.equal(snapAfterResolve.chat.length, 2);
    assert.equal(snapAfterResolve.chat[0].seat, "N");
    assert.equal(snapAfterResolve.chat[1].seat, "TD");
    sockets.N.clear();

    await tableStub.webSocketMessage(
      sockets.N,
      JSON.stringify({ v: 1, type: "chat_message", text: "Nog een bericht na resolve" })
    );
    const postResolveErr = sockets.N.messages.find((m) => m.type === "error");
    assert.ok(postResolveErr, "Speler moet CHAT_DISABLED krijgen na resolve");
    assert.equal(postResolveErr.code, "CHAT_DISABLED");

    const postResolveTdChat = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "TD bericht na resolve" },
    });
    assert.equal(postResolveTdChat.status, 409);
    assert.equal(postResolveTdChat.data.error, "NO_ACTIVE_TD_CALL");

    const detailAfter = await reqJson(tStub, "/detail", {
      headers: { "X-TD-Token": tdToken },
    });
    const resolvedFlag = detailAfter.data.runtime.reviewFlags.find(
      (f) => f.id === callRes.data.tdCall.id
    );
    assert.equal(resolvedFlag.status, "RESOLVED");
    assert.equal(resolvedFlag.resolution, "Uitleg gegeven, spel hervat");

    // Controleer audit-log op TableObject
    const finalState = await tableStub._storage.get("state");
    assert.ok(Array.isArray(finalState.tdActionLog));
    assert.ok(finalState.tdActionLog.some((e) => e.action === "td_call"));
    assert.ok(finalState.tdActionLog.some((e) => e.action === "td_undo_bid"));
    assert.ok(finalState.tdActionLog.some((e) => e.action === "td_undo_card"));
    assert.ok(finalState.tdActionLog.some((e) => e.action === "td_call_resolve"));

    // 9. Fallback: toernooitafel <tournamentId>-T1 zonder ingevuld state.tournamentId
    //    moet via parseTournamentIdFromTableId alsnog /td-chat, /td-undo-bid, /td-undo-card
    //    en /td-call/resolve accepteren en state.tournamentId opslaan.
    const fbBase = await tableStub._storage.get("state");
    const resetFallbackState = async (overrides) => {
      const s = structuredClone(fbBase);
      delete s.tournamentId;
      s.tableId = `${tournamentId}-T1`;
      s.lifecycle = { ...(s.lifecycle ?? {}), managedByTournament: true };
      Object.assign(s, overrides);
      await tableStub._storage.put("state", s);
    };

    // 9a. /td-chat
    await resetFallbackState({
      activeTdCall: {
        id: "fb-call-1",
        reason: "Vraag",
        seat: "N",
        board: 1,
        round: 1,
        createdAt: Date.now(),
        status: "ACTIVE",
      },
    });
    const fbChat = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "TD fallback chat" },
    });
    assert.equal(fbChat.status, 200);
    assert.equal((await tableStub._storage.get("state")).tournamentId, tournamentId);

    // 9b. /td-undo-bid
    await resetFallbackState({
      phase: "BIDDING",
      auction: [{ seat: "N", call: "1♠" }],
      turn: "O",
      trick: [],
      completedTricks: [],
    });
    const fbUndoBid = await reqJson(tableStub, "/td-undo-bid", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
    });
    assert.equal(fbUndoBid.status, 200);
    assert.equal((await tableStub._storage.get("state")).tournamentId, tournamentId);

    // 9c. /td-undo-card
    await resetFallbackState({
      phase: "PLAYING",
      contract: { level: 1, strain: "♠", doubled: 0, by: "N" },
      declarer: "N",
      dummySeat: "Z",
      dummyRevealed: true,
      turn: "Z",
      trick: [{ seat: "O", card: "♠V" }],
      completedTricks: [],
      tricksWon: { NS: 0, EW: 0 },
      hands: {
        N: ["♠A", "♠H"],
        O: ["♠8", "♠5"],
        Z: ["♠B", "♠9"],
        W: ["♠10", "♠7"],
      },
    });
    const fbUndoCard = await reqJson(tableStub, "/td-undo-card", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
    });
    assert.equal(fbUndoCard.status, 200);
    assert.equal((await tableStub._storage.get("state")).tournamentId, tournamentId);

    // 9d. /td-call/resolve
    await resetFallbackState({
      activeTdCall: {
        id: callRes.data.tdCall.id,
        reason: "Vraag",
        seat: "N",
        board: 1,
        round: 1,
        createdAt: Date.now(),
        status: "ACTIVE",
      },
    });
    const fbResolve = await reqJson(tableStub, "/td-call/resolve", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { resolution: "Opgelost via fallback" },
    });
    assert.equal(fbResolve.status, 200);
    assert.equal((await tableStub._storage.get("state")).tournamentId, tournamentId);

    // 9e. /init zonder tournamentId/managedByTournament zet beide op basis van <tournamentId>-T2
    const autoTableId = `${tournamentId}-T2`;
    const autoStub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(autoTableId));
    const autoInit = await reqJson(autoStub, "/init", {
      method: "POST",
      headers: { "X-Admin-Key": "test-admin-key" },
      body: { tableId: autoTableId },
    });
    assert.equal(autoInit.status, 200);
    const autoState = await autoStub._storage.get("state");
    assert.equal(autoState.tournamentId, tournamentId);
    assert.equal(autoState.lifecycle.managedByTournament, true);

    // 10. Regressietest: bestaande toernooitafel <tournamentId>-T1 geladen uit storage
    //     met lifecycle.managedByTournament: false en tournamentId: undefined
    //     moet automatisch gerepareerd worden en /td-call, /td-chat en /td-call/resolve accepteren.
    const legacySeed = structuredClone(fbBase);
    legacySeed.tableId = `${tournamentId}-T1`;
    delete legacySeed.tournamentId;
    legacySeed.activeTdCall = null;
    legacySeed.lifecycle = {
      state: "active",
      lastActivityAt: Date.now(),
      managedByTournament: false,
    };
    await tableStub._storage.put("state", legacySeed);

    const legacyCall = await reqJson(tableStub, "/td-call", {
      method: "POST",
      headers: { "X-Participant-Token": p1Token },
      body: { reason: "Legacy tabel TD-oproep" },
    });
    assert.equal(legacyCall.status, 200, `Legacy /td-call gaf ${legacyCall.status}: ${JSON.stringify(legacyCall.data)}`);

    const legacyAfterCall = await tableStub._storage.get("state");
    assert.equal(legacyAfterCall.tournamentId, tournamentId);
    assert.equal(legacyAfterCall.lifecycle.managedByTournament, true);

    const legacyChat = await reqJson(tableStub, "/td-chat", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { text: "TD reactie op legacy tafel" },
    });
    assert.equal(legacyChat.status, 200, `Legacy /td-chat gaf ${legacyChat.status}: ${JSON.stringify(legacyChat.data)}`);

    const legacyResolve = await reqJson(tableStub, "/td-call/resolve", {
      method: "POST",
      headers: { "X-TD-Token": tdToken },
      body: { resolution: "Afgehandeld op legacy tafel" },
    });
    assert.equal(legacyResolve.status, 200, `Legacy /td-call/resolve gaf ${legacyResolve.status}: ${JSON.stringify(legacyResolve.data)}`);

    // Controleer dat casual tafel casual-1 nog steeds managedByTournament: false blijft
    const casualState = await casualStub._storage.get("state");
    assert.equal(casualState.lifecycle.managedByTournament, false);
    assert.equal(casualState.tournamentId, undefined);

    console.log("ALLE TD-ACTIE UNIT-TESTS GESLAAGD");
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
