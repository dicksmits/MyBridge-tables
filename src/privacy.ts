import type {
  ChatMessage,
  CompletedBoardSummary,
  PbnBoardResult,
  PbnMeta,
  RobotExecutorMap,
  Role,
  Seat,
  ServerMessage,
  SnapshotRobotMeta,
  StoredEvent,
  TablePhase,
  TdAnnouncement,
  TdCallState,
  TdStatusMessage,
  TrickCard,
  Vulnerability,
} from "./protocol";
import { vulnerabilityForBoard } from "./scoring";
import { SEATS, sideOf, type AuctionEntry } from "./tableEngine";

export type SnapshotServerMessage = Extract<ServerMessage, { type: "snapshot" }>;

export interface SnapshotSourceState {
  seq: number;
  boardNo: number;
  phase: TablePhase;
  dealer: Seat;
  declarer: Seat | null;
  dummySeat: Seat | null;
  dummyRevealed: boolean;
  turn: Seat | null;
  auction: AuctionEntry[];
  hands: Record<Seat, string[]>;
  trick: TrickCard[];
  tricksWon: { NS: number; EW: number };
  seats: Record<Seat, { name?: string; isRobot: boolean }>;
  robotMeta?: SnapshotRobotMeta;
  turnStartedAt?: number | null;
  turnTimeoutAt?: number | null;
  managedByTournament?: boolean;
  lifecycle?: { managedByTournament?: boolean };
  chat?: ChatMessage[];
  vulnerable?: Vulnerability;
  pbnMeta?: PbnMeta;
  pbnBoardResult?: PbnBoardResult;
  activeTdCall?: TdCallState | null;
  tdStatusMessage?: TdStatusMessage | null;
  tdAnnouncement?: TdAnnouncement | null;
}

export interface TableInfoSourceState {
  tableId: string;
  title?: string;
  isOpen?: boolean;
  managedByTournament?: boolean;
  lifecycle?: { managedByTournament?: boolean };
  boardNo: number;
  phase: TablePhase;
  seats: Record<Seat, { name?: string; isRobot: boolean }>;
}

export interface SummarySourceState {
  tableId: string;
  managedByTournament?: boolean;
  lifecycle?: { managedByTournament?: boolean };
  pbnMeta?: PbnMeta;
  boardHistory?: CompletedBoardSummary[];
}

const PRE_PLAY_PHASES: ReadonlySet<TablePhase> = new Set([
  "WAITING_FOR_PLAYERS",
  "READY_FOR_BOARD",
  "BIDDING",
  "OPENING_LEAD",
]);

const NO_EXECUTOR_HANDS_PHASES: ReadonlySet<TablePhase> = new Set([
  "WAITING_FOR_PLAYERS",
  "READY_FOR_BOARD",
]);

const FORBIDDEN_EVENT_KEYS: ReadonlySet<string> = new Set([
  "hands",
  "hand",
  "executorHands",
  "declarerHand",
  "tokens",
  "token",
  "tableToken",
  "tableTokens",
  "player1Token",
  "player2Token",
  "passwordHash",
  "passwordSalt",
  "adminKey",
  "alertText",
]);

const ALLOWED_EVENT_KEYS: Record<StoredEvent["eventType"], ReadonlySet<string>> = {
  seat_changed: new Set([
    "seat",
    "connected",
    "name",
    "isRobot",
    "replaced",
    "reset",
    "left",
    "reason",
    "boardNo",
    "phase",
    "msSinceTurnStarted",
  ]),
  board_started: new Set(["boardNo", "dealer", "msSinceTurnStarted"]),
  bid_made: new Set(["seat", "call", "alert", "phase", "declarer", "nextTurn", "msSinceTurnStarted"]),
  dummy_shown: new Set(["dummySeat", "cards", "msSinceTurnStarted"]),
  card_played: new Set(["seat", "card", "trickLen", "nextTurn", "phase", "msSinceTurnStarted"]),
  trick_won: new Set(["winner", "tricksWon", "msSinceTurnStarted"]),
  board_finished: new Set([
    "boardNo",
    "passedOut",
    "contract",
    "declarer",
    "doubled",
    "tricksWon",
    "vulnerable",
    "scoreNS",
    "source",
    "pbnBoardResult",
    "msSinceTurnStarted",
  ]),
  claim_proposed: new Set(["by", "tricks", "explanation", "msSinceTurnStarted"]),
  claim_response: new Set(["seat", "accept", "msSinceTurnStarted"]),
  claim_resolved: new Set(["accepted", "by", "tricks", "tricksWon", "msSinceTurnStarted"]),
  explanation_requested: new Set(["bidIndex", "bidSeat", "requestedBy", "question", "msSinceTurnStarted"]),
  bid_explanation: new Set(["bidIndex", "bidSeat", "by", "msSinceTurnStarted"]),
  turn_timeout_warning: new Set(["seat", "deadlineAt", "remainingMs", "msSinceTurnStarted"]),
  turn_timeout: new Set(["seat", "action", "msSinceTurnStarted"]),
  chat_message: new Set(["id", "seat", "name", "text", "ts"]),
  pbn_loaded: new Set(["label", "totalBoards", "boardNumbers", "loadedBy", "msSinceTurnStarted"]),
  pbn_cleared: new Set(["clearedBy", "msSinceTurnStarted"]),
  td_call_created: new Set([
    "id",
    "seat",
    "board",
    "round",
    "reason",
    "note",
    "status",
    "createdAt",
    "systemMessage",
  ]),
  td_call_resolved: new Set([
    "id",
    "seat",
    "board",
    "round",
    "resolution",
    "status",
    "resolvedAt",
    "systemMessage",
  ]),
  td_undo_bid: new Set(["seat", "call", "board", "round", "nextTurn", "phase", "systemMessage"]),
  td_undo_card: new Set([
    "seat",
    "card",
    "board",
    "round",
    "reopenedTrick",
    "nextTurn",
    "phase",
    "tricksWon",
    "systemMessage",
  ]),
  td_announcement: new Set(["id", "text", "ts", "type"]),
  td_announcement_cleared: new Set([]),
};

const ALERT_TEXT_MAX_LENGTH = 140;
const CHAT_TEXT_MAX_LENGTH = 240;
const CHAT_MAX_MESSAGES = 50;
const PBN_LABEL_MAX_LENGTH = 120;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

/**
 * Saniteert een PBN-label (trim, strip ASCII control-characters, max. 120 tekens).
 * Retourneert `undefined` bij niet-string of lege string.
 */
export function sanitizePbnLabel(rawLabel: unknown): string | undefined {
  if (typeof rawLabel !== "string") return undefined;
  const cleaned = rawLabel.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return undefined;
  const truncated = cleaned.slice(0, PBN_LABEL_MAX_LENGTH).trim();
  return truncated || undefined;
}

/**
 * Saniteert `pbnMeta` voor snapshots: uitsluitend niet-gevoelige metadata
 * (`label`, `totalBoards`, `currentBoardIndex`, `boardNumbers`).
 * Nooit handen of oorspronkelijke uitslagen.
 */
export function sanitizePbnMeta(raw: unknown): PbnMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const totalBoards = obj.totalBoards;
  const currentBoardIndex = obj.currentBoardIndex;
  const boardNumbers = obj.boardNumbers;
  if (
    typeof totalBoards !== "number" ||
    !Number.isInteger(totalBoards) ||
    totalBoards < 1 ||
    typeof currentBoardIndex !== "number" ||
    !Number.isInteger(currentBoardIndex) ||
    currentBoardIndex < 0 ||
    !Array.isArray(boardNumbers)
  ) {
    return undefined;
  }
  const cleanLabel = sanitizePbnLabel(obj.label);
  const cleanBoardNumbers = boardNumbers.filter(
    (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0
  );
  return {
    ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
    totalBoards,
    currentBoardIndex,
    boardNumbers: cleanBoardNumbers,
  };
}

const PBN_ORIGINAL_TEXT_MAX_LENGTH = 32;

function sanitizePbnOriginalText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return undefined;
  const truncated = cleaned.slice(0, PBN_ORIGINAL_TEXT_MAX_LENGTH).trim();
  return truncated || undefined;
}

/**
 * Saniteert `pbnBoardResult` voor snapshots en `board_finished`-events:
 * - Uitsluitend zichtbaar zodra `phase === "BOARD_FINISHED"` én `boardNo` overeenkomt.
 * - Nooit tijdens WAITING_FOR_PLAYERS, READY_FOR_BOARD, BIDDING, OPENING_LEAD, PLAYING of PAUSED.
 * - Retourneert `undefined` als er geen enkel geldig `original*`-veld aanwezig is.
 */
export function sanitizePbnBoardResult(
  raw: unknown,
  phase: TablePhase,
  boardNo: number
): PbnBoardResult | undefined {
  if (phase !== "BOARD_FINISHED") return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.boardNo !== "number" ||
    !Number.isInteger(obj.boardNo) ||
    obj.boardNo <= 0 ||
    obj.boardNo !== boardNo
  ) {
    return undefined;
  }

  const originalOrientation =
    obj.originalOrientation === "NS" || obj.originalOrientation === "EW"
      ? obj.originalOrientation
      : undefined;
  const originalContract = sanitizePbnOriginalText(obj.originalContract);
  const originalDeclarer = isSeat(obj.originalDeclarer) ? obj.originalDeclarer : undefined;
  const originalResult = sanitizePbnOriginalText(obj.originalResult);
  const originalScore =
    typeof obj.originalScore === "number" && Number.isFinite(obj.originalScore)
      ? obj.originalScore
      : undefined;

  if (
    originalOrientation === undefined &&
    originalContract === undefined &&
    originalDeclarer === undefined &&
    originalResult === undefined &&
    originalScore === undefined
  ) {
    return undefined;
  }

  return {
    boardNo: obj.boardNo,
    ...(originalOrientation !== undefined ? { originalOrientation } : {}),
    ...(originalContract !== undefined ? { originalContract } : {}),
    ...(originalDeclarer !== undefined ? { originalDeclarer } : {}),
    ...(originalResult !== undefined ? { originalResult } : {}),
    ...(originalScore !== undefined ? { originalScore } : {}),
  };
}

/**
 * Saniteert chattekst voor casual tafels (trim, strip ASCII control-characters, max. 240 tekens).
 * Retourneert `null` bij niet-string of lege string.
 */
export function sanitizeChatText(
  rawText: unknown,
  maxLength: number = CHAT_TEXT_MAX_LENGTH
): string | null {
  if (typeof rawText !== "string") return null;
  const cleaned = rawText.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return null;
  const truncated = cleaned.slice(0, maxLength).trim();
  return truncated || null;
}

/**
 * Saniteert vrije uitlegtekst (trim, strip control-characters, max. 140 tekens).
 * Retourneert `undefined` bij niet-string of lege string.
 */
export function sanitizeExplanationText(rawText: unknown): string | undefined {
  if (typeof rawText !== "string") return undefined;
  const cleaned = rawText.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return undefined;
  const truncated = cleaned.slice(0, ALERT_TEXT_MAX_LENGTH).trim();
  return truncated || undefined;
}

/**
 * Saniteert `alertText` voor een bod:
 * - Negeert tekst als `alert !== true`.
 * - Trimt, verwijdert control-characters en kapt af op max. 140 tekens.
 * - Retourneert `undefined` als het resultaat leeg is.
 */
export function sanitizeAlertText(alert: unknown, rawAlertText: unknown): string | undefined {
  if (alert !== true) return undefined;
  return sanitizeExplanationText(rawAlertText);
}

/**
 * Bepaalt of een kijker privé-uitleg (`alertText` / `explanation`) bij een bod mag zien:
 * - `spec` / `null`: nee.
 * - Partner van de bieder: nee (self-alert blijft privé tussen bieder en tegenstanders).
 * - Bieder zelf (bijv. bij reconnect) en beide tegenstanders: ja.
 */
export function canViewBidAlert(viewerSeat: Seat | null, bidSeat: Seat): boolean {
  if (!viewerSeat) return false;
  if (viewerSeat === bidSeat) return true;
  return sideOf(viewerSeat) !== sideOf(bidSeat);
}

export function isSeat(value: unknown): value is Seat {
  return value === "N" || value === "O" || value === "Z" || value === "W";
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function sanitizeRobotMeta(
  seats: Record<Seat, { name?: string; isRobot: boolean }>,
  robotMeta?: SnapshotRobotMeta
): SnapshotRobotMeta {
  const sanitizedExecutors: RobotExecutorMap = {};
  const rawExecutors = robotMeta?.executors ?? {};
  for (const seat of SEATS) {
    if (!seats[seat]?.isRobot) continue;
    const execSeat = rawExecutors[seat];
    if (isSeat(execSeat) && execSeat !== seat && !seats[execSeat]?.isRobot) {
      sanitizedExecutors[seat] = execSeat;
    }
  }
  return {
    executors: sanitizedExecutors,
    epoch: typeof robotMeta?.epoch === "number" && Number.isFinite(robotMeta.epoch) ? robotMeta.epoch : 0,
  };
}

/**
 * Centrale anti-cheat serialisatie per kijker voor WebSocket v1 `snapshot`-berichten.
 * - `hand`: alleen voor de eigen stoel van een speler; nooit voor `spec` of `null`.
 * - `dummy`: alleen zodra dummy open ligt (`dummyRevealed && dummySeat` in speelfase/pauze/einde) en niet voor dummy zelf.
 * - `declarerHand`: alleen voor `dummySeat` zelf zodra dummy open ligt; nooit voor `spec` of tegenstanders.
 * - `executorHands`: alleen voor niet-robot spelers in actieve fasen en uitsluitend voor robotstoelen
 *   waarvoor `robotMeta.executors[seat] === viewerSeat`. Bij `epoch > 0` en geen toegewezen bots wordt `{}`
 *   meegestuurd zodat oude toegang direct wordt ingetrokken; voor `spec` en `WAITING_FOR_PLAYERS` blijft het veld weg.
 * - Nooit `tokens`, volledige `hands`-maps of interne velden.
 */
export function serializeSnapshotForClient(
  state: SnapshotSourceState,
  viewer: Role | null
): SnapshotServerMessage {
  const viewerSeat: Seat | null = isSeat(viewer) ? viewer : null;
  const hand = viewerSeat ? [...(state.hands[viewerSeat] ?? [])] : [];

  const dummyOpen = Boolean(
    state.dummyRevealed &&
      state.dummySeat &&
      isSeat(state.dummySeat) &&
      !PRE_PLAY_PHASES.has(state.phase)
  );

  const dummy =
    dummyOpen && state.dummySeat && viewer !== state.dummySeat
      ? [...(state.hands[state.dummySeat] ?? [])]
      : undefined;

  const declarerHand =
    dummyOpen &&
    state.dummySeat &&
    state.declarer &&
    isSeat(state.declarer) &&
    viewerSeat === state.dummySeat &&
    state.declarer !== state.dummySeat
      ? [...(state.hands[state.declarer] ?? [])]
      : undefined;

  const robotMeta = sanitizeRobotMeta(state.seats, state.robotMeta);

  let executorHands: Partial<Record<Seat, string[]>> | undefined;
  const viewerCanExecuteRobots =
    viewerSeat !== null &&
    !state.seats[viewerSeat]?.isRobot &&
    !NO_EXECUTOR_HANDS_PHASES.has(state.phase);

  if (viewerCanExecuteRobots) {
    const assigned: Partial<Record<Seat, string[]>> = {};
    for (const seat of SEATS) {
      if (seat !== viewerSeat && state.seats[seat]?.isRobot && robotMeta.executors[seat] === viewerSeat) {
        assigned[seat] = [...(state.hands[seat] ?? [])];
      }
    }
    if (Object.keys(assigned).length > 0) {
      executorHands = assigned;
    } else if (robotMeta.epoch > 0) {
      executorHands = {};
    }
  }

  const auction: Array<{
    seat: Seat;
    call: string;
    alert?: boolean;
    alertText?: string;
    explanation?: string;
  }> = (state.auction ?? []).map((entry) => {
    const canSeeDetail = canViewBidAlert(viewerSeat, entry.seat);
    const alertText = canSeeDetail ? sanitizeAlertText(entry.alert, entry.alertText) : undefined;
    const explanation = canSeeDetail ? sanitizeExplanationText(entry.explanation) : undefined;
    return {
      seat: entry.seat,
      call: entry.call,
      ...(entry.alert !== undefined ? { alert: Boolean(entry.alert) } : {}),
      ...(alertText !== undefined ? { alertText } : {}),
      ...(explanation !== undefined ? { explanation } : {}),
    };
  });

  const trick: TrickCard[] = (state.trick ?? []).map((entry) => ({
    seat: entry.seat,
    card: entry.card,
  }));

  const isTournament = Boolean(state.managedByTournament ?? state.lifecycle?.managedByTournament);
  const showChat =
    !isTournament ||
    state.activeTdCall?.status === "ACTIVE" ||
    (Array.isArray(state.chat) && state.chat.length > 0);
  let chat: ChatMessage[] | undefined;
  if (showChat && Array.isArray(state.chat)) {
    const sanitizedChat: ChatMessage[] = [];
    for (const raw of state.chat.slice(-CHAT_MAX_MESSAGES)) {
      if (!raw || typeof raw !== "object") continue;
      if (!isSeat(raw.seat) && raw.seat !== "TD") continue;
      const text = sanitizeChatText(raw.text);
      if (!text) continue;
      const id = typeof raw.id === "string" ? raw.id.replace(CONTROL_CHARS_RE, "").trim() : "";
      const name = typeof raw.name === "string" ? raw.name.replace(CONTROL_CHARS_RE, "").trim() : "";
      const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : 0;
      if (!id) continue;
      sanitizedChat.push({
        id,
        seat: raw.seat,
        name: name || "Speler",
        text,
        ts,
      });
    }
    chat = sanitizedChat;
  }

  const pbnMeta = !isTournament ? sanitizePbnMeta(state.pbnMeta) : undefined;
  const pbnBoardResult = !isTournament
    ? sanitizePbnBoardResult(state.pbnBoardResult, state.phase, state.boardNo)
    : undefined;

  let tdCall: TdCallState | undefined;
  if (isTournament && state.activeTdCall && state.activeTdCall.status === "ACTIVE") {
    const raw = state.activeTdCall;
    if (isSeat(raw.seat) && typeof raw.id === "string" && raw.id) {
      const reason = sanitizeExplanationText(raw.reason) ?? "";
      const note = raw.note !== undefined ? sanitizeChatText(raw.note) ?? undefined : undefined;
      tdCall = {
        id: raw.id,
        reason,
        ...(note !== undefined ? { note } : {}),
        seat: raw.seat,
        board: raw.board,
        round: raw.round,
        createdAt: raw.createdAt,
        status: "ACTIVE",
      };
    }
  }

  let tdStatusMessage: TdStatusMessage | undefined;
  if (isTournament && state.tdStatusMessage && typeof state.tdStatusMessage.text === "string") {
    const text = sanitizeChatText(state.tdStatusMessage.text);
    if (text) {
      tdStatusMessage = {
        text,
        ts: state.tdStatusMessage.ts,
        type: state.tdStatusMessage.type,
      };
    }
  }

  let tdAnnouncement: TdAnnouncement | undefined;
  if (state.tdAnnouncement && typeof state.tdAnnouncement.text === "string") {
    const text = sanitizeChatText(state.tdAnnouncement.text, 280);
    if (text) {
      tdAnnouncement = {
        id: state.tdAnnouncement.id,
        text,
        ts: state.tdAnnouncement.ts,
        type: state.tdAnnouncement.type === "restart" ? "restart" : "broadcast",
      };
    }
  }

  const snapshot: SnapshotServerMessage = {
    v: 1,
    seq: state.seq,
    type: "snapshot",
    boardNo: state.boardNo,
    phase: state.phase,
    dealer: state.dealer,
    declarer: state.declarer,
    dummySeat: state.dummySeat,
    turn: state.turn,
    auction,
    trick,
    tricksWon: {
      NS: Number(state.tricksWon?.NS ?? 0),
      EW: Number(state.tricksWon?.EW ?? 0),
    },
    vulnerable: state.vulnerable ?? vulnerabilityForBoard(state.boardNo),
    robotMeta,
    hand,
    ...(dummy !== undefined ? { dummy } : {}),
    ...(declarerHand !== undefined ? { declarerHand } : {}),
    ...(executorHands !== undefined ? { executorHands } : {}),
    ...(typeof state.turnStartedAt === "number" ? { turnStartedAt: state.turnStartedAt } : {}),
    ...(typeof state.turnTimeoutAt === "number" ? { turnTimeoutAt: state.turnTimeoutAt } : {}),
    ...(chat !== undefined ? { chat } : {}),
    ...(pbnMeta !== undefined ? { pbnMeta } : {}),
    ...(pbnBoardResult !== undefined ? { pbnBoardResult } : {}),
    ...(tdCall !== undefined ? { tdCall } : {}),
    ...(tdStatusMessage !== undefined ? { tdStatusMessage } : {}),
    ...(tdAnnouncement !== undefined ? { tdAnnouncement } : {}),
  };

  return snapshot;
}

function stripForbiddenNested(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenNested(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_EVENT_KEYS.has(k)) continue;
      out[k] = stripForbiddenNested(v);
    }
    return out;
  }
  return value;
}

/**
 * Schoont uitgaande en opgeslagen WebSocket-events op met een expliciete allowlist per eventType
 * en blokkeert altijd verboden velden zoals `hands`, `executorHands`, `token(s)` en `alertText`.
 */
export function sanitizeEventPayload(
  eventType: StoredEvent["eventType"],
  payload: Record<string, unknown>
): Record<string, unknown> {
  const allowed = ALLOWED_EVENT_KEYS[eventType];
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(payload ?? {})) {
    if (FORBIDDEN_EVENT_KEYS.has(key)) continue;
    if (allowed && !allowed.has(key)) continue;
    if (value === undefined) continue;
    if (eventType === "dummy_shown" && key === "cards") {
      out[key] = Array.isArray(value) ? value.filter((c): c is string => typeof c === "string") : [];
      continue;
    }
    if (eventType === "board_finished" && key === "pbnBoardResult") {
      const boardNo = typeof payload.boardNo === "number" ? payload.boardNo : -1;
      const sanitized = sanitizePbnBoardResult(value, "BOARD_FINISHED", boardNo);
      if (sanitized !== undefined) out[key] = sanitized;
      continue;
    }
    out[key] = stripForbiddenNested(value);
  }

  return out;
}

/**
 * Publieke tafel-metadata voor `GET /tables/:tableId/info` en `GET /tables/:tableId`.
 * Bevat nooit stoeltokens, handen of executorHands.
 */
export function serializeTableInfo(state: TableInfoSourceState): {
  ok: true;
  tableId: string;
  title: string;
  isOpen: boolean;
  managedByTournament: boolean;
  boardNo: number;
  phase: TablePhase;
  seats: Record<Seat, { name?: string; isRobot: boolean; occupied: boolean }>;
} {
  const seatsInfo = {} as Record<Seat, { name?: string; isRobot: boolean; occupied: boolean }>;
  for (const seat of SEATS) {
    const seatState = state.seats[seat];
    const isRobot = Boolean(seatState?.isRobot);
    const occupied = Boolean(seatState?.name && !isRobot);
    seatsInfo[seat] = {
      ...(seatState?.name ? { name: seatState.name } : {}),
      isRobot,
      occupied,
    };
  }
  return {
    ok: true,
    tableId: state.tableId,
    title: state.title ?? state.tableId,
    isOpen: Boolean(state.isOpen),
    managedByTournament: Boolean(state.managedByTournament ?? state.lifecycle?.managedByTournament),
    boardNo: state.boardNo,
    phase: state.phase,
    seats: seatsInfo,
  };
}

function isVulnerability(value: unknown): value is Vulnerability {
  return value === "none" || value === "NS" || value === "EW" || value === "both";
}

/**
 * Saniteert één afgerond bord uit `state.boardHistory` voor `GET /tables/:tableId/summary`.
 * Bevat nooit handen, tokens of ongespeelde PBN-borden.
 */
export function sanitizeCompletedBoardSummary(
  raw: unknown,
  includePbnBoardResult: boolean
): CompletedBoardSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.boardNo !== "number" ||
    !Number.isInteger(obj.boardNo) ||
    obj.boardNo <= 0 ||
    !isSeat(obj.dealer) ||
    !isVulnerability(obj.vulnerable)
  ) {
    return undefined;
  }

  const contract =
    obj.contract === null
      ? null
      : typeof obj.contract === "string"
        ? obj.contract.replace(CONTROL_CHARS_RE, "").trim() || null
        : undefined;
  if (contract === undefined) return undefined;

  const declarer =
    obj.declarer === null ? null : isSeat(obj.declarer) ? obj.declarer : undefined;
  if (declarer === undefined) return undefined;

  const tricksRaw =
    obj.tricksWon && typeof obj.tricksWon === "object" && !Array.isArray(obj.tricksWon)
      ? (obj.tricksWon as Record<string, unknown>)
      : null;
  const tricksNS = tricksRaw && typeof tricksRaw.NS === "number" && Number.isFinite(tricksRaw.NS) ? tricksRaw.NS : 0;
  const tricksEW = tricksRaw && typeof tricksRaw.EW === "number" && Number.isFinite(tricksRaw.EW) ? tricksRaw.EW : 0;

  const result =
    typeof obj.result === "string" ? obj.result.replace(CONTROL_CHARS_RE, "").trim() : "";
  if (!result) return undefined;

  const nsScore = typeof obj.nsScore === "number" && Number.isFinite(obj.nsScore) ? obj.nsScore : 0;
  const finishedAt =
    typeof obj.finishedAt === "number" && Number.isFinite(obj.finishedAt) ? obj.finishedAt : 0;

  const pbnBoardResult = includePbnBoardResult
    ? sanitizePbnBoardResult(obj.pbnBoardResult, "BOARD_FINISHED", obj.boardNo)
    : undefined;

  return {
    boardNo: obj.boardNo,
    dealer: obj.dealer,
    vulnerable: obj.vulnerable,
    contract,
    declarer,
    tricksWon: { NS: tricksNS, EW: tricksEW },
    result,
    nsScore,
    finishedAt,
    ...(pbnBoardResult !== undefined ? { pbnBoardResult } : {}),
  };
}

/**
 * Serialiseert het sessieoverzicht voor `GET /tables/:tableId/summary`.
 * Bevat uitsluitend afgeronde borden uit `state.boardHistory`; nooit actieve handen
 * of ongespeelde PBN-borden.
 */
export function serializeTableSummary(state: SummarySourceState): {
  ok: true;
  tableId: string;
  pbnLabel?: string;
  totalBoardsPlayed: number;
  totalNsScore: number;
  boards: CompletedBoardSummary[];
} {
  const isTournament = Boolean(state.managedByTournament ?? state.lifecycle?.managedByTournament);
  const pbnLabel = !isTournament ? sanitizePbnLabel(state.pbnMeta?.label) : undefined;
  const boards: CompletedBoardSummary[] = [];

  if (Array.isArray(state.boardHistory)) {
    for (const raw of state.boardHistory) {
      const sanitized = sanitizeCompletedBoardSummary(raw, !isTournament);
      if (sanitized) boards.push(sanitized);
    }
  }

  const totalNsScore = boards.reduce((sum, b) => sum + b.nsScore, 0);

  return {
    ok: true,
    tableId: state.tableId,
    ...(pbnLabel !== undefined ? { pbnLabel } : {}),
    totalBoardsPlayed: boards.length,
    totalNsScore,
    boards,
  };
}
