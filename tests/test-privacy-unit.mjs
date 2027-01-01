// tests/test-privacy-unit.mjs
// Draaien met:
//   node tests/test-privacy-unit.mjs
// Compileert src/privacy.ts via esbuild (al aanwezig in devDependencies) en test
// serializeSnapshotForClient, sanitizeEventPayload en serializeTableInfo zonder netwerk/Wrangler.

import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = resolve(import.meta.dirname, "..");

async function loadPrivacyModule() {
  const result = await build({
    entryPoints: [join(rootDir, "src", "privacy.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  });
  const dir = await mkdtemp(join(tmpdir(), "mybridge-privacy-test-"));
  const outFile = join(dir, "privacy.mjs");
  await writeFile(outFile, result.outputFiles[0].text, "utf8");
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function makeBaseState(overrides = {}) {
  return {
    tableId: "tbl-privacy-1",
    title: "Privacy Testtafel",
    isOpen: true,
    tokens: {
      N: "tok_N_secret_111",
      O: "tok_O_secret_222",
      Z: "tok_Z_secret_333",
      W: "tok_W_secret_444",
      spec: "tok_spec_secret_555",
    },
    seq: 12,
    boardNo: 1,
    phase: "BIDDING",
    dealer: "N",
    declarer: null,
    dummySeat: null,
    dummyRevealed: false,
    turn: "N",
    auction: [{ seat: "N", call: "1SA", alert: true, alertText: "15-17 HCP geheim" }],
    hands: {
      N: ["♠A", "♥A", "♦A"],
      O: ["♠H", "♥H", "♦H"],
      Z: ["♠V", "♥V", "♦V"],
      W: ["♠B", "♥B", "♦B"],
    },
    trick: [],
    tricksWon: { NS: 0, EW: 0 },
    seats: {
      N: { name: "Noord", isRobot: false },
      O: { name: "Bot O", isRobot: true },
      Z: { name: "Zuid", isRobot: false },
      W: { name: "Bot W", isRobot: true },
    },
    robotMeta: {
      executors: { O: "N", W: "Z" },
      epoch: 1,
    },
    ...overrides,
  };
}

function assertNoTokensInObject(obj, tokens) {
  const serialized = JSON.stringify(obj);
  for (const [role, tok] of Object.entries(tokens)) {
    assert.ok(!serialized.includes(tok), `Geheim token voor ${role} gelekt in payload: ${serialized}`);
  }
  assert.ok(!serialized.includes('"tokens"'), "Sleutel 'tokens' mag niet voorkomen in payload");
}

async function main() {
  const { mod, cleanup } = await loadPrivacyModule();
  try {
    const {
      serializeSnapshotForClient,
      sanitizeEventPayload,
      serializeTableInfo,
      serializeTableSummary,
      sanitizeAlertText,
      sanitizeChatText,
      sanitizeExplanationText,
      sanitizePbnLabel,
      sanitizePbnMeta,
      sanitizePbnBoardResult,
      canViewBidAlert,
      timingSafeEqual,
    } = mod;

    // (a) Speler ziet eigen hand + alleen executorHands van eigen bot, nooit andermans bot of stoel
    {
      const state = makeBaseState();
      const snapN = serializeSnapshotForClient(state, "N");
      const snapZ = serializeSnapshotForClient(state, "Z");

      assert.deepEqual(snapN.hand, state.hands.N);
      assert.deepEqual(snapN.executorHands, { O: state.hands.O });
      assert.equal(snapN.executorHands?.W, undefined, "N mag geen executorHands van Z's bot W zien");
      assert.equal(snapN.dummy, undefined);
      assert.equal(snapN.declarerHand, undefined);
      assertNoTokensInObject(snapN, state.tokens);
      assert.equal(snapN.auction[0]?.alert, true);
      assert.equal(snapN.auction[0]?.alertText, "15-17 HCP geheim", "bieder N mag eigen alertText zien");

      const snapO = serializeSnapshotForClient(state, "O");
      const snapW = serializeSnapshotForClient(state, "W");
      assert.equal(snapO.auction[0]?.alertText, "15-17 HCP geheim", "tegenstander O mag alertText zien");
      assert.equal(snapW.auction[0]?.alertText, "15-17 HCP geheim", "tegenstander W mag alertText zien");

      assert.deepEqual(snapZ.hand, state.hands.Z);
      assert.deepEqual(snapZ.executorHands, { W: state.hands.W });
      assert.equal(snapZ.executorHands?.O, undefined, "Z mag geen executorHands van N's bot O zien");
      assert.equal(snapZ.auction[0]?.alert, true, "partner Z ziet wel alert-vlag");
      assert.equal("alertText" in snapZ.auction[0], false, "partner Z mag geen alertText zien");
      assertNoTokensInObject(snapZ, state.tokens);

      // Defensieve kopie: muteren van snapshot-arrays muteert state niet
      snapN.hand.push("♣2");
      snapN.executorHands.O.push("♣3");
      assert.equal(state.hands.N.length, 3);
      assert.equal(state.hands.O.length, 3);
      console.log("UNIT A1. Speler ziet alleen eigen hand en eigen robot-executorHands OK");
    }

    // (a2) Executor-wissel / epoch: oude executor verliest direct toegang in eerstvolgende snapshot
    {
      const stateBefore = makeBaseState({
        robotMeta: { executors: { O: "N" }, epoch: 1 },
        seats: {
          N: { name: "Noord", isRobot: false },
          O: { name: "Bot O", isRobot: true },
          Z: { name: "Zuid", isRobot: false },
          W: { name: "West", isRobot: false },
        },
      });
      const snapNBefore = serializeSnapshotForClient(stateBefore, "N");
      assert.deepEqual(snapNBefore.executorHands, { O: stateBefore.hands.O });

      // Bot O wordt overgezet naar Z (epoch 2)
      const stateAfter = makeBaseState({
        robotMeta: { executors: { O: "Z" }, epoch: 2 },
        seats: stateBefore.seats,
      });
      const snapNAfter = serializeSnapshotForClient(stateAfter, "N");
      const snapZAfter = serializeSnapshotForClient(stateAfter, "Z");

      assert.equal(snapNAfter.robotMeta?.epoch, 2);
      assert.deepEqual(snapNAfter.executorHands, {}, "Oude executor krijgt lege executorHands ({}) om lokale cache te wissen");
      assert.equal(snapNAfter.executorHands?.O, undefined);
      assert.deepEqual(snapZAfter.executorHands, { O: stateAfter.hands.O });
      console.log("UNIT A2. Executor-wissel + epoch trekt oude toegang direct in OK");
    }

    // (a3) Geen executorHands in WAITING_FOR_PLAYERS en geen vervuilde niet-robot entries in robotMeta
    {
      const stateWaiting = makeBaseState({
        phase: "WAITING_FOR_PLAYERS",
        robotMeta: { executors: { O: "N", Z: "N" }, epoch: 1 }, // Z is geen robot
      });
      const snapN = serializeSnapshotForClient(stateWaiting, "N");
      assert.equal(snapN.executorHands, undefined);
      assert.deepEqual(snapN.robotMeta?.executors, { O: "N" }, "Niet-robot Z moet uit robotMeta.executors gefilterd worden");
      console.log("UNIT A3. WAITING_FOR_PLAYERS en robotMeta-sanitatie OK");
    }

    // (b) Toeschouwer (spec): geen hand, geen executorHands, geen declarerHand; dummy alleen wanneer open
    {
      const stateOpeningLead = makeBaseState({
        phase: "OPENING_LEAD",
        declarer: "N",
        dummySeat: "Z",
        dummyRevealed: false,
        turn: "O",
      });
      const snapSpecBefore = serializeSnapshotForClient(stateOpeningLead, "spec");
      assert.deepEqual(snapSpecBefore.hand, []);
      assert.equal(snapSpecBefore.executorHands, undefined);
      assert.equal(snapSpecBefore.dummy, undefined, "spec mag dummy niet zien voor uitkomst");
      assert.equal(snapSpecBefore.declarerHand, undefined);
      assertNoTokensInObject(snapSpecBefore, stateOpeningLead.tokens);
      for (const card of [...stateOpeningLead.hands.N, ...stateOpeningLead.hands.O, ...stateOpeningLead.hands.Z, ...stateOpeningLead.hands.W]) {
        assert.ok(!JSON.stringify(snapSpecBefore).includes(card), `Verborgen kaart ${card} gelekt aan spec`);
      }

      // Na uitkomst: dummy open
      const statePlaying = makeBaseState({
        phase: "PLAYING",
        declarer: "N",
        dummySeat: "Z",
        dummyRevealed: true,
        turn: "Z",
      });
      const snapSpecAfter = serializeSnapshotForClient(statePlaying, "spec");
      assert.deepEqual(snapSpecAfter.hand, []);
      assert.equal(snapSpecAfter.executorHands, undefined);
      assert.deepEqual(snapSpecAfter.dummy, statePlaying.hands.Z, "spec mag open dummy wel zien");
      assert.equal(snapSpecAfter.declarerHand, undefined, "spec mag declarerHand nooit zien");
      for (const card of [...statePlaying.hands.N, ...statePlaying.hands.O, ...statePlaying.hands.W]) {
        assert.ok(!JSON.stringify(snapSpecAfter).includes(card), `Verborgen kaart ${card} gelekt aan spec tijdens spelen`);
      }

      // Dummy-speler Z ziet wel declarerHand zodra dummy open is, maar niet eigen dummy-veld dubbel
      const snapDummy = serializeSnapshotForClient(statePlaying, "Z");
      assert.deepEqual(snapDummy.hand, statePlaying.hands.Z);
      assert.equal(snapDummy.dummy, undefined);
      assert.deepEqual(snapDummy.declarerHand, statePlaying.hands.N);

      // Unauthenticated (null) ziet ook geen kaarten
      const snapNull = serializeSnapshotForClient(stateOpeningLead, null);
      assert.deepEqual(snapNull.hand, []);
      assert.equal(snapNull.executorHands, undefined);
      assert.equal(snapNull.dummy, undefined);
      console.log("UNIT B. Spectator (spec) en dummy-zichtbaarheid OK");
    }

    // (c) Event-sanitatie en /info lekken geen hands, executorHands of tokens
    {
      const dirtyBid = sanitizeEventPayload("bid_made", {
        seat: "N",
        call: "1SA",
        alert: true,
        alertText: "Geheim",
        hands: { N: ["♠A"] },
        executorHands: { O: ["♠H"] },
        token: "tok_N_secret_111",
        tokens: { N: "tok_N_secret_111" },
        phase: "BIDDING",
        nextTurn: "O",
      });
      assert.deepEqual(dirtyBid, {
        seat: "N",
        call: "1SA",
        alert: true,
        phase: "BIDDING",
        nextTurn: "O",
      });

      const dirtyDummy = sanitizeEventPayload("dummy_shown", {
        dummySeat: "Z",
        cards: ["♠V", "♥V"],
        hands: { N: ["♠A"] },
        declarerHand: ["♠A"],
        executorHands: { O: ["♠H"] },
        token: "tok_Z_secret_333",
      });
      assert.deepEqual(dirtyDummy, {
        dummySeat: "Z",
        cards: ["♠V", "♥V"],
      });

      const dirtyCard = sanitizeEventPayload("card_played", {
        seat: "O",
        card: "♠H",
        trickLen: 1,
        nextTurn: "Z",
        phase: "PLAYING",
        hands: { W: ["♠B"] },
        token: "tok_O_secret_222",
      });
      assert.deepEqual(dirtyCard, {
        seat: "O",
        card: "♠H",
        trickLen: 1,
        nextTurn: "Z",
        phase: "PLAYING",
      });

      const dirtySeat = sanitizeEventPayload("seat_changed", {
        seat: "O",
        connected: false,
        name: "Bot O",
        isRobot: true,
        token: "tok_O_secret_222",
        executorHands: { O: ["♠H"] },
      });
      assert.deepEqual(dirtySeat, {
        seat: "O",
        connected: false,
        name: "Bot O",
        isRobot: true,
      });

      const dirtyClaim = sanitizeEventPayload("claim_proposed", {
        by: "N",
        tricks: 5,
        explanation: "Rest hoog",
        hands: { N: ["♠A"] },
        token: "tok_N_secret_111",
      });
      assert.deepEqual(dirtyClaim, {
        by: "N",
        tricks: 5,
        explanation: "Rest hoog",
      });

      const state = makeBaseState();
      const info = serializeTableInfo(state);
      assertNoTokensInObject(info, state.tokens);
      assert.equal("hands" in info, false);
      assert.equal("executorHands" in info, false);
      assert.equal(info.tableId, state.tableId);
      assert.equal(info.seats.N.occupied, true);
      assert.equal(info.seats.O.isRobot, true);
      assert.equal(info.seats.O.occupied, false);

      const dirtyBidEx = sanitizeEventPayload("bid_explanation", {
        bidIndex: 0,
        bidSeat: "N",
        by: "N",
        explanation: "Geheime uitleg",
        hands: { N: ["♠A"] },
      });
      assert.deepEqual(dirtyBidEx, {
        bidIndex: 0,
        bidSeat: "N",
        by: "N",
      });

      assert.equal(sanitizeAlertText(false, "Mag niet"), undefined);
      assert.equal(sanitizeAlertText(undefined, "Mag niet"), undefined);
      assert.equal(sanitizeAlertText(true, "   \u0000\u0007  "), undefined);
      assert.equal(sanitizeAlertText(true, "  12-14\n\tgebalanceerd  "), "12-14gebalanceerd");
      assert.equal(sanitizeAlertText(true, "a".repeat(200))?.length, 140);
      assert.equal(sanitizeExplanationText("  test\u001f  "), "test");
      assert.equal(canViewBidAlert("N", "N"), true);
      assert.equal(canViewBidAlert("O", "N"), true);
      assert.equal(canViewBidAlert("W", "N"), true);
      assert.equal(canViewBidAlert("Z", "N"), false);
      assert.equal(canViewBidAlert(null, "N"), false);

      const stateAlertEx = makeBaseState({
        auction: [{ seat: "N", call: "1SA", alert: true, alertText: "12-14", explanation: "Kan 5-kaart hoog hebben" }],
      });
      assert.equal(serializeSnapshotForClient(stateAlertEx, "N").auction[0]?.explanation, "Kan 5-kaart hoog hebben");
      assert.equal(serializeSnapshotForClient(stateAlertEx, "O").auction[0]?.explanation, "Kan 5-kaart hoog hebben");
      assert.equal("explanation" in serializeSnapshotForClient(stateAlertEx, "Z").auction[0], false);
      assert.equal("explanation" in serializeSnapshotForClient(stateAlertEx, "spec").auction[0], false);
      assert.equal("alertText" in serializeSnapshotForClient(stateAlertEx, "spec").auction[0], false);
      assert.equal(serializeSnapshotForClient(stateAlertEx, "spec").auction[0]?.alert, true);

      assert.equal(timingSafeEqual("abc123", "abc123"), true);
      assert.equal(timingSafeEqual("abc123", "abc124"), false);
      assert.equal(timingSafeEqual("abc", "abcd"), false);
      console.log("UNIT C. Event-sanitatie, /info-serialisatie en timingSafeEqual OK");
    }

    // (d) Casual leave & inactivity timeout event-sanitatie en snapshot-velden
    {
      const seatLeft = sanitizeEventPayload("seat_changed", {
        seat: "Z",
        connected: false,
        isRobot: true,
        name: "Bot Z",
        left: true,
        reason: "timeout",
        token: "tok_Z_secret_333",
      });
      assert.deepEqual(seatLeft, {
        seat: "Z",
        connected: false,
        isRobot: true,
        name: "Bot Z",
        left: true,
        reason: "timeout",
      });

      const warnEv = sanitizeEventPayload("turn_timeout_warning", {
        seat: "N",
        deadlineAt: 1700000180000,
        remainingMs: 30000,
        msSinceTurnStarted: 150000,
        hands: { N: ["♠A"] },
      });
      assert.deepEqual(warnEv, {
        seat: "N",
        deadlineAt: 1700000180000,
        remainingMs: 30000,
        msSinceTurnStarted: 150000,
      });

      const timeoutEv = sanitizeEventPayload("turn_timeout", {
        seat: "N",
        action: "bot_takeover",
        msSinceTurnStarted: 180000,
        token: "tok_N_secret_111",
      });
      assert.deepEqual(timeoutEv, {
        seat: "N",
        action: "bot_takeover",
        msSinceTurnStarted: 180000,
      });

      const snapWithTimer = serializeSnapshotForClient(
        makeBaseState({ turnStartedAt: 1700000000000, turnTimeoutAt: 1700000180000 }),
        "N"
      );
      assert.equal(snapWithTimer.turnStartedAt, 1700000000000);
      assert.equal(snapWithTimer.turnTimeoutAt, 1700000180000);

      const snapNoTimer = serializeSnapshotForClient(makeBaseState(), "N");
      assert.equal("turnStartedAt" in snapNoTimer, false);
      assert.equal("turnTimeoutAt" in snapNoTimer, false);
      console.log("UNIT D. Leave & inactivity-timeout sanitatie en snapshot-velden OK");
    }

    // --- UNIT E: Casual tafelchat sanitatie, allowlist & snapshot ---
    {
      assert.equal(sanitizeChatText(""), null);
      assert.equal(sanitizeChatText("   \n\t\r\u0000\u001F\u007F  "), null);
      assert.equal(sanitizeChatText(123), null);
      assert.equal(sanitizeChatText("  Hallo\u0000\u0007 wereld!\u007F  "), "Hallo wereld!");
      const longChat = "a".repeat(260);
      const cleanedLongChat = sanitizeChatText(longChat);
      assert.equal(cleanedLongChat.length, 240);

      const chatEv = sanitizeEventPayload("chat_message", {
        id: "c1",
        seat: "N",
        name: "Noord",
        text: "Goed gespeeld!",
        ts: 1700000000000,
        msSinceTurnStarted: 1234,
        token: "tok_N_secret_111",
        hands: { N: ["♠A"] },
        extra: "mag-niet",
      });
      assert.deepEqual(chatEv, {
        id: "c1",
        seat: "N",
        name: "Noord",
        text: "Goed gespeeld!",
        ts: 1700000000000,
      });

      const manyMessages = Array.from({ length: 60 }, (_, i) => ({
        id: `m-${i}`,
        seat: "N",
        name: "Noord",
        text: `Bericht\u0000 ${i}`,
        ts: 1700000000000 + i,
        token: "tok_N_secret_111",
        secretField: "nope",
      }));
      const casualSnap = serializeSnapshotForClient(
        makeBaseState({ lifecycle: { managedByTournament: false }, chat: manyMessages }),
        "spec"
      );
      assert.equal(casualSnap.chat.length, 50);
      assert.equal(casualSnap.chat[0].id, "m-10");
      assert.equal(casualSnap.chat[49].id, "m-59");
      assert.equal(casualSnap.chat[49].text, "Bericht 59");
      assert.deepEqual(Object.keys(casualSnap.chat[49]).sort(), ["id", "name", "seat", "text", "ts"]);

      const tournamentEmptySnap = serializeSnapshotForClient(
        makeBaseState({ lifecycle: { managedByTournament: true }, chat: [] }),
        "N"
      );
      assert.equal("chat" in tournamentEmptySnap, false);

      const tournamentHistorySnap = serializeSnapshotForClient(
        makeBaseState({
          lifecycle: { managedByTournament: true },
          chat: [
            ...manyMessages,
            {
              id: "td-1",
              seat: "TD",
              name: "Hoofdarbiter",
              text: "Arbiter kijkt mee",
              ts: 1700000001000,
              token: "tdk_secret",
            },
          ],
        }),
        "N"
      );
      assert.equal(tournamentHistorySnap.chat.length, 50);
      assert.equal(tournamentHistorySnap.chat[49].seat, "TD");
      assert.deepEqual(Object.keys(tournamentHistorySnap.chat[49]).sort(), [
        "id",
        "name",
        "seat",
        "text",
        "ts",
      ]);
      console.log("UNIT E. Casual & TD-chat sanitatie, allowlist & snapshot OK");
    }

    // --- UNIT F: PBN-metadata sanitatie, event-allowlist & snapshot-privacy ---
    {
      assert.equal(sanitizePbnLabel(""), undefined);
      assert.equal(sanitizePbnLabel("  \u0000\u0007  "), undefined);
      assert.equal(sanitizePbnLabel(123), undefined);
      assert.equal(sanitizePbnLabel("a".repeat(150))?.length, 120);
      assert.equal(sanitizePbnLabel("  Clubavond\u0000 12 dec  "), "Clubavond 12 dec");

      const dirtyMeta = sanitizePbnMeta({
        label: "Clubavond 12 dec — Paar 7",
        totalBoards: 2,
        currentBoardIndex: 0,
        boardNumbers: [5, 6, "bad", -1],
        boards: [{ hands: { N: ["♠A"] }, originalResult: "4♠=" }],
        hands: { N: ["♠A"] },
        originalResult: "3SA+1",
      });
      assert.deepEqual(dirtyMeta, {
        label: "Clubavond 12 dec — Paar 7",
        totalBoards: 2,
        currentBoardIndex: 0,
        boardNumbers: [5, 6],
      });

      const pbnLoadedEv = sanitizeEventPayload("pbn_loaded", {
        label: "Clubavond",
        totalBoards: 2,
        boardNumbers: [5, 6],
        loadedBy: "N",
        hands: { N: ["♠A"] },
        boards: [{ boardNo: 5 }],
        originalResult: "4♠=",
        token: "tok_N_secret_111",
      });
      assert.deepEqual(pbnLoadedEv, {
        label: "Clubavond",
        totalBoards: 2,
        boardNumbers: [5, 6],
        loadedBy: "N",
      });

      const pbnClearedEv = sanitizeEventPayload("pbn_cleared", {
        clearedBy: "Z",
        hands: { N: ["♠A"] },
        token: "tok_Z_secret_333",
      });
      assert.deepEqual(pbnClearedEv, { clearedBy: "Z" });

      const snapPbnCasual = serializeSnapshotForClient(
        makeBaseState({
          lifecycle: { managedByTournament: false },
          vulnerable: "EW",
          pbnMeta: {
            label: "Clubavond",
            totalBoards: 2,
            currentBoardIndex: 0,
            boardNumbers: [5, 6],
            hands: { O: ["♠H"] },
            originalContract: "4♥",
          },
        }),
        "spec"
      );
      assert.equal(snapPbnCasual.vulnerable, "EW");
      assert.deepEqual(snapPbnCasual.pbnMeta, {
        label: "Clubavond",
        totalBoards: 2,
        currentBoardIndex: 0,
        boardNumbers: [5, 6],
      });

      const snapPbnTournament = serializeSnapshotForClient(
        makeBaseState({
          lifecycle: { managedByTournament: true },
          pbnMeta: { totalBoards: 2, currentBoardIndex: 0, boardNumbers: [1, 2] },
        }),
        "N"
      );
      assert.equal("pbnMeta" in snapPbnTournament, false);
      console.log("UNIT F. PBN-metadata sanitatie, allowlist & snapshot-privacy OK");
    }

    // --- UNIT G: PBN original board result privacy-gate ---
    {
      const sampleResult = {
        boardNo: 10,
        originalOrientation: "EW",
        originalContract: "3♥",
        originalDeclarer: "W",
        originalResult: "-1",
        originalScore: -50,
        secretExtra: "mag-niet",
      };

      const hiddenPhases = [
        "WAITING_FOR_PLAYERS",
        "READY_FOR_BOARD",
        "BIDDING",
        "OPENING_LEAD",
        "PLAYING",
        "PAUSED",
      ];
      for (const phase of hiddenPhases) {
        assert.equal(sanitizePbnBoardResult(sampleResult, phase, 10), undefined, phase);
        const snap = serializeSnapshotForClient(
          makeBaseState({
            boardNo: 10,
            phase,
            lifecycle: { managedByTournament: false },
            pbnBoardResult: sampleResult,
          }),
          "N"
        );
        assert.equal("pbnBoardResult" in snap, false, `Geen pbnBoardResult verwacht in ${phase}`);
        assert.ok(!JSON.stringify(snap).includes("3♥"), `Geen spoiler in ${phase}`);
        assert.ok(!JSON.stringify(snap).includes("originalContract"), `Geen spoiler-key in ${phase}`);
      }

      // Verkeerd boardNo → ook undefined
      assert.equal(sanitizePbnBoardResult(sampleResult, "BOARD_FINISHED", 11), undefined);
      // Leeg object zonder original*-velden → undefined
      assert.equal(sanitizePbnBoardResult({ boardNo: 10 }, "BOARD_FINISHED", 10), undefined);
      // Ongeldige waarden → weggefilterd
      assert.deepEqual(
        sanitizePbnBoardResult(
          {
            boardNo: 10,
            originalOrientation: "XX",
            originalContract: "  3♥\u0000 ",
            originalDeclarer: "W",
            originalResult: "-1",
            originalScore: Number.NaN,
          },
          "BOARD_FINISHED",
          10
        ),
        {
          boardNo: 10,
          originalContract: "3♥",
          originalDeclarer: "W",
          originalResult: "-1",
        }
      );

      // BOARD_FINISHED + matchend boardNo → wél zichtbaar (casual)
      const finishedSnap = serializeSnapshotForClient(
        makeBaseState({
          boardNo: 10,
          phase: "BOARD_FINISHED",
          lifecycle: { managedByTournament: false },
          pbnBoardResult: sampleResult,
        }),
        "spec"
      );
      assert.deepEqual(finishedSnap.pbnBoardResult, {
        boardNo: 10,
        originalOrientation: "EW",
        originalContract: "3♥",
        originalDeclarer: "W",
        originalResult: "-1",
        originalScore: -50,
      });

      // Toernooitafel → nooit pbnBoardResult
      const finishedTournamentSnap = serializeSnapshotForClient(
        makeBaseState({
          boardNo: 10,
          phase: "BOARD_FINISHED",
          lifecycle: { managedByTournament: true },
          pbnBoardResult: sampleResult,
        }),
        "N"
      );
      assert.equal("pbnBoardResult" in finishedTournamentSnap, false);

      // board_finished event-sanitatie
      const finishedEv = sanitizeEventPayload("board_finished", {
        boardNo: 10,
        passedOut: true,
        tricksWon: { NS: 0, EW: 0 },
        pbnBoardResult: sampleResult,
      });
      assert.deepEqual(finishedEv.pbnBoardResult, {
        boardNo: 10,
        originalOrientation: "EW",
        originalContract: "3♥",
        originalDeclarer: "W",
        originalResult: "-1",
        originalScore: -50,
      });

      const finishedEvMismatch = sanitizeEventPayload("board_finished", {
        boardNo: 99,
        passedOut: true,
        tricksWon: { NS: 0, EW: 0 },
        pbnBoardResult: sampleResult,
      });
      assert.equal("pbnBoardResult" in finishedEvMismatch, false);

      console.log("UNIT G. PBN original board result privacy-gate OK");
    }

    // --- UNIT H: Sessieoverzicht /summary sanitatie ---
    {
      const summary = serializeTableSummary({
        tableId: "tbl-summary-1",
        pbnMeta: { label: "  Clubavond\u0000 Maandag  ", totalBoards: 4, currentBoardIndex: 1, boardNumbers: [1, 2, 3, 4] },
        boardHistory: [
          {
            boardNo: 1,
            dealer: "N",
            vulnerable: "none",
            contract: "4♠",
            declarer: "N",
            tricksWon: { NS: 11, EW: 2 },
            result: "+1",
            nsScore: 450,
            finishedAt: 1000,
            hands: { N: ["♠A"] },
            tokens: { N: "secret" },
            pbnBoardResult: {
              boardNo: 1,
              originalOrientation: "NS",
              originalContract: "4♠",
              originalDeclarer: "N",
              originalResult: "=",
              originalScore: 420,
            },
          },
          {
            boardNo: 2,
            dealer: "O",
            vulnerable: "NS",
            contract: null,
            declarer: null,
            tricksWon: { NS: 0, EW: 0 },
            result: "Rondpas",
            nsScore: 0,
            finishedAt: 2000,
          },
        ],
      });

      assert.equal(summary.ok, true);
      assert.equal(summary.tableId, "tbl-summary-1");
      assert.equal(summary.pbnLabel, "Clubavond Maandag");
      assert.equal(summary.totalBoardsPlayed, 2);
      assert.equal(summary.totalNsScore, 450);
      assert.equal(summary.boards.length, 2);
      assert.equal("hands" in summary.boards[0], false);
      assert.equal("tokens" in summary.boards[0], false);
      assert.deepEqual(summary.boards[0].pbnBoardResult, {
        boardNo: 1,
        originalOrientation: "NS",
        originalContract: "4♠",
        originalDeclarer: "N",
        originalResult: "=",
        originalScore: 420,
      });

      // Toernooitafel → geen pbnLabel en geen pbnBoardResult
      const tourneySummary = serializeTableSummary({
        tableId: "tbl-summary-tourney",
        managedByTournament: true,
        pbnMeta: { label: "Geheim", totalBoards: 2, currentBoardIndex: 0, boardNumbers: [1, 2] },
        boardHistory: [
          {
            boardNo: 1,
            dealer: "N",
            vulnerable: "none",
            contract: "3SA",
            declarer: "Z",
            tricksWon: { NS: 9, EW: 4 },
            result: "=",
            nsScore: 400,
            finishedAt: 1500,
            pbnBoardResult: {
              boardNo: 1,
              originalContract: "3SA",
              originalScore: 400,
            },
          },
        ],
      });
      assert.equal("pbnLabel" in tourneySummary, false);
      assert.equal("pbnBoardResult" in tourneySummary.boards[0], false);

      console.log("UNIT H. Sessieoverzicht /summary sanitatie OK");
    }

    console.log("ALLE PRIVACY & ANTI-CHEAT UNIT-TESTS GESLAAGD");
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
