export { AdminDirectoryObject } from "./adminDirectory";
import { DurableObject } from "cloudflare:workers";
import { dealHandsWithAudit } from "./shuffle";
import type {
  ChatMessage,
  ClientMessage,
  CompletedBoardSummary,
  InactivityTimeoutConfig,
  PbnBoard,
  PbnBoardResult,
  PbnMeta,
  RobotExecutorMap,
  Role,
  Seat,
  SnapshotRobotMeta,
  SeatInfo,
  ServerMessage,
  StoredEvent,
  TablePhase,
  TdAnnouncement,
  TdCallState,
  TdStatusMessage,
  TrickCard,
  Vulnerability,
} from "./protocol";
import { applyBid, applyPlay, SEATS, sideOf, type EngineState } from "./tableEngine";
import { calculateBoardScoreNS, vulnerabilityForBoard } from "./scoring";
import { TournamentObject } from "./tournamentObject";
import { RegistryObject } from "./registryObject";
import { TournamentRegistryDO } from "./tournaments/registryDo";
import { TournamentDO } from "./tournaments/tournamentDo";
import { sha256Hex, timingSafeEqualHex } from "./tournaments/crypto";
import {
  computeCompetitionStandings,
  type CompetitionTournamentExport,
} from "./tournaments/competition";
import type { PublicCompetition, TournamentSummary } from "./tournaments/types";
import {
  buildChallengeBoard,
  verifyAndScoreChallengeSubmission,
  type ChallengeSubmitRequest,
} from "./challenges";
import {
  canViewBidAlert,
  isSeat,
  sanitizeAlertText,
  sanitizeChatText,
  sanitizeEventPayload,
  sanitizeExplanationText,
  sanitizePbnBoardResult,
  sanitizePbnLabel,
  sanitizePbnMeta,
  serializeSnapshotForClient,
  serializeTableInfo,
  serializeTableSummary,
  timingSafeEqual,
} from "./privacy";

export {
  TournamentObject,
  RegistryObject,
  TournamentRegistryDO,
  TournamentDO,
  serializeSnapshotForClient,
  sanitizeEventPayload,
  serializeTableInfo,
  serializeTableSummary,
};

export interface Env {
  ADMIN_DIRECTORY: DurableObjectNamespace;
  TABLE_OBJECT: DurableObjectNamespace<TableObject>;
  TOURNAMENT_OBJECT: DurableObjectNamespace<TournamentObject>;
  REGISTRY_OBJECT: DurableObjectNamespace<RegistryObject>;
  TOURNAMENT_REGISTRY_DO: DurableObjectNamespace<TournamentRegistryDO>;
  TOURNAMENT_DO: DurableObjectNamespace<TournamentDO>;
  CHALLENGE_RETENTION_HOURS?: string;
  FINISHED_RETENTION_DAYS?: string;
  MAX_OPEN_RETENTION_DAYS?: string;
  ADMIN_KEY?: string;
  TABLE_IDLE_MINUTES?: string;
  TABLE_PURGE_HOURS?: string;
  TURN_TIMEOUT_SECONDS?: string;
  TURN_TIMEOUT_WARN_SECONDS?: string;
}

const ALLOWED_ORIGINS = [
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "https://dicksmits.github.io",
];

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return true; // Nodig voor Node-testscripts / curl
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) return true;
  return false;
}

const CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, X-Seat-Token, X-Admin-Key, X-Auth-Role, X-TD-Id, X-TD-Token, X-Participant-Token, Idempotency-Key";

function corsHeaders(request: Request): Headers {
  const origin = request.headers.get("Origin");
  const headers = new Headers();
  if (origin && isOriginAllowed(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
  headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  headers.set("Access-Control-Max-Age", "86400");
  return headers;
}

function withCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  const existingVary = headers.get("Vary");
  const cors = corsHeaders(request);
  cors.forEach((value, key) => {
    if (key.toLowerCase() === "vary" && existingVary) {
      const parts = existingVary.split(",").map((p) => p.trim().toLowerCase());
      if (!parts.includes(value.toLowerCase())) {
        headers.set("Vary", `${existingVary}, ${value}`);
      }
      return;
    }
    headers.set(key, value);
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const MAX_STORED_EVENTS = 100;
const MAX_CHAT_MESSAGES = 50;
const CHAT_RATE_LIMIT_MS = 850;
const MAX_PBN_BOARDS = 60;
const VALID_PBN_CARD_RE = /^(♠|♥|♦|♣)(2|3|4|5|6|7|8|9|10|B|V|H|A)$/;
const VALID_VULNERABILITIES: ReadonlySet<string> = new Set(["none", "NS", "EW", "both"]);

interface StoredPbnDeck {
  label?: string;
  boards: PbnBoard[];
  currentBoardIndex: number; // 0-based
  startedFromDeck: boolean;
  loadedBy: Seat;
  loadedAt: number;
}

function validatePbnPayload(
  raw: unknown
): { ok: true; label?: string; boards: PbnBoard[] } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Request body moet een JSON-object zijn" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.label !== undefined && typeof obj.label !== "string") {
    return { ok: false, message: "label moet een string zijn" };
  }
  const label = sanitizePbnLabel(obj.label);

  if (!Array.isArray(obj.boards) || obj.boards.length < 1 || obj.boards.length > MAX_PBN_BOARDS) {
    return { ok: false, message: `boards moet tussen 1 en ${MAX_PBN_BOARDS} borden bevatten` };
  }

  const boards: PbnBoard[] = [];
  for (let i = 0; i < obj.boards.length; i++) {
    const item = obj.boards[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: `Bord ${i + 1} is geen geldig object` };
    }
    const b = item as Record<string, unknown>;
    if (typeof b.boardNo !== "number" || !Number.isInteger(b.boardNo) || b.boardNo <= 0) {
      return { ok: false, message: `Bord ${i + 1}: boardNo moet een positief geheel getal zijn` };
    }
    if (!isSeat(b.dealer)) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldige dealer (gebruik N, O, Z of W)` };
    }
    if (typeof b.vulnerable !== "string" || !VALID_VULNERABILITIES.has(b.vulnerable)) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldige kwetsbaarheid` };
    }
    if (!b.hands || typeof b.hands !== "object" || Array.isArray(b.hands)) {
      return { ok: false, message: `Bord ${b.boardNo}: hands ontbreekt of is ongeldig` };
    }

    const rawHands = b.hands as Record<string, unknown>;
    const seenCards = new Set<string>();
    const hands = {} as Record<Seat, string[]>;

    for (const seat of SEATS) {
      const seatCards = rawHands[seat];
      if (!Array.isArray(seatCards) || seatCards.length !== 13) {
        return { ok: false, message: `Bord ${b.boardNo}: stoel ${seat} moet exact 13 kaarten hebben` };
      }
      const cleanCards: string[] = [];
      for (const c of seatCards) {
        if (typeof c !== "string" || !VALID_PBN_CARD_RE.test(c)) {
          return { ok: false, message: `Bord ${b.boardNo}: ongeldige kaart "${String(c)}" in stoel ${seat}` };
        }
        if (seenCards.has(c)) {
          return { ok: false, message: `Bord ${b.boardNo}: dubbele kaart "${c}"` };
        }
        seenCards.add(c);
        cleanCards.push(c);
      }
      hands[seat] = cleanCards;
    }

    if (seenCards.size !== 52) {
      return { ok: false, message: `Bord ${b.boardNo}: moet exact 52 unieke kaarten bevatten` };
    }

    if (b.originalOrientation !== undefined && b.originalOrientation !== "NS" && b.originalOrientation !== "EW") {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldige originalOrientation` };
    }
    if (b.originalDeclarer !== undefined && !isSeat(b.originalDeclarer)) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldige originalDeclarer` };
    }
    if (b.originalContract !== undefined && (typeof b.originalContract !== "string" || b.originalContract.length > 32)) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldig originalContract` };
    }
    if (b.originalResult !== undefined && (typeof b.originalResult !== "string" || b.originalResult.length > 32)) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldig originalResult` };
    }
    if (b.originalScore !== undefined && (typeof b.originalScore !== "number" || !Number.isFinite(b.originalScore))) {
      return { ok: false, message: `Bord ${b.boardNo}: ongeldige originalScore` };
    }

    boards.push({
      boardNo: b.boardNo,
      dealer: b.dealer,
      vulnerable: b.vulnerable as Vulnerability,
      hands,
      ...(b.originalOrientation !== undefined ? { originalOrientation: b.originalOrientation } : {}),
      ...(b.originalContract !== undefined ? { originalContract: b.originalContract } : {}),
      ...(b.originalDeclarer !== undefined ? { originalDeclarer: b.originalDeclarer } : {}),
      ...(b.originalResult !== undefined ? { originalResult: b.originalResult } : {}),
      ...(b.originalScore !== undefined ? { originalScore: b.originalScore } : {}),
    });
  }

  return { ok: true, ...(label !== undefined ? { label } : {}), boards };
}

function buildPbnBoardResult(board: PbnBoard): PbnBoardResult | undefined {
  return sanitizePbnBoardResult(
    {
      boardNo: board.boardNo,
      originalOrientation: board.originalOrientation,
      originalContract: board.originalContract,
      originalDeclarer: board.originalDeclarer,
      originalResult: board.originalResult,
      originalScore: board.originalScore,
    },
    "BOARD_FINISHED",
    board.boardNo
  );
}

function buildPbnMeta(deck: StoredPbnDeck): PbnMeta {
  return {
    ...(deck.label !== undefined ? { label: deck.label } : {}),
    totalBoards: deck.boards.length,
    currentBoardIndex: deck.currentBoardIndex,
    boardNumbers: deck.boards.map((b) => b.boardNo),
  };
}

type TokenRole = Role; // "N" | "O" | "Z" | "W" | "spec"

type TableLifecycleState = "active" | "inactive" | "expired";

interface LifecycleMeta {
  state: TableLifecycleState;
  lastActivityAt: number;
  inactiveSince?: number;
  managedByTournament?: boolean;
}

interface StoredEventWithMeta extends StoredEvent {
  ts: number;
  msSinceTurnStarted?: number;
}

interface CompletedTrickEntry {
  cards: TrickCard[];
  winner: Seat;
}

interface TdActionLogEntry {
  id: string;
  action: "td_call" | "td_call_resolve" | "td_undo_bid" | "td_undo_card";
  seat?: Seat;
  board?: number;
  round?: number;
  detail: string;
  ts: number;
}

const MAX_TD_ACTION_LOG = 100;

interface TableState extends EngineState {
  tableId: string;
  tokens: Record<TokenRole, string>;
  seats: Record<Seat, { name?: string; isRobot: boolean; pairId?: string; participantTokenHash?: string }>;
  seq: number;
  events: StoredEventWithMeta[];
  chat?: ChatMessage[];
  lifecycle?: LifecycleMeta;
  title?: string;
  isOpen?: boolean;
  tournamentId?: string;
  round?: number;
  matchId?: string;
  room?: "open" | "closed";
  lastReportedBoardKey?: string;
  robotMeta?: SnapshotRobotMeta;
  recentReqIds?: string[];
  paused?: boolean;
  pausedReason?: string;
  phaseBeforePause?: TablePhase;
  turnStartedAt?: number | null;
  turnWarnedForKey?: string | null;
  inactivityTimeout?: InactivityTimeoutConfig;
  pendingClaim?: {
    by: Seat;
    tricks: number;
    explanation: string;
    approvals: Partial<Record<Seat, boolean>>;
  } | null;
  vulnerable?: Vulnerability;
  pbnMeta?: PbnMeta;
  pbnBoardResult?: PbnBoardResult;
  boardHistory?: CompletedBoardSummary[];
  completedTricks?: CompletedTrickEntry[];
  activeTdCall?: TdCallState | null;
  tdStatusMessage?: TdStatusMessage | null;
  tdAnnouncement?: TdAnnouncement | null;
  tdActionLog?: TdActionLogEntry[];
}

interface SocketAttachment {
  role: Role | null;
  name?: string;
}

function formatBoardResult(
  contract: string | null,
  declarer: Seat | null,
  tricksWon: { NS: number; EW: number }
): string {
  if (!contract || !declarer) return "Rondpas";
  const match = contract.trim().match(/^([1-7])/);
  if (!match) return "=";
  const level = Number(match[1]);
  const needed = 6 + level;
  const declarerTricks = declarer === "N" || declarer === "Z" ? tricksWon.NS : tricksWon.EW;
  const diff = declarerTricks - needed;
  if (diff === 0) return "=";
  return diff > 0 ? `+${diff}` : `${diff}`;
}

function normalizeNonPlaceholderName(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "Speler") return undefined;
  return trimmed;
}

function resolveSeatName(
  state: TableState,
  seat: Seat,
  incomingName?: string,
  attachmentName?: string
): string {
  return (
    normalizeNonPlaceholderName(incomingName) ??
    normalizeNonPlaceholderName(state.seats[seat]?.name) ??
    normalizeNonPlaceholderName(attachmentName) ??
    "Speler"
  );
}

const STORAGE_KEYS = {
  state: "state",
  lifecycle: "meta:lifecycle",
  pbn: "pbn:deck",
} as const;

const CLOSE_CODES = {
  REPLACED: 4001,
  LEFT: 4002,
  TABLE_EXPIRED: 4004,
} as const;

function normalizeInactivityTimeout(
  raw: unknown,
  managedByTournament: boolean
): InactivityTimeoutConfig | undefined {
  if (managedByTournament) return undefined;
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as {
    enabled?: unknown;
    timeoutSeconds?: unknown;
    warnSeconds?: unknown;
    action?: unknown;
  };
  if (obj.enabled === false) {
    return { enabled: false, timeoutSeconds: 0, warnSeconds: 0, action: "bot_takeover" };
  }
  if (obj.enabled !== true) return undefined;
  const parsedTimeout = Number(obj.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(parsedTimeout)
    ? Math.max(30, Math.min(1800, Math.floor(parsedTimeout)))
    : 180;
  const parsedWarn = obj.warnSeconds !== undefined ? Number(obj.warnSeconds) : 30;
  const warnSeconds = Number.isFinite(parsedWarn) && parsedWarn > 0
    ? Math.min(Math.floor(parsedWarn), Math.max(0, timeoutSeconds - 5))
    : 0;
  return {
    enabled: true,
    timeoutSeconds,
    warnSeconds,
    action: "bot_takeover",
  };
}

function getIdleMs(env: Env): number {
  const minutes = Number(env.TABLE_IDLE_MINUTES ?? "30");
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
}

function getPurgeMs(env: Env): number {
  const hours = Number(env.TABLE_PURGE_HOURS ?? "24");
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3_600_000;
}

const INITIAL_HANDS: Record<Seat, string[]> = {
  N: ["♠A", "♠H", "♠2", "♥A", "♥B", "♦H", "♦3", "♣V", "♣9", "♣4", "♣3", "♣2", "♦2"],
  O: ["♠V", "♠8", "♠5", "♥H", "♥V", "♥4", "♦A", "♦B", "♦8", "♣A", "♣H", "♣7", "♣5"],
  Z: ["♠B", "♠9", "♠4", "♥9", "♥8", "♥5", "♦V", "♦9", "♦7", "♦6", "♣B", "♣8", "♣6"],
  W: ["♠10", "♠7", "♠6", "♠3", "♥10", "♥7", "♥6", "♥3", "♥2", "♦10", "♦5", "♦4", "♣10"],
};

function generateSeatTokens(): Record<TokenRole, string> {
  const make = () => crypto.randomUUID().replace(/-/g, "");
  return {
    N: `tok_N_${make()}`,
    O: `tok_O_${make()}`,
    Z: `tok_Z_${make()}`,
    W: `tok_W_${make()}`,
    spec: `tok_spec_${make()}`,
  };
}


const PBN_SEAT_TO_ENGINE: Record<string, Seat> = {
  N: "N",
  E: "O",
  S: "Z",
  W: "W",
  O: "O",
  Z: "Z",
};

const PBN_RANK_TO_ENGINE: Record<string, string> = {
  A: "A",
  K: "H",
  Q: "V",
  J: "B",
  T: "10",
  "9": "9",
  "8": "8",
  "7": "7",
  "6": "6",
  "5": "5",
  "4": "4",
  "3": "3",
  "2": "2",
};

const PBN_DEAL_SUITS = ["♠", "♥", "♦", "♣"] as const;

function pbnDealToEngineHands(deal: string): Record<Seat, string[]> | null {
  const trimmed = deal.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) return null;

  const startSeat = PBN_SEAT_TO_ENGINE[trimmed.slice(0, colonIdx).trim().toUpperCase()];
  if (!startSeat) return null;

  const handStrings = trimmed.slice(colonIdx + 1).trim().split(/\s+/);
  if (handStrings.length !== 4) return null;

  const startIdx = SEATS.indexOf(startSeat);
  const hands: Record<Seat, string[]> = { N: [], O: [], Z: [], W: [] };

  for (let i = 0; i < 4; i++) {
    const seat = SEATS[(startIdx + i) % 4];
    const suitParts = handStrings[i].split(".");
    if (suitParts.length !== 4) return null;

    const cards: string[] = [];
    for (let s = 0; s < 4; s++) {
      const suit = PBN_DEAL_SUITS[s];
      for (const ch of suitParts[s].trim().toUpperCase()) {
        const rank = PBN_RANK_TO_ENGINE[ch];
        if (!rank) return null;
        cards.push(`${suit}${rank}`);
      }
    }
    hands[seat] = cards;
  }

  return hands;
}

const DEALER_CYCLE: Seat[] = ["N", "O", "Z", "W"];

function dealerForBoard(boardNo: number): Seat {
  if (!Number.isFinite(boardNo) || boardNo <= 0) return "N";
  return DEALER_CYCLE[(boardNo - 1) % 4];
}

function defaultState(
  tableId = "demo-table",
  tokens?: Record<TokenRole, string>,
  managedByTournament = false
): TableState {
  const now = Date.now();
  return {
    tableId,
    tokens: tokens ?? generateSeatTokens(),
    phase: "WAITING_FOR_PLAYERS",
    boardNo: 0,
    dealer: "N",
    declarer: null,
    dummySeat: null,
    dummyRevealed: false,
    turn: null,
    contract: null,
    auction: [],
    hands: { N: [], O: [], Z: [], W: [] },
    trick: [],
    tricksWon: { NS: 0, EW: 0 },
    seats: {
      N: { isRobot: false },
      O: { isRobot: false },
      Z: { isRobot: false },
      W: { isRobot: false },
    },
    seq: 0,
    events: [],
    lifecycle: {
      state: "active",
      lastActivityAt: now,
      managedByTournament,
    },
    paused: false,
    pausedReason: undefined,
    phaseBeforePause: undefined,
    turnStartedAt: null,
    turnWarnedForKey: null,
    pendingClaim: null,
  };
}

export class TableObject extends DurableObject<Env> {
  private lastChatAtBySeat = new Map<Seat, number>();

  private tableIdFromCtx(): string {
    return this.ctx.id.name ?? "demo-table";
  }

  private async loadLifecycle(fallbackActivityAt = Date.now()): Promise<LifecycleMeta> {
    const stored = await this.ctx.storage.get<LifecycleMeta>(STORAGE_KEYS.lifecycle);
    if (stored) return stored;
    return {
      state: "active",
      lastActivityAt: fallbackActivityAt,
      managedByTournament: false,
    };
  }

  private async saveLifecycle(meta: LifecycleMeta): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEYS.lifecycle, meta);
  }

  private getEffectiveInactivityTimeout(state: TableState): InactivityTimeoutConfig | null {
    if (state.lifecycle?.managedByTournament) return null;
    if (state.inactivityTimeout !== undefined) {
      return state.inactivityTimeout.enabled ? state.inactivityTimeout : null;
    }
    const envTimeout = Number(this.env.TURN_TIMEOUT_SECONDS ?? "0");
    if (!Number.isFinite(envTimeout) || envTimeout <= 0) return null;
    const timeoutSeconds = Math.max(30, Math.min(1800, Math.floor(envTimeout)));
    const envWarn = Number(this.env.TURN_TIMEOUT_WARN_SECONDS ?? "30");
    const warnSeconds = Number.isFinite(envWarn) && envWarn > 0
      ? Math.min(Math.floor(envWarn), Math.max(0, timeoutSeconds - 5))
      : 0;
    return {
      enabled: true,
      timeoutSeconds,
      warnSeconds,
      action: "bot_takeover",
    };
  }

  private getActiveTurnTimeoutContext(state: TableState): {
    seat: Seat;
    cfg: InactivityTimeoutConfig;
    startedAt: number;
    warnAt: number | null;
    deadlineAt: number;
    key: string;
  } | null {
    const cfg = this.getEffectiveInactivityTimeout(state);
    if (!cfg) return null;
    if (state.paused) return null;
    if (state.phase !== "BIDDING" && state.phase !== "OPENING_LEAD" && state.phase !== "PLAYING") {
      return null;
    }
    if (!state.turn || state.seats[state.turn]?.isRobot) return null;
    if (typeof state.turnStartedAt !== "number") return null;

    const connectedHumans = this.getConnectedHumanSeats(state);
    if (!connectedHumans.some((s) => s !== state.turn)) return null;

    const timeoutMs = cfg.timeoutSeconds * 1_000;
    const warnMs = (cfg.warnSeconds ?? 0) * 1_000;
    const startedAt = state.turnStartedAt;
    const deadlineAt = startedAt + timeoutMs;
    const warnAt = warnMs > 0 && warnMs < timeoutMs ? deadlineAt - warnMs : null;
    return {
      seat: state.turn,
      cfg,
      startedAt,
      warnAt,
      deadlineAt,
      key: `${state.boardNo}:${state.turn}:${startedAt}`,
    };
  }

  private async scheduleNextAlarm(state?: TableState): Promise<void> {
    const meta = state?.lifecycle ?? (await this.loadLifecycle());
    if (meta.managedByTournament) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    let nextAt: number | null = null;
    if (state) {
      const turnCtx = this.getActiveTurnTimeoutContext(state);
      if (turnCtx) {
        const candidate =
          turnCtx.warnAt !== null && state.turnWarnedForKey !== turnCtx.key
            ? turnCtx.warnAt
            : turnCtx.deadlineAt;
        nextAt = candidate;
      }
    }

    if (this.ctx.getWebSockets().length === 0) {
      const lifecycleAlarmAt =
        meta.state === "inactive"
          ? meta.lastActivityAt + getPurgeMs(this.env)
          : meta.lastActivityAt + getIdleMs(this.env);
      nextAt = nextAt === null ? lifecycleAlarmAt : Math.min(nextAt, lifecycleAlarmAt);
    }

    if (nextAt === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, nextAt));
  }

  private async syncAlarmAfterActivityChange(meta: LifecycleMeta, state?: TableState): Promise<void> {
    if (state) {
      await this.scheduleNextAlarm(state);
      return;
    }
    const socketCount = this.ctx.getWebSockets().length;
    if (socketCount > 0 || meta.managedByTournament) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const idleAlarmAt = meta.lastActivityAt + getIdleMs(this.env);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, idleAlarmAt));
  }

  private async touchActivity(state: TableState, now = Date.now()): Promise<void> {
    const current = state.lifecycle ?? (await this.loadLifecycle(now));
    const next: LifecycleMeta = {
      ...current,
      state: "active",
      lastActivityAt: now,
      inactiveSince: undefined,
    };
    state.lifecycle = next;
    await this.saveLifecycle(next);
    await this.scheduleNextAlarm(state);
  }

  private async loadState(): Promise<TableState> {
    const stored = await this.ctx.storage.get<TableState>(STORAGE_KEYS.state);
    if (stored) {
      if (stored.contract === undefined) stored.contract = null;
      if (!stored.lifecycle) {
        stored.lifecycle = await this.loadLifecycle();
      }
      if (stored.paused === undefined) stored.paused = false;
      if (stored.turnStartedAt === undefined) stored.turnStartedAt = null;
      if (stored.turnWarnedForKey === undefined) stored.turnWarnedForKey = null;
      if (stored.pendingClaim === undefined) stored.pendingClaim = null;
      const parsedFromTable = this.parseTournamentIdFromTableId(
        stored.tableId || this.tableIdFromCtx()
      );
      const resolvedTournamentId = stored.tournamentId || parsedFromTable?.tournamentId;
      if (resolvedTournamentId) {
        let mutated = false;
        if (!stored.tournamentId) {
          stored.tournamentId = resolvedTournamentId;
          mutated = true;
        }
        if (!stored.lifecycle?.managedByTournament) {
          stored.lifecycle = {
            ...(stored.lifecycle ?? {
              state: "active",
              lastActivityAt: Date.now(),
            }),
            managedByTournament: true,
          };
          mutated = true;
        }
        if (mutated) {
          await this.saveState(stored);
        }
      }
      return stored;
    }
    const tableId = this.tableIdFromCtx();
    const parsedFromTable = this.parseTournamentIdFromTableId(tableId);
    const initial = defaultState(tableId, undefined, Boolean(parsedFromTable));
    if (parsedFromTable) {
      initial.tournamentId = parsedFromTable.tournamentId;
    }
    await this.saveState(initial);
    return initial;
  }

  private async saveState(state: TableState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEYS.state, state);
    if (state.lifecycle) {
      await this.saveLifecycle(state.lifecycle);
    }
  }

  private async loadPbnDeck(): Promise<StoredPbnDeck | null> {
    const stored = await this.ctx.storage.get<StoredPbnDeck>(STORAGE_KEYS.pbn);
    if (!stored || !Array.isArray(stored.boards) || stored.boards.length === 0) return null;
    return stored;
  }

  private async savePbnDeck(deck: StoredPbnDeck): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEYS.pbn, deck);
  }

  private async deletePbnDeck(): Promise<void> {
    await this.ctx.storage.delete(STORAGE_KEYS.pbn);
  }

  private getConnectedSeats(excludeWs?: WebSocket): Set<Seat> {
    const connected = new Set<Seat>();
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.role && att.role !== "spec") connected.add(att.role);
    }
    return connected;
  }

  private getSeatInfo(state: TableState, excludeWs?: WebSocket): SeatInfo[] {
    const connected = this.getConnectedSeats(excludeWs);
    return SEATS.map((seat) => ({
      seat,
      connected: connected.has(seat),
      name: state.seats[seat].name,
      isRobot: state.seats[seat].isRobot,
    }));
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // negeer gesloten sockets tijdens broadcast
    }
  }

  private broadcastSnapshots(state: TableState, excludeWs?: WebSocket, excludeSet?: Set<WebSocket>) {
    for (const client of this.ctx.getWebSockets()) {
      if (excludeWs && client === excludeWs) continue;
      if (excludeSet && excludeSet.has(client)) continue;
      const cAtt = client.deserializeAttachment() as SocketAttachment | null;
      this.sendSnapshot(client, state, cAtt?.role ?? null);
    }
  }

  private appendAndBroadcastEvent(
    state: TableState,
    eventType: StoredEvent["eventType"],
    payload: Record<string, unknown>,
    excludeWs?: WebSocket
  ) {
    const now = Date.now();
    const msSinceTurnStarted =
      typeof state.turnStartedAt === "number" ? Math.max(0, now - state.turnStartedAt) : undefined;

    const sanitizedPayload = sanitizeEventPayload(
      eventType,
      msSinceTurnStarted !== undefined ? { ...payload, msSinceTurnStarted } : payload
    );

    state.seq += 1;
    const ev: StoredEventWithMeta = {
      seq: state.seq,
      eventType,
      payload: sanitizedPayload,
      ts: now,
      msSinceTurnStarted,
    };
    state.events.push(ev);
    if (state.events.length > MAX_STORED_EVENTS) state.events.shift();

    const msg: ServerMessage = {
      v: 1,
      seq: ev.seq,
      type: "event",
      eventType,
      payload: ev.payload,
    };
    for (const client of this.ctx.getWebSockets()) {
      if (excludeWs && client === excludeWs) continue;
      this.send(client, msg);
    }
  }

  private syncTurnTimer(state: TableState, prevTurn: Seat | null): void {
    if (state.paused || state.phase === "PAUSED") return;
    if (state.turn && state.turn !== prevTurn) {
      state.turnStartedAt = Date.now();
      state.turnWarnedForKey = null;
    } else if (!state.turn) {
      state.turnStartedAt = null;
      state.turnWarnedForKey = null;
    }
  }

  private getConnectedHumanSeats(state: TableState, excludeWs?: WebSocket): Seat[] {
    const connected = new Set<Seat>();
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      const att = ws.deserializeAttachment() as { role?: Role | null } | null;
      if (att?.role && att.role !== "spec" && !state.seats[att.role]?.isRobot) {
        connected.add(att.role);
      }
    }
    return (["N", "O", "Z", "W"] as Seat[]).filter((seat) => connected.has(seat));
  }

  private rebalanceRobotExecutors(
    state: TableState,
    excludeSeat?: Seat,
    excludeWs?: WebSocket
  ): boolean {
    const meta = this.ensureRobotMeta(state);
    const humans = this.getConnectedHumanSeats(state, excludeWs).filter((seat) => seat !== excludeSeat);
    const excludeDummy =
      (state.phase === "PLAYING" || state.phase === "PAUSED") &&
      Boolean(state.dummyRevealed) &&
      Boolean(state.dummySeat);
    const robots = (["N", "O", "Z", "W"] as Seat[]).filter(
      (seat) => Boolean(state.seats[seat]?.isRobot) && !(excludeDummy && state.dummySeat === seat)
    );
    const prevExecutors: RobotExecutorMap = { ...(meta.executors ?? {}) };
    const nextExecutors: RobotExecutorMap = {};

    if (humans.length > 0) {
      const counts = new Map<Seat, number>();
      for (const h of humans) counts.set(h, 0);

      for (const r of robots) {
        const current = prevExecutors[r];
        if (current && humans.includes(current)) {
          nextExecutors[r] = current;
          counts.set(current, (counts.get(current) ?? 0) + 1);
        }
      }

      for (const r of robots) {
        if (nextExecutors[r]) continue;
        let chosen = humans[0];
        let minCount = counts.get(chosen) ?? 0;
        for (const h of humans) {
          const c = counts.get(h) ?? 0;
          if (c < minCount) {
            minCount = c;
            chosen = h;
          }
        }
        nextExecutors[r] = chosen;
        counts.set(chosen, minCount + 1);
      }
    }

    const changed =
      robots.some((r) => prevExecutors[r] !== nextExecutors[r]) ||
      Object.keys(prevExecutors).some((k) => !robots.includes(k as Seat) && prevExecutors[k as Seat] !== undefined);

    if (changed) {
      meta.executors = nextExecutors;
      meta.epoch = (meta.epoch ?? 0) + 1;
      state.robotMeta = meta;
    }
    return changed;
  }

  private ensureRobotMeta(state: TableState): SnapshotRobotMeta {
    if (!state.robotMeta) {
      state.robotMeta = { executors: {}, epoch: 0 };
    }
    return state.robotMeta;
  }

  private canPlayForDummy(state: TableState, actorSeat: Role | null | undefined): boolean {
    if (!actorSeat || actorSeat === "spec" || !state.declarer) return false;
    if (state.declarer === actorSeat) return true;
    const executors = state.robotMeta?.executors ?? {};
    return Boolean(state.seats[state.declarer]?.isRobot && executors[state.declarer] === actorSeat);
  }

  private resolveActingSeat(
    state: TableState,
    att: { role?: Role | null },
    actingSeat?: Seat,
    options?: { forPlay?: boolean }
  ): { ok: true; seat: Seat } | { ok: false; code: "FORBIDDEN" | "NOT_ROBOT_EXECUTOR"; message: string } {
    const actorSeat = att.role;
    if (!actorSeat || actorSeat === "spec") {
      return { ok: false, code: "FORBIDDEN", message: "Alleen spelers aan een stoel mogen deze actie uitvoeren" };
    }
    const target: Seat = actingSeat ?? actorSeat;
    // Tijdens PLAYING mag voor dummySeat alleen declarer (of de executor van een bot-declarer) een kaart spelen.
    if (
      options?.forPlay &&
      state.phase === "PLAYING" &&
      state.dummyRevealed &&
      state.dummySeat === target
    ) {
      if (this.canPlayForDummy(state, actorSeat)) {
        return { ok: true, seat: target };
      }
      return {
        ok: false,
        code: "FORBIDDEN",
        message: `Alleen leider ${state.declarer ?? "?"} mag kaarten spelen voor dummy ${target}`,
      };
    }
    if (target === actorSeat) {
      return { ok: true, seat: target };
    }
    // Leider mag namens de opengelegde dummy spelen
    if (
      state.dummyRevealed &&
      state.declarer === actorSeat &&
      state.dummySeat === target
    ) {
      return { ok: true, seat: target };
    }
    const seatInfo = state.seats[target];
    const executors: RobotExecutorMap = state.robotMeta?.executors ?? {};
    if (!seatInfo?.isRobot) {
      return { ok: false, code: "FORBIDDEN", message: `Stoel ${target} is geen robotstoel` };
    }
    if (executors[target] !== actorSeat) {
      return {
        ok: false,
        code: "NOT_ROBOT_EXECUTOR",
        message: `Stoel ${att.role} is geen actieve executor voor robot ${target}`,
      };
    }
    return { ok: true, seat: target };
  }

  private checkAndRecordReqId(
    state: TableState,
    actorKey: string,
    reqId?: string,
    scope?: string
  ): boolean {
    if (!reqId) return false;
    const key = scope
      ? `${actorKey}:b${state.boardNo}:${scope}:${reqId}`
      : `${actorKey}:b${state.boardNo}:${reqId}`;
    const list = state.recentReqIds ?? [];
    if (list.includes(key)) return true;
    list.push(key);
    if (list.length > 128) {
      list.splice(0, list.length - 128);
    }
    state.recentReqIds = list;
    return false;
  }

  private sendSnapshot(ws: WebSocket, state: TableState, role: Role | null) {
    this.ensureRobotMeta(state);
    const turnCtx = this.getActiveTurnTimeoutContext(state);
    this.send(
      ws,
      serializeSnapshotForClient(
        {
          ...state,
          turnStartedAt: state.turnStartedAt ?? null,
          turnTimeoutAt: turnCtx ? turnCtx.deadlineAt : null,
        },
        role
      )
    );
  }

  private canActForTurn(role: Role | null, state: TableState, actingSeat?: Seat): boolean {
    if (!role || role === "spec" || !state.turn) return false;
    const target = actingSeat ?? state.turn;
    if (target !== state.turn) return false;
    // Tijdens PLAYING mag voor de opengelegde dummy alleen de leider (of de executor van een bot-declarer) spelen.
    if (state.phase === "PLAYING" && state.dummyRevealed && state.dummySeat === state.turn) {
      return this.canPlayForDummy(state, role);
    }
    if (role === state.turn) return true;
    // Toegewezen executor mag namens een robotstoel bieden/spelen
    const executors = state.robotMeta?.executors ?? {};
    if (state.seats[state.turn]?.isRobot && executors[state.turn] === role) {
      return true;
    }
    return false;
  }

  private authorizeAdmin(request: Request): boolean {
    const role = request.headers.get("X-Auth-Role");
    if (role === "superadmin") return true;
    if (role === "td" && Boolean(request.headers.get("X-TD-Id"))) return true;

    const adminKey = this.env.ADMIN_KEY;
    const provided = request.headers.get("X-Admin-Key");
    return Boolean(adminKey && provided && timingSafeEqual(provided, adminKey));
  }

  private parseTournamentIdFromTableId(
    rawTableId: string
  ): { tournamentId: string; shortTableId: string } | null {
    const match = rawTableId.trim().match(/^(.+)-T(\d+)$/i);
    if (!match) return null;
    return { tournamentId: match[1], shortTableId: `T${match[2]}` };
  }

  private isLinkedTournamentTable(state: TableState): boolean {
    const parsed = this.parseTournamentIdFromTableId(state.tableId);
    const tournamentId = state.tournamentId || parsed?.tournamentId;
    if (!tournamentId) return false;
    if (!state.tournamentId) {
      state.tournamentId = tournamentId;
    }
    if (!state.lifecycle?.managedByTournament) {
      state.lifecycle = {
        ...(state.lifecycle ?? {
          state: "active",
          lastActivityAt: Date.now(),
        }),
        managedByTournament: true,
      };
    }
    return true;
  }

  private shortTournamentTableId(state: TableState): string {
    const tid = state.tournamentId;
    if (tid && state.tableId.startsWith(`${tid}-`)) {
      return state.tableId.slice(tid.length + 1);
    }
    if (tid && state.tableId.startsWith(`${tid}_`)) {
      return state.tableId.slice(tid.length + 1);
    }
    const parsed = this.parseTournamentIdFromTableId(state.tableId);
    if (parsed) return parsed.shortTableId;
    return state.tableId;
  }

  private appendTdLog(
    state: TableState,
    entry: Omit<TdActionLogEntry, "id" | "ts"> & { id?: string; ts?: number }
  ): TdActionLogEntry {
    const logEntry: TdActionLogEntry = {
      id: entry.id ?? crypto.randomUUID(),
      action: entry.action,
      ...(entry.seat !== undefined ? { seat: entry.seat } : {}),
      ...(entry.board !== undefined ? { board: entry.board } : {}),
      ...(entry.round !== undefined ? { round: entry.round } : {}),
      detail: entry.detail,
      ts: entry.ts ?? Date.now(),
    };
    state.tdActionLog = [...(state.tdActionLog ?? []), logEntry].slice(-MAX_TD_ACTION_LOG);
    return logEntry;
  }

  private async verifyTournamentTdToken(
    state: TableState,
    request: Request
  ): Promise<
    | { ok: true; tdToken: string; tdDisplayName?: string }
    | { ok: false; response: Response }
  > {
    const parsedFromTable = this.parseTournamentIdFromTableId(state.tableId);
    const tournamentId = state.tournamentId || parsedFromTable?.tournamentId;
    if (!this.isLinkedTournamentTable(state) || !tournamentId) {
      return {
        ok: false,
        response: Response.json(
          {
            ok: false,
            error: "NOT_TOURNAMENT_TABLE",
            message: "TD-acties zijn alleen toegestaan op toernooitafels",
          },
          { status: 403 }
        ),
      };
    }
    if (!state.tournamentId) {
      state.tournamentId = tournamentId;
    }
    const tdToken = request.headers.get("X-TD-Token")?.trim() ?? "";
    if (!tdToken || !tdToken.startsWith("tdk_")) {
      return {
        ok: false,
        response: Response.json(
          {
            ok: false,
            error: "INVALID_TD_TOKEN",
            message: "Geldig TD-token (tdk_...) vereist",
          },
          { status: 401 }
        ),
      };
    }
    const tStub = this.env.TOURNAMENT_DO.get(
      this.env.TOURNAMENT_DO.idFromName(tournamentId)
    );
    const verifyRes = await tStub
      .fetch(
        new Request("https://internal/verify-td-token", {
          method: "POST",
          headers: { "X-TD-Token": tdToken },
        })
      )
      .catch(() => null);
    if (!verifyRes) {
      return {
        ok: false,
        response: Response.json(
          { ok: false, error: "TOURNAMENT_UNAVAILABLE" },
          { status: 503 }
        ),
      };
    }
    if (!verifyRes.ok) {
      return {
        ok: false,
        response: Response.json(
          {
            ok: false,
            error: "INVALID_TD_TOKEN",
            message: "Ongeldig TD-token voor dit toernooi",
          },
          { status: verifyRes.status === 404 ? 404 : 401 }
        ),
      };
    }
    const data = (await verifyRes.json().catch(() => null)) as {
      tdDisplayName?: string;
    } | null;
    return { ok: true, tdToken, tdDisplayName: data?.tdDisplayName };
  }

  private extractContractMeta(state: TableState): {
    contract: string | null;
    doubled?: "X" | "XX";
  } {
    const raw =
      typeof state.contract === "string"
        ? state.contract
        : state.contract && typeof state.contract === "object" && "strain" in state.contract
          ? `${(state.contract as { level?: number }).level ?? ""}${(state.contract as { strain?: string }).strain ?? ""}`
          : null;
    let doubled: "X" | "XX" | undefined;
    for (const entry of state.auction ?? []) {
      const call = entry.call?.trim().toUpperCase();
      if (call === "XX" || call === "RDBL") doubled = "XX";
      else if ((call === "X" || call === "DBL") && doubled !== "XX") doubled = "X";
      else if (call && call !== "PASS" && call !== "P") doubled = undefined;
    }
    return { contract: raw || null, doubled };
  }

  private getClaimOpponents(claimer: Seat): Seat[] {
    return claimer === "N" || claimer === "Z" ? ["O", "W"] : ["N", "Z"];
  }

  private autoApproveRobotClaimOpponents(state: TableState): void {
    const claim = state.pendingClaim;
    if (!claim) return;
    for (const seat of this.getClaimOpponents(claim.by)) {
      if (state.seats[seat]?.isRobot && claim.approvals[seat] === undefined) {
        claim.approvals[seat] = true;
      }
    }
  }

  private async resolvePendingClaimIfReady(state: TableState): Promise<boolean> {
    const claim = state.pendingClaim;
    if (!claim) return false;
    const claimerIsNS = claim.by === "N" || claim.by === "Z";
    const opponents = this.getClaimOpponents(claim.by);
    this.autoApproveRobotClaimOpponents(state);

    const responses = opponents.map((s) => claim.approvals[s]);
    if (responses.some((r) => r === false)) {
      const resolved = { accepted: false, by: claim.by, tricks: claim.tricks };
      state.pendingClaim = null;
      this.appendAndBroadcastEvent(state, "claim_resolved", resolved);
      return true;
    }

    const allAcceptedOrRobot = opponents.every(
      (s) => Boolean(state.seats[s]?.isRobot) || claim.approvals[s] === true
    );
    if (allAcceptedOrRobot) {
      const claimed = Math.max(0, Math.min(13, Number(claim.tricks) || 0));
      if (claimerIsNS) {
        state.tricksWon.NS = Math.min(13, state.tricksWon.NS + claimed);
        state.tricksWon.EW = Math.max(0, 13 - state.tricksWon.NS);
      } else {
        state.tricksWon.EW = Math.min(13, state.tricksWon.EW + claimed);
        state.tricksWon.NS = Math.max(0, 13 - state.tricksWon.EW);
      }
      const resolved = {
        accepted: true,
        by: claim.by,
        tricks: claimed,
        tricksWon: { ...state.tricksWon },
      };
      state.pendingClaim = null;
      state.phase = "BOARD_FINISHED";
      state.turn = null;
      this.appendAndBroadcastEvent(state, "claim_resolved", resolved);
      await this.finalizeBoard(state, "claim");
      return true;
    }

    return false;
  }

  private async vacateOrReplaceSeat(
    state: TableState,
    seatRole: Seat,
    reason?: "released"
  ): Promise<{
    ok: true;
    tableId: string;
    seat: Seat;
    mode: "replaced_by_bot" | "vacated";
    title?: string;
    isOpen: boolean;
    boardNo: number;
    seats: Record<Seat, { name?: string; isRobot: boolean; occupied: boolean }>;
    robotMeta: SnapshotRobotMeta;
  }> {
    const isActiveBoard =
      state.phase === "BIDDING" ||
      state.phase === "OPENING_LEAD" ||
      state.phase === "PLAYING" ||
      (state.phase === "PAUSED" && state.boardNo > 0);
    const mode = isActiveBoard ? "replaced_by_bot" : "vacated";
    const botName = `Bot ${seatRole}`;

    if (isActiveBoard) {
      state.seats[seatRole] = { name: botName, isRobot: true };
    } else {
      state.seats[seatRole] = { isRobot: false };
    }

    state.tokens[seatRole] = `tok_${seatRole}_${crypto.randomUUID().replace(/-/g, "")}`;

    const closedSockets = new Set<WebSocket>();
    for (const client of this.ctx.getWebSockets()) {
      const cAtt = client.deserializeAttachment() as SocketAttachment | null;
      if (cAtt?.role === seatRole) {
        closedSockets.add(client);
        try {
          client.close(CLOSE_CODES.LEFT, "LEFT");
        } catch {
          // negeer reeds gesloten socket
        }
      }
    }

    this.rebalanceRobotExecutors(state, seatRole, undefined);
    this.appendAndBroadcastEvent(state, "seat_changed", {
      seat: seatRole,
      connected: false,
      isRobot: isActiveBoard,
      left: true,
      ...(reason ? { reason } : {}),
      ...(isActiveBoard ? { name: botName } : {}),
    });
    if (isActiveBoard) {
      await this.resolvePendingClaimIfReady(state);
    }
    await this.saveState(state);
    await this.scheduleNextAlarm(state);
    this.broadcastSnapshots(state, undefined, closedSockets);

    const info = serializeTableInfo(state);
    return {
      ok: true,
      tableId: state.tableId,
      seat: seatRole,
      mode,
      title: state.title,
      isOpen: Boolean(state.isOpen),
      boardNo: state.boardNo,
      seats: info.seats,
      robotMeta: this.ensureRobotMeta(state),
    };
  }

  private recordCompletedBoard(
    state: TableState,
    entry: Omit<CompletedBoardSummary, "finishedAt"> & { finishedAt?: number }
  ): void {
    const finishedAt = typeof entry.finishedAt === "number" ? entry.finishedAt : Date.now();
    const record: CompletedBoardSummary = {
      boardNo: entry.boardNo,
      dealer: entry.dealer,
      vulnerable: entry.vulnerable,
      contract: entry.contract,
      declarer: entry.declarer,
      tricksWon: {
        NS: Number(entry.tricksWon?.NS ?? 0),
        EW: Number(entry.tricksWon?.EW ?? 0),
      },
      result: entry.result,
      nsScore: entry.nsScore,
      finishedAt,
      ...(entry.pbnBoardResult !== undefined ? { pbnBoardResult: entry.pbnBoardResult } : {}),
    };
    const history = Array.isArray(state.boardHistory) ? state.boardHistory : [];
    const existingIdx = history.findIndex((b) => b.boardNo === record.boardNo);
    if (existingIdx >= 0) {
      history[existingIdx] = record;
    } else {
      history.push(record);
    }
    state.boardHistory = history;
  }

  private async finalizeBoard(
    state: TableState,
    source: "tricks" | "claim"
  ): Promise<void> {
    const vulnerable = state.vulnerable ?? vulnerabilityForBoard(state.boardNo);
    const { contract, doubled } = this.extractContractMeta(state);
    const scoreNS = calculateBoardScoreNS({
      contract,
      declarer: state.declarer,
      doubled,
      tricksWon: state.tricksWon,
      vulnerable,
    });

    const pbnBoardResult = !state.lifecycle?.managedByTournament
      ? sanitizePbnBoardResult(state.pbnBoardResult, state.phase, state.boardNo)
      : undefined;

    const resultText = formatBoardResult(contract, state.declarer, state.tricksWon);
    this.recordCompletedBoard(state, {
      boardNo: state.boardNo,
      dealer: state.dealer,
      vulnerable,
      contract,
      declarer: state.declarer,
      tricksWon: { ...state.tricksWon },
      result: resultText,
      nsScore: scoreNS,
      ...(pbnBoardResult !== undefined ? { pbnBoardResult } : {}),
    });

    const payload = {
      boardNo: state.boardNo,
      contract,
      declarer: state.declarer,
      doubled,
      tricksWon: { ...state.tricksWon },
      vulnerable,
      scoreNS,
      source,
      ...(pbnBoardResult !== undefined ? { pbnBoardResult } : {}),
    };

    this.appendAndBroadcastEvent(state, "board_finished", payload);

    const key = `${state.tableId}:${state.round ?? 0}:${state.boardNo}`;
    if (state.lifecycle?.managedByTournament && state.tournamentId && state.lastReportedBoardKey !== key) {
      const stub = this.env.TOURNAMENT_OBJECT.get(
        this.env.TOURNAMENT_OBJECT.idFromName(state.tournamentId)
      );
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      };
      if (this.env.ADMIN_KEY) headers["X-Admin-Key"] = this.env.ADMIN_KEY;

      const res = await stub
        .fetch(
          new Request("https://internal/record-board-result", {
            method: "POST",
            headers,
            body: JSON.stringify({
              idempotencyKey: key,
              tableId: state.tableId,
              round: state.round ?? 1,
              matchId: state.matchId,
              room: state.room,
              result: payload,
            }),
          })
        )
        .catch(() => null);

      if (res?.ok) {
        state.lastReportedBoardKey = key;
      }
    }
  }

  private applyEngineUpdate(state: TableState, next: EngineState): void {
    state.phase = next.phase;
    state.boardNo = next.boardNo;
    state.dealer = next.dealer;
    state.declarer = next.declarer;
    state.dummySeat = next.dummySeat;
    state.dummyRevealed = next.dummyRevealed;
    state.turn = next.turn;
    state.contract = next.contract;
    state.auction = next.auction;
    state.hands = next.hands;
    state.trick = next.trick;
    state.tricksWon = next.tricksWon;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const meta = await this.loadLifecycle(now);

    if (meta.managedByTournament) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const stored = await this.ctx.storage.get<TableState>(STORAGE_KEYS.state);
    if (stored) {
      if (!stored.lifecycle) stored.lifecycle = meta;
      if (stored.paused === undefined) stored.paused = false;
      if (stored.turnStartedAt === undefined) stored.turnStartedAt = null;
      if (stored.turnWarnedForKey === undefined) stored.turnWarnedForKey = null;

      const turnCtx = this.getActiveTurnTimeoutContext(stored);
      if (turnCtx) {
        if (now >= turnCtx.deadlineAt) {
          const botName = `Bot ${turnCtx.seat}`;
          stored.seats[turnCtx.seat] = { name: botName, isRobot: true };
          this.rebalanceRobotExecutors(stored, turnCtx.seat);
          const msSinceTurnStarted = Math.max(0, now - turnCtx.startedAt);
          stored.turnStartedAt = now;
          stored.turnWarnedForKey = null;

          this.appendAndBroadcastEvent(stored, "turn_timeout", {
            seat: turnCtx.seat,
            action: "bot_takeover",
            msSinceTurnStarted,
          });
          this.appendAndBroadcastEvent(stored, "seat_changed", {
            seat: turnCtx.seat,
            connected: false,
            isRobot: true,
            name: botName,
            reason: "timeout",
          });
          await this.resolvePendingClaimIfReady(stored);
          await this.saveState(stored);
          this.broadcastSnapshots(stored);

          if (stored.isOpen) {
            try {
              const regStub = this.env.REGISTRY_OBJECT.get(this.env.REGISTRY_OBJECT.idFromName("global"));
              await regStub.fetch(
                new Request("https://internal/tables/open/upsert", {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...(this.env.ADMIN_KEY ? { "X-Admin-Key": this.env.ADMIN_KEY } : {}),
                  },
                  body: JSON.stringify({
                    tableId: stored.tableId,
                    title: stored.title,
                    isOpen: true,
                    boardNo: stored.boardNo,
                    seats: serializeTableInfo(stored).seats,
                  }),
                })
              );
            } catch {
              // registry-sync best-effort bij timeout
            }
          }

          await this.scheduleNextAlarm(stored);
          return;
        }

        if (turnCtx.warnAt !== null && now >= turnCtx.warnAt && stored.turnWarnedForKey !== turnCtx.key) {
          stored.turnWarnedForKey = turnCtx.key;
          this.appendAndBroadcastEvent(stored, "turn_timeout_warning", {
            seat: turnCtx.seat,
            deadlineAt: turnCtx.deadlineAt,
            remainingMs: Math.max(0, turnCtx.deadlineAt - now),
          });
          await this.saveState(stored);
          await this.scheduleNextAlarm(stored);
          return;
        }
      }
    }

    if (this.ctx.getWebSockets().length > 0) {
      await this.scheduleNextAlarm(stored ?? undefined);
      return;
    }

    const idleMs = getIdleMs(this.env);
    const purgeMs = getPurgeMs(this.env);
    const elapsed = now - meta.lastActivityAt;

    if (elapsed >= purgeMs) {
      const storedForRegistry = await this.ctx.storage.get<TableState>(STORAGE_KEYS.state);
      const regTableId = storedForRegistry?.tableId ?? this.ctx.id.toString();
      try {
        const regStub = this.env.REGISTRY_OBJECT.get(this.env.REGISTRY_OBJECT.idFromName("global"));
        await regStub.fetch(
          new Request("https://internal/tables/open/upsert", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(this.env.ADMIN_KEY ? { "X-Admin-Key": this.env.ADMIN_KEY } : {}),
            },
            body: JSON.stringify({
              tableId: regTableId,
              title: storedForRegistry?.title,
              isOpen: false,
              status: "closed",
              boardNo: storedForRegistry?.boardNo,
              seats: storedForRegistry?.seats,
            }),
          })
        );
      } catch {
        // registry-sync best-effort bij purge
      }
      await this.ctx.storage.deleteAll();
      await this.saveLifecycle({
        state: "expired",
        lastActivityAt: now,
        managedByTournament: false,
      });
      return;
    }

    if (elapsed >= idleMs) {
      const next: LifecycleMeta = {
        ...meta,
        state: "inactive",
        inactiveSince: meta.inactiveSince ?? now,
      };
      await this.saveLifecycle(next);

      const stored = await this.ctx.storage.get<TableState>(STORAGE_KEYS.state);
      if (stored) {
        stored.lifecycle = next;
        await this.ctx.storage.put(STORAGE_KEYS.state, stored);
      }

      await this.ctx.storage.setAlarm(meta.lastActivityAt + purgeMs);
      return;
    }

    await this.ctx.storage.setAlarm(meta.lastActivityAt + idleMs);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);


    if (url.pathname === "/ping") {
      const state = await this.loadState();
      return Response.json({
        table: state.tableId,
        seq: state.seq,
        phase: state.phase,
        turn: state.turn,
        paused: Boolean(state.paused),
        lifecycle: state.lifecycle?.state ?? "active",
      });
    }

    if (url.pathname === "/delete" && request.method === "DELETE") {
      if (!this.authorizeAdmin(request)) {
        return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
      }
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(CLOSE_CODES.TABLE_EXPIRED, "Tafel verwijderd");
        } catch {
          // negeer reeds gesloten sockets
        }
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({ ok: true, deletedTableId: this.tableIdFromCtx() });
    }

    if (url.pathname === "/reset") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /reset", { status: 405 });
      }
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const current = await this.loadState();
      const fresh = defaultState(
        current.tableId,
        current.tokens,
        current.lifecycle?.managedByTournament ?? false
      );
      fresh.seq = current.seq;
      fresh.events = current.events;
      fresh.robotMeta = {
        executors: {},
        epoch: (current.robotMeta?.epoch ?? 0) + 1,
      };
      await this.saveState(fresh);
      await this.scheduleNextAlarm(fresh);

      this.appendAndBroadcastEvent(fresh, "seat_changed", {
        reset: true,
        boardNo: fresh.boardNo,
        phase: fresh.phase,
      });
      await this.saveState(fresh);
      this.broadcastSnapshots(fresh);

      return Response.json({ ok: true, tableId: fresh.tableId, seq: fresh.seq });
    }

    if (url.pathname === "/pause" || url.pathname === "/resume") {
      if (request.method !== "POST") {
        return new Response(`Gebruik POST voor ${url.pathname}`, { status: 405 });
      }
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { reason?: string };
      const state = await this.loadState();
      const pausing = url.pathname === "/pause";

      if (pausing) {
        if (!state.paused) {
          state.phaseBeforePause = state.phase;
        }
        state.paused = true;
        state.pausedReason = body.reason ?? "Gepauzeerd door TD";
        state.phase = "PAUSED";
      } else {
        state.paused = false;
        state.pausedReason = undefined;
        state.phase =
          state.phaseBeforePause && state.phaseBeforePause !== "PAUSED"
            ? state.phaseBeforePause
            : state.boardNo > 0
              ? "PLAYING"
              : "WAITING_FOR_PLAYERS";
        state.phaseBeforePause = undefined;
        if (state.turn) {
          state.turnStartedAt = Date.now();
          state.turnWarnedForKey = null;
        }
      }

      await this.saveState(state);
      await this.scheduleNextAlarm(state);
      this.broadcastSnapshots(state);

      return Response.json({
        ok: true,
        paused: state.paused,
        phase: state.phase,
        seq: state.seq,
      });
    }

    if (url.pathname === "/replace-seat") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /replace-seat", { status: 405 });
      }
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        seat?: Seat;
        name?: string;
      };
      if (!body.seat || !SEATS.includes(body.seat)) {
        return new Response("Ongeldige stoel", { status: 400 });
      }

      const state = await this.loadState();
      const freshToken = `tok_${body.seat}_${crypto.randomUUID().replace(/-/g, "")}`;
      state.tokens[body.seat] = freshToken;
      const seatName = normalizeNonPlaceholderName(body.name) ?? ( body.name?.trim() || undefined );
      state.seats[body.seat] = { name: seatName, isRobot: false };

      const closedSockets = new Set<WebSocket>();
      for (const client of this.ctx.getWebSockets()) {
        const cAtt = client.deserializeAttachment() as SocketAttachment | null;
        if (cAtt?.role === body.seat) {
          closedSockets.add(client);
          client.close(CLOSE_CODES.REPLACED, "REPLACED");
        }
      }

      this.rebalanceRobotExecutors(state, body.seat);
      this.appendAndBroadcastEvent(state, "seat_changed", {
        seat: body.seat,
        connected: false,
        replaced: true,
        name: seatName ?? "Speler",
      });
      await this.saveState(state);
      this.broadcastSnapshots(state, undefined, closedSockets);

      return Response.json({
        ok: true,
        tableId: state.tableId,
        seat: body.seat,
        token: freshToken,
      });
    }

    if (url.pathname === "/connected-count" && request.method === "GET") {
      const seats = new Set<Seat>();
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() as SocketAttachment | null;
        if (att?.role && att.role !== "spec") {
          seats.add(att.role);
        }
      }
      return Response.json({
        ok: true,
        connectedPlayers: seats.size,
        seats: Array.from(seats),
      });
    }

    if (url.pathname === "/notify" && request.method === "POST") {
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const payload = (await request.json().catch(() => ({}))) as {
        type?: string;
        tournamentId?: string;
        round?: number;
        id?: string;
        text?: string;
        announcementType?: "broadcast" | "restart";
        ts?: number;
      };
      if (payload.type === "td_announcement") {
        const text = sanitizeChatText(payload.text, 280);
        if (!text) {
          return Response.json(
            { ok: false, error: "INVALID_TEXT" },
            { status: 400 }
          );
        }
        const announcementType: "broadcast" | "restart" =
          payload.announcementType === "restart" ? "restart" : "broadcast";
        const ts =
          typeof payload.ts === "number" && Number.isFinite(payload.ts)
            ? payload.ts
            : Date.now();
        const id =
          typeof payload.id === "string" && payload.id.trim()
            ? payload.id.trim()
            : `ann_${crypto.randomUUID()}`;
        const state = await this.loadState();
        const announcement: TdAnnouncement = {
          id,
          text,
          ts,
          type: announcementType,
        };
        state.tdAnnouncement = announcement;
        this.appendAndBroadcastEvent(state, "td_announcement", {
          id,
          text,
          ts,
          type: announcementType,
        });
        await this.saveState(state);
        this.broadcastSnapshots(state);
        return Response.json({ ok: true, tdAnnouncement: announcement });
      }
      const message = JSON.stringify({
        type: payload.type ?? "round_changed",
        tournamentId: payload.tournamentId,
        round: payload.round,
        ts: Date.now(),
      });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(message);
        } catch {
          // Negeer gesloten sockets
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/td-announcement" && request.method === "DELETE") {
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const state = await this.loadState();
      delete state.tdAnnouncement;
      this.appendAndBroadcastEvent(state, "td_announcement_cleared", {});
      await this.saveState(state);
      this.broadcastSnapshots(state);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/td-call") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /td-call", { status: 405 });
      }
      const state = await this.loadState();
      if (!this.isLinkedTournamentTable(state)) {
        return Response.json(
          {
            ok: false,
            error: "NOT_TOURNAMENT_TABLE",
            message: "TD-oproep is alleen toegestaan op toernooitafels",
          },
          { status: 403 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        tableId?: unknown;
        reason?: unknown;
        note?: unknown;
        seat?: unknown;
      } | null;

      const parsedFromTable = this.parseTournamentIdFromTableId(state.tableId);
      const parsedFromBody =
        typeof body?.tableId === "string"
          ? this.parseTournamentIdFromTableId(body.tableId)
          : null;

      const tableTournamentId = state.tournamentId || parsedFromTable?.tournamentId;
      if (
        tableTournamentId &&
        parsedFromBody &&
        parsedFromBody.tournamentId !== tableTournamentId
      ) {
        return Response.json(
          {
            ok: false,
            error: "TOURNAMENT_MISMATCH",
            tableTournamentId,
            bodyTournamentId: parsedFromBody.tournamentId,
          },
          { status: 401 }
        );
      }

      const tournamentId = tableTournamentId || parsedFromBody?.tournamentId;
      if (!tournamentId) {
        return Response.json(
          { ok: false, error: "MISSING_TOURNAMENT_ID" },
          { status: 403 }
        );
      }
      if (!state.tournamentId) {
        state.tournamentId = tournamentId;
      }

      const participantToken = request.headers.get("X-Participant-Token")?.trim() ?? "";
      if (!participantToken) {
        return Response.json(
          { ok: false, error: "MISSING_TOKEN" },
          { status: 401 }
        );
      }
      if (!participantToken.startsWith("ptk_")) {
        return Response.json(
          { ok: false, error: "WRONG_TOKEN_TYPE", expected: "ptk_..." },
          { status: 401 }
        );
      }

      const tStub = this.env.TOURNAMENT_DO.get(
        this.env.TOURNAMENT_DO.idFromName(tournamentId)
      );
      const seatRes = await tStub
        .fetch(
          new Request(
            `https://internal/player-seat?token=${encodeURIComponent(participantToken)}`,
            { method: "GET" }
          )
        )
        .catch(() => null);
      if (!seatRes) {
        return Response.json(
          { ok: false, error: "TOURNAMENT_UNAVAILABLE" },
          { status: 503 }
        );
      }
      if (!seatRes.ok) {
        const seatErr = (await seatRes.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (seatRes.status === 404 && seatErr?.error === "TOURNAMENT_NOT_FOUND") {
          return Response.json(
            { ok: false, error: "TOURNAMENT_NOT_FOUND", tournamentId },
            { status: 404 }
          );
        }
        return Response.json(
          { ok: false, error: "TOKEN_NOT_FOUND", tournamentId },
          { status: 401 }
        );
      }

      const seatData = (await seatRes.json().catch(() => null)) as {
        ok?: boolean;
        pairId?: string;
        round?: number;
        tableId?: string | null;
        direction?: "NS" | "EW" | null;
        isBye?: boolean;
      } | null;

      const expectedTableId = seatData?.tableId ?? null;
      const tableMatches =
        Boolean(expectedTableId) &&
        (expectedTableId === state.tableId ||
          state.tableId === `${tournamentId}-${expectedTableId}` ||
          state.tableId === `${tournamentId}_${expectedTableId}`);
      const roundMatches =
        typeof state.round !== "number" ||
        (typeof seatData?.round === "number" && seatData.round === state.round);

      if (
        !seatData?.ok ||
        !seatData.direction ||
        seatData.isBye ||
        !tableMatches ||
        !roundMatches
      ) {
        return Response.json(
          { ok: false, error: "NOT_ASSIGNED_TO_TABLE" },
          { status: 403 }
        );
      }

      const reason = sanitizeExplanationText(body?.reason);
      if (!reason) {
        return Response.json(
          { ok: false, error: "INVALID_REASON", message: "Reden voor TD-oproep is verplicht" },
          { status: 400 }
        );
      }
      const note =
        body?.note !== undefined ? sanitizeChatText(body.note) ?? undefined : undefined;

      const allowedSeats: Seat[] =
        seatData.direction === "NS" ? ["N", "Z"] : ["O", "W"];
      let seat: Seat | undefined;
      if (typeof body?.seat === "string" && body.seat.trim()) {
        const candidate = body.seat.trim().toUpperCase();
        if (!isSeat(candidate) || !allowedSeats.includes(candidate)) {
          return Response.json(
            { ok: false, error: "INVALID_SEAT", message: "Stoel behoort niet tot dit paar" },
            { status: 403 }
          );
        }
        seat = candidate;
      } else {
        seat =
          allowedSeats.find((s) => seatData.pairId && state.seats[s]?.pairId === seatData.pairId) ??
          allowedSeats[0];
      }

      const createdAt = Date.now();
      const round =
        typeof state.round === "number"
          ? state.round
          : typeof seatData.round === "number"
            ? seatData.round
            : 1;
      const board = state.boardNo;
      const tdCall: TdCallState = {
        id: crypto.randomUUID(),
        reason,
        ...(note !== undefined ? { note } : {}),
        seat,
        board,
        round,
        createdAt,
        status: "ACTIVE",
      };

      const flagTableId = expectedTableId || this.shortTournamentTableId(state);
      const notifyRes = await tStub
        .fetch(
          new Request("https://internal/td-call", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Participant-Token": participantToken,
            },
            body: JSON.stringify({
              flagId: tdCall.id,
              tableId: flagTableId,
              round: tdCall.round,
              board: tdCall.board,
              seat: tdCall.seat,
              reason: tdCall.reason,
              ...(tdCall.note !== undefined ? { note: tdCall.note } : {}),
              createdAt: tdCall.createdAt,
            }),
          })
        )
        .catch(() => null);

      if (!notifyRes || !notifyRes.ok) {
        return Response.json(
          { ok: false, error: "TOURNAMENT_CALL_FAILED" },
          { status: notifyRes ? notifyRes.status : 503 }
        );
      }

      const systemMessage = `Arbiter opgeroepen door ${seat} (bord ${board}): ${reason}`;
      state.activeTdCall = tdCall;
      state.tdStatusMessage = { text: systemMessage, ts: createdAt, type: "td_call" };
      this.appendTdLog(state, {
        id: tdCall.id,
        action: "td_call",
        seat,
        board,
        round,
        detail: note ? `${reason} (${note})` : reason,
        ts: createdAt,
      });

      this.appendAndBroadcastEvent(state, "td_call_created", {
        id: tdCall.id,
        seat: tdCall.seat,
        board: tdCall.board,
        round: tdCall.round,
        reason: tdCall.reason,
        ...(tdCall.note !== undefined ? { note: tdCall.note } : {}),
        status: tdCall.status,
        createdAt: tdCall.createdAt,
        systemMessage,
      });
      await this.saveState(state);
      this.broadcastSnapshots(state);

      return Response.json({
        ok: true,
        tdCall,
        systemMessage,
        seq: state.seq,
      });
    }

    if (url.pathname === "/td-call/resolve") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /td-call/resolve", { status: 405 });
      }
      const state = await this.loadState();
      const auth = await this.verifyTournamentTdToken(state, request);
      if (!auth.ok) return auth.response;

      const body = (await request.json().catch(() => null)) as {
        flagId?: unknown;
        resolution?: unknown;
      } | null;

      const resolution =
        body?.resolution !== undefined ? sanitizeChatText(body.resolution) ?? undefined : undefined;
      const requestedFlagId =
        typeof body?.flagId === "string" && body.flagId.trim() ? body.flagId.trim() : undefined;
      const flagId = requestedFlagId ?? state.activeTdCall?.id;
      const resolvedAt = Date.now();

      const tStub = this.env.TOURNAMENT_DO.get(
        this.env.TOURNAMENT_DO.idFromName(state.tournamentId!)
      );
      const resolveRes = await tStub
        .fetch(
          new Request("https://internal/td-call/resolve", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-TD-Token": auth.tdToken,
            },
            body: JSON.stringify({
              ...(flagId ? { flagId } : {}),
              tableId: state.tableId,
              shortTableId: this.shortTournamentTableId(state),
              ...(resolution !== undefined ? { resolution } : {}),
              resolvedAt,
            }),
          })
        )
        .catch(() => null);

      if (!resolveRes || (!resolveRes.ok && resolveRes.status !== 404)) {
        return Response.json(
          { ok: false, error: "TOURNAMENT_RESOLVE_FAILED" },
          { status: resolveRes ? resolveRes.status : 503 }
        );
      }

      if (resolveRes.status === 404 && !state.activeTdCall) {
        return Response.json(
          { ok: false, error: "TD_CALL_NOT_FOUND" },
          { status: 404 }
        );
      }

      const prevCall = state.activeTdCall;
      const resolvedCall: TdCallState = prevCall
        ? {
            ...prevCall,
            status: "RESOLVED",
            resolvedAt,
            ...(resolution !== undefined ? { resolution } : {}),
          }
        : {
            id: flagId ?? crypto.randomUUID(),
            reason: "Arbiteroproep",
            seat: "N",
            board: state.boardNo,
            round: state.round ?? 1,
            createdAt: resolvedAt,
            status: "RESOLVED",
            resolvedAt,
            ...(resolution !== undefined ? { resolution } : {}),
          };

      const systemMessage = resolution
        ? `Arbiteroproep afgehandeld: ${resolution}`
        : "Arbiteroproep afgehandeld";

      state.activeTdCall = null;
      state.tdStatusMessage = { text: systemMessage, ts: resolvedAt, type: "td_resolve" };
      this.appendTdLog(state, {
        action: "td_call_resolve",
        seat: resolvedCall.seat,
        board: resolvedCall.board,
        round: resolvedCall.round,
        detail: resolution ?? "Afgehandeld",
        ts: resolvedAt,
      });

      this.appendAndBroadcastEvent(state, "td_call_resolved", {
        id: resolvedCall.id,
        seat: resolvedCall.seat,
        board: resolvedCall.board,
        round: resolvedCall.round,
        ...(resolution !== undefined ? { resolution } : {}),
        status: "RESOLVED",
        resolvedAt,
        systemMessage,
      });
      await this.saveState(state);
      this.broadcastSnapshots(state);

      return Response.json({
        ok: true,
        tdCall: resolvedCall,
        systemMessage,
        seq: state.seq,
      });
    }

    if (url.pathname === "/td-chat") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /td-chat", { status: 405 });
      }
      const state = await this.loadState();
      const auth = await this.verifyTournamentTdToken(state, request);
      if (!auth.ok) return auth.response;

      if (state.activeTdCall?.status !== "ACTIVE") {
        return Response.json(
          { ok: false, error: "NO_ACTIVE_TD_CALL" },
          { status: 409 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        text?: unknown;
      } | null;
      const text = sanitizeChatText(body?.text);
      if (!text) {
        return Response.json(
          { ok: false, error: "EMPTY_CHAT_MESSAGE" },
          { status: 400 }
        );
      }

      const chatEntry: ChatMessage = {
        id: crypto.randomUUID(),
        seat: "TD",
        name: auth.tdDisplayName?.trim() || "TD",
        text,
        ts: Date.now(),
      };
      state.chat = [...(state.chat ?? []), chatEntry].slice(-MAX_CHAT_MESSAGES);
      this.appendAndBroadcastEvent(state, "chat_message", { ...chatEntry });
      await this.touchActivity(state);
      await this.saveState(state);

      return Response.json({
        ok: true,
        message: chatEntry,
        seq: state.seq,
      });
    }

    if (url.pathname === "/td-undo-bid") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /td-undo-bid", { status: 405 });
      }
      const state = await this.loadState();
      const auth = await this.verifyTournamentTdToken(state, request);
      if (!auth.ok) return auth.response;

      const hasPlayedCards =
        state.trick.length > 0 ||
        (state.completedTricks?.length ?? 0) > 0 ||
        state.tricksWon.NS > 0 ||
        state.tricksWon.EW > 0;

      const canUndoFromPassedOut =
        state.phase === "BOARD_FINISHED" &&
        state.auction.length === 4 &&
        !state.contract &&
        !hasPlayedCards;
      const canUndoFromOpeningLead =
        state.phase === "OPENING_LEAD" && state.auction.length > 0 && !hasPlayedCards;
      const canUndoFromBidding = state.phase === "BIDDING" && state.auction.length > 0;

      if (!canUndoFromBidding && !canUndoFromOpeningLead && !canUndoFromPassedOut) {
        return Response.json(
          {
            ok: false,
            error: "CANNOT_UNDO_BID",
            message: "Geen bod om terug te nemen in de huidige fase",
          },
          { status: 409 }
        );
      }

      const removed = state.auction.pop()!;
      const now = Date.now();
      state.phase = "BIDDING";
      state.turn = removed.seat;
      state.contract = null;
      state.declarer = null;
      state.dummySeat = null;
      state.dummyRevealed = false;
      state.pendingClaim = null;
      state.turnStartedAt = now;
      state.turnWarnedForKey = null;

      if (canUndoFromPassedOut && Array.isArray(state.boardHistory) && state.boardHistory.length > 0) {
        const last = state.boardHistory[state.boardHistory.length - 1];
        if (last.boardNo === state.boardNo && last.contract === null) {
          state.boardHistory.pop();
        }
        state.lastReportedBoardKey = undefined;
      }

      const systemMessage = `TD heeft laatste bod (${removed.seat}: ${removed.call}) teruggenomen`;
      state.tdStatusMessage = { text: systemMessage, ts: now, type: "td_undo_bid" };
      this.appendTdLog(state, {
        action: "td_undo_bid",
        seat: removed.seat,
        board: state.boardNo,
        round: state.round,
        detail: `Bod teruggenomen: ${removed.seat} ${removed.call}`,
        ts: now,
      });

      this.appendAndBroadcastEvent(state, "td_undo_bid", {
        seat: removed.seat,
        call: removed.call,
        board: state.boardNo,
        round: state.round,
        nextTurn: state.turn,
        phase: state.phase,
        systemMessage,
      });
      await this.saveState(state);
      this.broadcastSnapshots(state);

      return Response.json({
        ok: true,
        undone: { seat: removed.seat, call: removed.call },
        phase: state.phase,
        turn: state.turn,
        auctionLen: state.auction.length,
        systemMessage,
        seq: state.seq,
      });
    }

    if (url.pathname === "/td-undo-card") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /td-undo-card", { status: 405 });
      }
      const state = await this.loadState();
      const auth = await this.verifyTournamentTdToken(state, request);
      if (!auth.ok) return auth.response;

      const now = Date.now();
      let reopenedTrick = false;
      let undone: TrickCard | undefined;

      if (state.trick.length > 0) {
        undone = state.trick.pop()!;
      } else if (state.completedTricks && state.completedTricks.length > 0) {
        const lastTrick = state.completedTricks.pop()!;
        const winningSide = sideOf(lastTrick.winner);
        state.tricksWon[winningSide] = Math.max(0, state.tricksWon[winningSide] - 1);
        state.trick = [...lastTrick.cards];
        undone = state.trick.pop()!;
        reopenedTrick = true;
      } else {
        return Response.json(
          {
            ok: false,
            error: "CANNOT_UNDO_CARD",
            message: "Geen gespeelde kaart om terug te nemen",
          },
          { status: 409 }
        );
      }

      if (!state.hands[undone.seat].includes(undone.card)) {
        state.hands[undone.seat].push(undone.card);
      }

      const wasBoardFinished = state.phase === "BOARD_FINISHED";
      const isBackToOpeningLead =
        state.trick.length === 0 &&
        (state.completedTricks?.length ?? 0) === 0 &&
        state.tricksWon.NS === 0 &&
        state.tricksWon.EW === 0;

      state.turn = undone.seat;
      state.pendingClaim = null;
      state.turnStartedAt = now;
      state.turnWarnedForKey = null;

      if (isBackToOpeningLead) {
        state.phase = "OPENING_LEAD";
        state.dummyRevealed = false;
      } else {
        state.phase = "PLAYING";
      }

      if (wasBoardFinished && Array.isArray(state.boardHistory) && state.boardHistory.length > 0) {
        const last = state.boardHistory[state.boardHistory.length - 1];
        if (last.boardNo === state.boardNo) {
          state.boardHistory.pop();
        }
        state.lastReportedBoardKey = undefined;
      }

      const systemMessage = reopenedTrick
        ? `TD heeft laatste kaart (${undone.seat}: ${undone.card}) teruggenomen en slag heropend`
        : `TD heeft laatste kaart (${undone.seat}: ${undone.card}) teruggenomen`;
      state.tdStatusMessage = { text: systemMessage, ts: now, type: "td_undo_card" };
      this.appendTdLog(state, {
        action: "td_undo_card",
        seat: undone.seat,
        board: state.boardNo,
        round: state.round,
        detail: reopenedTrick
          ? `Kaart teruggenomen (slag heropend): ${undone.seat} ${undone.card}`
          : `Kaart teruggenomen: ${undone.seat} ${undone.card}`,
        ts: now,
      });

      this.appendAndBroadcastEvent(state, "td_undo_card", {
        seat: undone.seat,
        card: undone.card,
        board: state.boardNo,
        round: state.round,
        reopenedTrick,
        nextTurn: state.turn,
        phase: state.phase,
        tricksWon: { ...state.tricksWon },
        systemMessage,
      });
      await this.saveState(state);
      this.broadcastSnapshots(state);

      return Response.json({
        ok: true,
        undone: { seat: undone.seat, card: undone.card },
        reopenedTrick,
        phase: state.phase,
        turn: state.turn,
        trickLen: state.trick.length,
        tricksWon: { ...state.tricksWon },
        systemMessage,
        seq: state.seq,
      });
    }

    if (url.pathname === "/init") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /init", { status: 405 });
      }
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as {
        tableId?: string;
        title?: string;
        tournamentId?: string;
        round?: number;
        isOpen?: boolean;
        startBoardNo?: number;
        managedByTournament?: boolean;
        inactivityTimeout?: InactivityTimeoutConfig;
        seats?: Partial<Record<Seat, { name?: string; isRobot?: boolean; pairId?: string }>>;
        tokens?: Partial<Record<TokenRole, string>>;
      };
      const tableId = body.tableId || this.tableIdFromCtx();
      const parsedFromTable = this.parseTournamentIdFromTableId(tableId);
      const isManagedByTournament = Boolean(body.managedByTournament || parsedFromTable);
      const generatedTokens = generateSeatTokens();
      const tokens: Record<TokenRole, string> = {
        N: body.tokens?.N?.trim() || generatedTokens.N,
        O: body.tokens?.O?.trim() || generatedTokens.O,
        Z: body.tokens?.Z?.trim() || generatedTokens.Z,
        W: body.tokens?.W?.trim() || generatedTokens.W,
        spec: body.tokens?.spec?.trim() || generatedTokens.spec,
      };
      const fresh = defaultState(tableId, tokens, isManagedByTournament);
      const trimmedTitle = body.title?.trim();
      if (trimmedTitle) fresh.title = trimmedTitle;
      const trimmedTournamentId = body.tournamentId?.trim();
      if (trimmedTournamentId) {
        fresh.tournamentId = trimmedTournamentId;
      } else if (parsedFromTable) {
        fresh.tournamentId = parsedFromTable.tournamentId;
      }
      if (typeof body.round === "number" && Number.isInteger(body.round) && body.round > 0) {
        fresh.round = body.round;
      }
      if (typeof body.isOpen === "boolean") fresh.isOpen = body.isOpen;
      const normalizedTimeout = normalizeInactivityTimeout(
        body.inactivityTimeout,
        isManagedByTournament
      );
      if (normalizedTimeout) {
        fresh.inactivityTimeout = normalizedTimeout;
      }
      if (
        typeof body.startBoardNo === "number" &&
        Number.isInteger(body.startBoardNo) &&
        body.startBoardNo > 0 &&
        !isManagedByTournament
      ) {
        fresh.boardNo = body.startBoardNo;
      }
      const incomingBoard = (body as {
        board?: { boardNo?: number; dealer?: string; deal?: string };
      }).board;
      if (incomingBoard?.deal) {
        const convertedHands = pbnDealToEngineHands(incomingBoard.deal);
        if (convertedHands) {
          fresh.hands = convertedHands;
          if (typeof incomingBoard.boardNo === "number") {
            fresh.boardNo = incomingBoard.boardNo;
          }
          const dealerSeat =
            (incomingBoard.dealer && PBN_SEAT_TO_ENGINE[incomingBoard.dealer.toUpperCase()]) ||
            PBN_SEAT_TO_ENGINE[incomingBoard.deal.split(":")[0]?.trim().toUpperCase() ?? ""];
          if (dealerSeat) {
            fresh.dealer = dealerSeat;
            fresh.turn = dealerSeat;
          }
        }
      }
      if (body.seats) {
        for (const seat of SEATS) {
          const incomingSeat = body.seats[seat];
          if (incomingSeat) {
            fresh.seats[seat] = {
              name: normalizeNonPlaceholderName(incomingSeat.name) ?? incomingSeat.name?.trim(),
              isRobot: Boolean(incomingSeat.isRobot),
              ...(typeof incomingSeat.pairId === "string" && incomingSeat.pairId.trim()
                ? { pairId: incomingSeat.pairId.trim() }
                : {}),
            };
          }
        }
      }
      await this.saveState(fresh);
      await this.scheduleNextAlarm(fresh);
      return Response.json({ ok: true, tableId, tokens, title: fresh.title, isOpen: Boolean(fresh.isOpen), boardNo: fresh.boardNo, ...(fresh.inactivityTimeout ? { inactivityTimeout: fresh.inactivityTimeout } : {}) });
    }

    const seatRobotMatch = url.pathname.match(/^\/seats\/([NOZW])\/robot$/);
    if (seatRobotMatch && (request.method === "POST" || request.method === "DELETE")) {
      const targetSeat = seatRobotMatch[1] as Seat;
      const state = await this.loadState();
      if (!state) {
        return new Response(JSON.stringify({ ok: false, error: "NOT_FOUND" }), { status: 404, headers: { "Content-Type": "application/json" } });
      }
      const isAdminOrTd = this.authorizeAdmin(request);
      if (state.lifecycle?.managedByTournament) {
        if (!isAdminOrTd) {
          return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
        }
      } else {
        const seatToken = request.headers.get("X-Seat-Token")?.trim();
        const seatRole = this.resolveRoleFromToken(state, seatToken);
        const isPlayerToken = Boolean(seatRole && seatRole !== "spec");
        if (!isPlayerToken && !isAdminOrTd) {
          return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
        }
      }
      let body: { name?: string; enabled?: boolean } = {};
      if (request.method === "POST") {
        try {
          body = (await request.json()) as { name?: string; enabled?: boolean };
        } catch {
          body = {};
        }
      }
      const wantRobot = request.method === "DELETE" ? false : body.enabled !== false;
      const connectedSeats = this.getConnectedSeats();
      const currentSeat = state.seats[targetSeat];
      const hasHumanSeat = Boolean(currentSeat?.name && !currentSeat?.isRobot);

      if (wantRobot && (connectedSeats.has(targetSeat) || hasHumanSeat) && !currentSeat?.isRobot) {
        return new Response(JSON.stringify({ ok: false, error: "SEAT_OCCUPIED", seat: targetSeat }), { status: 409, headers: { "Content-Type": "application/json" } });
      }

      if (wantRobot) {
        const botName = body.name?.trim() || `Bot ${targetSeat}`;
        state.seats[targetSeat] = { name: botName, isRobot: true };
      } else {
        if (connectedSeats.has(targetSeat) && !currentSeat?.isRobot) {
          return new Response(JSON.stringify({ ok: false, error: "SEAT_OCCUPIED", seat: targetSeat }), { status: 409, headers: { "Content-Type": "application/json" } });
        }
        state.seats[targetSeat] = { isRobot: false };
      }

      this.rebalanceRobotExecutors(state);
      this.appendAndBroadcastEvent(state, "seat_changed", {
        seat: targetSeat,
        connected: false,
        name: wantRobot ? state.seats[targetSeat].name : undefined,
        isRobot: wantRobot,
      });
      if (wantRobot) {
        await this.resolvePendingClaimIfReady(state);
      }
      await this.saveState(state);
      await this.scheduleNextAlarm(state);
      this.broadcastSnapshots(state);
      const sanitizedSeats = Object.fromEntries(
        SEATS.map((s) => {
          const { participantTokenHash: _ptHash, ...rest } = state.seats[s];
          return [s, rest];
        })
      ) as Record<Seat, { name?: string; isRobot: boolean; pairId?: string }>;
      return new Response(
        JSON.stringify({
          ok: true,
          tableId: state.tableId,
          seat: targetSeat,
          isRobot: wantRobot,
          title: state.title,
          isOpen: Boolean(state.isOpen),
          boardNo: state.boardNo,
          seats: sanitizedSeats,
          robotMeta: this.ensureRobotMeta(state),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/info" && request.method === "GET") {
      const state = await this.loadState();
      if (!state) {
        return new Response("Tafel niet gevonden", { status: 404 });
      }
      return Response.json(serializeTableInfo(state));
    }

    if (url.pathname === "/summary") {
      if (request.method !== "GET") {
        return new Response("Gebruik GET voor /summary", { status: 405 });
      }
      const state = await this.loadState();
      if (!state) {
        return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      }
      const seatToken = request.headers.get("X-Seat-Token")?.trim();
      const callerRole = this.resolveRoleFromToken(state, seatToken);
      if (!callerRole) {
        return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
      }
      return Response.json(serializeTableSummary(state));
    }

    if (url.pathname === "/visibility") {
      if (request.method !== "PATCH" && request.method !== "POST") {
        return new Response("Gebruik PATCH of POST voor /visibility", { status: 405 });
      }
      const state = await this.loadState();
      if (!state) {
        return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      }
      const seatToken = request.headers.get("X-Seat-Token")?.trim();
      const seatRole = this.resolveRoleFromToken(state, seatToken);
      const isPlayerToken = Boolean(seatRole && seatRole !== "spec");
      const isAdminOrTd = this.authorizeAdmin(request);

      if (!isPlayerToken && !isAdminOrTd) {
        return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
      }
      if (state.lifecycle?.managedByTournament) {
        return Response.json({ ok: false, error: "TOURNAMENT_TABLE_FORBIDDEN" }, { status: 403 });
      }

      const body = (await request.json().catch(() => null)) as { isOpen?: unknown } | null;
      if (!body || typeof body.isOpen !== "boolean") {
        return Response.json({ ok: false, error: "INVALID_IS_OPEN" }, { status: 400 });
      }

      state.isOpen = body.isOpen;
      await this.touchActivity(state);
      await this.saveState(state);

      return Response.json(serializeTableInfo(state));
    }

    if (url.pathname === "/leave") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /leave", { status: 405 });
      }
      const state = await this.loadState();
      if (!state) {
        return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      }
      const seatToken = request.headers.get("X-Seat-Token")?.trim();
      const seatRole = this.resolveRoleFromToken(state, seatToken);
      if (!seatRole) {
        return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
      }
      if (state.lifecycle?.managedByTournament) {
        return Response.json({ ok: false, error: "TOURNAMENT_TABLE_FORBIDDEN" }, { status: 403 });
      }
      if (seatRole === "spec") {
        return Response.json({ ok: true, seat: "spec", mode: "noop" });
      }

      const result = await this.vacateOrReplaceSeat(state, seatRole);
      return Response.json(result);
    }

    const releaseSeatMatch = url.pathname.match(/^\/seats\/([NOZW])\/release$/);
    if (releaseSeatMatch) {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /seats/:seat/release", { status: 405 });
      }
      const targetSeat = releaseSeatMatch[1] as Seat;
      const state = await this.loadState();
      if (!state) {
        return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      }
      const seatToken = request.headers.get("X-Seat-Token")?.trim();
      const callerRole = this.resolveRoleFromToken(state, seatToken);
      if (!callerRole) {
        return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
      }
      if (callerRole === "spec") {
        return Response.json({ ok: false, error: "SPECTATOR_FORBIDDEN" }, { status: 403 });
      }
      if (state.lifecycle?.managedByTournament) {
        return Response.json({ ok: false, error: "TOURNAMENT_TABLE_FORBIDDEN" }, { status: 403 });
      }
      const connectedSeats = this.getConnectedSeats();
      if (!connectedSeats.has(callerRole) || state.seats[callerRole]?.isRobot) {
        return Response.json({ ok: false, error: "CALLER_NOT_CONNECTED" }, { status: 403 });
      }
      if (callerRole === targetSeat) {
        return Response.json({ ok: false, error: "CANNOT_RELEASE_SELF" }, { status: 400 });
      }
      const targetInfo = state.seats[targetSeat];
      if (!targetInfo?.name || targetInfo.isRobot) {
        return Response.json({ ok: false, error: "SEAT_NOT_OCCUPIED" }, { status: 400 });
      }
      if (connectedSeats.has(targetSeat)) {
        return Response.json({ ok: false, error: "SEAT_STILL_CONNECTED" }, { status: 409 });
      }

      const result = await this.vacateOrReplaceSeat(state, targetSeat, "released");
      return Response.json(result);
    }

    if (url.pathname === "/pbn") {
      if (request.method !== "POST" && request.method !== "DELETE") {
        return new Response("Gebruik POST of DELETE voor /pbn", { status: 405 });
      }
      const state = await this.loadState();
      if (!state) {
        return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      }
      const seatToken = request.headers.get("X-Seat-Token")?.trim();
      const callerRole = this.resolveRoleFromToken(state, seatToken);
      if (!callerRole) {
        return Response.json({ ok: false, error: "INVALID_TOKEN" }, { status: 401 });
      }
      if (callerRole === "spec") {
        return Response.json({ ok: false, error: "SPECTATOR_FORBIDDEN" }, { status: 403 });
      }
      if (state.lifecycle?.managedByTournament) {
        return Response.json({ ok: false, error: "TOURNAMENT_TABLE_FORBIDDEN" }, { status: 403 });
      }

      if (request.method === "POST") {
        const rawBody = await request.json().catch(() => null);
        const validated = validatePbnPayload(rawBody);
        if (!validated.ok) {
          return Response.json(
            { ok: false, error: "INVALID_PBN", message: validated.message },
            { status: 400 }
          );
        }
        const deck: StoredPbnDeck = {
          ...(validated.label !== undefined ? { label: validated.label } : {}),
          boards: validated.boards,
          currentBoardIndex: 0,
          startedFromDeck: false,
          loadedBy: callerRole,
          loadedAt: Date.now(),
        };
        await this.savePbnDeck(deck);
        const pbnMeta = sanitizePbnMeta(buildPbnMeta(deck))!;
        state.pbnMeta = pbnMeta;

        this.appendAndBroadcastEvent(state, "pbn_loaded", {
          ...(pbnMeta.label !== undefined ? { label: pbnMeta.label } : {}),
          totalBoards: pbnMeta.totalBoards,
          boardNumbers: pbnMeta.boardNumbers,
          loadedBy: callerRole,
        });
        await this.touchActivity(state);
        await this.saveState(state);
        this.broadcastSnapshots(state);

        return Response.json({ ok: true, pbnMeta });
      }

      // DELETE /pbn
      await this.deletePbnDeck();
      delete state.pbnMeta;
      delete state.pbnBoardResult;

      this.appendAndBroadcastEvent(state, "pbn_cleared", {
        clearedBy: callerRole,
      });
      await this.touchActivity(state);
      await this.saveState(state);
      this.broadcastSnapshots(state);

      return Response.json({ ok: true });
    }

    if (url.pathname === "/join") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /join", { status: 405 });
      }
      const state = await this.loadState();
      if (!state) {
        return new Response("Tafel niet gevonden", { status: 404 });
      }
      if (state.lifecycle?.managedByTournament) {
        const body = (await request.json().catch(() => ({}))) as {
          seat?: Role;
          name?: string;
          tournamentId?: string;
          participantToken?: string;
        };
        const participantToken =
          request.headers.get("X-Participant-Token")?.trim() ||
          url.searchParams.get("participantToken")?.trim() ||
          url.searchParams.get("token")?.trim() ||
          (typeof body.participantToken === "string" ? body.participantToken.trim() : "") ||
          "";
        if (!participantToken) {
          const requestedSeat =
            typeof body.seat === "string" ? body.seat.trim().toLowerCase() : "";
          if (requestedSeat === "spec") {
            const tdAuth = await this.verifyTournamentTdToken(state, request);
            if (tdAuth.ok) {
              if (!state.tokens.spec) {
                state.tokens.spec = `tok_spec_${crypto.randomUUID().replace(/-/g, "")}`;
                await this.saveState(state);
              }
              const info = serializeTableInfo(state);
              return Response.json({
                ok: true,
                tableId: state.tableId,
                role: "spec",
                seat: "spec",
                token: state.tokens.spec,
                title: state.title,
                isOpen: Boolean(state.isOpen),
                boardNo: state.boardNo,
                seats: info.seats,
              });
            }
          }
          return Response.json(
            {
              ok: false,
              error: "MISSING_PARTICIPANT_TOKEN",
              hasHeader: request.headers.has("X-Participant-Token"),
            },
            { status: 403 }
          );
        }

        const bodyTournamentId =
          typeof body.tournamentId === "string" ? body.tournamentId.trim() : "";
        if (state.tournamentId && bodyTournamentId && state.tournamentId !== bodyTournamentId) {
          return Response.json(
            {
              ok: false,
              error: "TOURNAMENT_ID_MISMATCH",
              tableTournamentId: state.tournamentId,
              bodyTournamentId,
            },
            { status: 403 }
          );
        }

        const tournamentId = state.tournamentId || bodyTournamentId;
        if (!tournamentId) {
          return Response.json(
            { ok: false, error: "MISSING_TOURNAMENT_ID" },
            { status: 403 }
          );
        }

        const tStub = this.env.TOURNAMENT_DO.get(
          this.env.TOURNAMENT_DO.idFromName(tournamentId)
        );
        const seatRes = await tStub
          .fetch(
            new Request(
              `https://internal/player-seat?token=${encodeURIComponent(participantToken)}`,
              { method: "GET" }
            )
          )
          .catch(() => null);
        if (!seatRes) {
          return Response.json(
            { ok: false, error: "TOURNAMENT_UNAVAILABLE" },
            { status: 503 }
          );
        }
        if (!seatRes.ok) {
          const seatErr = (await seatRes.json().catch(() => null)) as {
            error?: string;
          } | null;
          if (seatRes.status === 404 && seatErr?.error === "TOURNAMENT_NOT_FOUND") {
            return Response.json(
              {
                ok: false,
                error: "TOURNAMENT_NOT_FOUND",
                tournamentId,
              },
              { status: 404 }
            );
          }
          if (seatRes.status === 401 || seatRes.status === 404) {
            return Response.json(
              {
                ok: false,
                error: "INVALID_PARTICIPANT_TOKEN",
                tournamentId,
                reason: seatErr?.error ?? null,
              },
              { status: 401 }
            );
          }
          return Response.json(
            {
              ok: false,
              error: "TOURNAMENT_JOIN_DENIED",
              tournamentId,
              reason: seatErr?.error ?? null,
            },
            { status: 403 }
          );
        }

        const seatData = (await seatRes.json().catch(() => null)) as {
          ok?: boolean;
          pairId?: string;
          player1Name?: string;
          player2Name?: string;
          round?: number;
          tableId?: string | null;
          direction?: "NS" | "EW" | null;
          isBye?: boolean;
        } | null;

        const expectedTableId = seatData?.tableId ?? null;
        const tableMatches =
          Boolean(expectedTableId) &&
          (expectedTableId === state.tableId ||
            state.tableId === `${tournamentId}-${expectedTableId}` ||
            state.tableId === `${tournamentId}_${expectedTableId}`);
        const roundMatches =
          typeof state.round !== "number" ||
          (typeof seatData?.round === "number" && seatData.round === state.round);

        if (
          !seatData?.ok ||
          !seatData.direction ||
          seatData.isBye ||
          !tableMatches ||
          !roundMatches
        ) {
          return Response.json(
            {
              ok: false,
              error: "NOT_ASSIGNED_TO_TABLE",
              tableId: state.tableId,
              expectedTableId,
              round: state.round ?? null,
              expectedRound: seatData?.round ?? null,
            },
            { status: 403 }
          );
        }

        const allowedSeats: Seat[] =
          seatData.direction === "NS" ? ["N", "Z"] : ["O", "W"];

        const normalizedSeat =
          typeof body.seat === "string" ? body.seat.trim().toUpperCase() : "";

        const participantTokenHash = participantToken
          ? await sha256Hex(participantToken)
          : "";
        const normalizePlayerName = (value?: string): string =>
          (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
        const normalizedRequestName = normalizePlayerName(body.name);
        const allowedSeatNames = new Set(
          [seatData.player1Name, seatData.player2Name]
            .map((n) => normalizePlayerName(n))
            .filter(Boolean)
        );
        const isAvailable = (s: Seat): boolean => {
          const info = state.seats[s];
          return !info?.name || Boolean(info?.isRobot);
        };
        const canRejoinSeat = (s: Seat): boolean => {
          const info = state.seats[s];
          if (!info?.name || info.isRobot) return false;
          // 1. Sterkste match: opgeslagen participantToken-hash komt overeen met X-Participant-Token
          if (info.participantTokenHash && participantTokenHash) {
            if (timingSafeEqualHex(participantTokenHash, info.participantTokenHash)) {
              return true;
            }
          }
          // 2. Zelfde pairId (reeds geverifieerd via TOURNAMENT_DO)
          if (seatData.pairId && info.pairId) {
            return info.pairId === seatData.pairId;
          }
          // 3. Fallback voor toernooitafels zonder opgeslagen pairId/token:
          //    exacte match van genormaliseerde naam met de toernooi-indeling (seating)
          if (
            allowedSeats.includes(s) &&
            normalizedRequestName &&
            (allowedSeatNames.has(normalizedRequestName) ||
              normalizePlayerName(info.name) === normalizedRequestName)
          ) {
            return true;
          }
          // Stoel zonder opgeslagen pairId (bijv. vooraf ingevuld bij /init of vóór deze update):
          // TOURNAMENT_DO heeft al geverifieerd dat dit token het enige spelende paar voor allowedSeats is.
          return allowedSeats.includes(s);
        };

        let chosenSeat: Seat | undefined;
        let isRejoin = false;
        if (normalizedSeat) {
          if (!SEATS.includes(normalizedSeat as Seat)) {
            return Response.json({ ok: false, error: "INVALID_SEAT" }, { status: 400 });
          }
          const candidateSeat = normalizedSeat as Seat;
          if (!allowedSeats.includes(candidateSeat)) {
            return Response.json(
              { ok: false, error: "SEAT_NOT_ALLOWED_FOR_PAIR" },
              { status: 403 }
            );
          }
          if (!isAvailable(candidateSeat)) {
            if (!canRejoinSeat(candidateSeat)) {
              return new Response("Stoel is al bezet", { status: 409 });
            }
            isRejoin = true;
          }
          chosenSeat = candidateSeat;
        } else {
          chosenSeat =
            allowedSeats.find((s) => !state.seats[s]?.name && !state.seats[s]?.isRobot) ??
            allowedSeats.find((s) => Boolean(state.seats[s]?.isRobot)) ??
            allowedSeats.find((s) => canRejoinSeat(s));
          if (chosenSeat && !isAvailable(chosenSeat)) {
            isRejoin = true;
          }
        }
        if (!chosenSeat) {
          return new Response("Tafel is vol", { status: 409 });
        }

        if (!state.tournamentId) {
          state.tournamentId = tournamentId;
        }
        if (!state.lifecycle?.managedByTournament) {
          state.lifecycle = {
            ...(state.lifecycle ?? {
              state: "active",
              lastActivityAt: Date.now(),
            }),
            managedByTournament: true,
          };
        }

        const wasRobot = Boolean(state.seats[chosenSeat]?.isRobot);
        const existingName = state.seats[chosenSeat]?.name;
        const fallbackName =
          chosenSeat === allowedSeats[0]
            ? seatData.player1Name
            : seatData.player2Name || seatData.player1Name;
        const cleanName =
          body.name?.trim() ||
          (isRejoin ? existingName : undefined) ||
          fallbackName ||
          `Speler ${chosenSeat}`;
        state.seats[chosenSeat] = {
          name: cleanName,
          isRobot: false,
          ...(seatData.pairId ? { pairId: seatData.pairId } : {}),
          ...(participantTokenHash ? { participantTokenHash } : {}),
        };

        let executorsChanged = false;
        if (wasRobot) {
          executorsChanged = this.rebalanceRobotExecutors(state);
          this.appendAndBroadcastEvent(state, "seat_changed", {
            seat: chosenSeat,
            connected: false,
            name: cleanName,
            isRobot: false,
          });
        }
        await this.saveState(state);
        if (executorsChanged) {
          this.broadcastSnapshots(state);
        }
        const token = state.tokens[chosenSeat];
        const info = serializeTableInfo(state);
        return Response.json({
          ok: true,
          tableId: state.tableId,
          seat: chosenSeat,
          token,
          title: state.title,
          isOpen: Boolean(state.isOpen),
          boardNo: state.boardNo,
          seats: info.seats,
          ...(isRejoin ? { rejoined: true } : {}),
        });
      }
      const body = (await request.json().catch(() => ({}))) as {
        seat?: Role;
        name?: string;
        tournamentId?: string;
        participantToken?: string;
      };
      const normalizedSeat = typeof body.seat === "string" ? body.seat.trim() : "";
      if (normalizedSeat.toLowerCase() === "spec") {
        const info = serializeTableInfo(state);
        return Response.json({
          ok: true,
          tableId: state.tableId,
          seat: "spec",
          token: state.tokens.spec,
          title: state.title,
          isOpen: Boolean(state.isOpen),
          boardNo: state.boardNo,
          seats: info.seats,
        });
      }
      const participantToken =
        request.headers.get("X-Participant-Token")?.trim() ||
        url.searchParams.get("participantToken")?.trim() ||
        url.searchParams.get("token")?.trim() ||
        (typeof body.participantToken === "string" ? body.participantToken.trim() : "") ||
        "";
      const participantTokenHash = participantToken.startsWith("ptk_")
        ? await sha256Hex(participantToken)
        : "";
      const bodyTournamentId =
        typeof body.tournamentId === "string" ? body.tournamentId.trim() : "";
      const normalizePlayerName = (value?: string): string =>
        (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      const normalizedRequestName = normalizePlayerName(body.name);

      const isAvailable = (s: Seat): boolean => {
        const info = state.seats[s];
        return !info?.name || Boolean(info?.isRobot);
      };
      const canRejoinSeat = (s: Seat): boolean => {
        const info = state.seats[s];
        if (!info?.name || info.isRobot) return false;
        // 1. Sterkste match: opgeslagen participantToken-hash komt overeen met X-Participant-Token
        if (info.participantTokenHash && participantTokenHash) {
          return timingSafeEqualHex(participantTokenHash, info.participantTokenHash);
        }
        // Als er een ander ptk_-token op de stoel is opgeslagen, laat niet zomaar op naam overnemen
        if (info.participantTokenHash && participantTokenHash === "") {
          return false;
        }
        // 2. Fallback voor toernooitafels: tournamentId klopt en genormaliseerde naam komt exact overeen
        if (
          bodyTournamentId &&
          state.tournamentId &&
          bodyTournamentId === state.tournamentId &&
          normalizedRequestName &&
          normalizePlayerName(info.name) === normalizedRequestName
        ) {
          return true;
        }
        return false;
      };
      let chosenSeat: Seat | undefined;
      let isRejoin = false;
      if (normalizedSeat) {
        const candidateSeat = normalizedSeat.toUpperCase() as Seat;
        if (!SEATS.includes(candidateSeat)) {
          return Response.json({ ok: false, error: "INVALID_SEAT" }, { status: 400 });
        }
        if (!isAvailable(candidateSeat)) {
          if (!canRejoinSeat(candidateSeat)) {
            return new Response("Stoel is al bezet", { status: 409 });
          }
          isRejoin = true;
        }
        chosenSeat = candidateSeat;
      } else {
        chosenSeat =
          SEATS.find((s) => !state.seats[s]?.name && !state.seats[s]?.isRobot) ??
          SEATS.find((s) => Boolean(state.seats[s]?.isRobot)) ??
          SEATS.find((s) => canRejoinSeat(s));
        if (chosenSeat && !isAvailable(chosenSeat)) {
          isRejoin = true;
        }
      }
      if (!chosenSeat) {
        return new Response("Tafel is vol", { status: 409 });
      }
      const wasRobot = Boolean(state.seats[chosenSeat]?.isRobot);
      const existingSeat = state.seats[chosenSeat];
      const cleanName =
        body.name?.trim() ||
        (isRejoin ? existingSeat?.name : undefined) ||
        `Speler ${chosenSeat}`;
      const nextTokenHash = participantTokenHash || existingSeat?.participantTokenHash;
      state.seats[chosenSeat] = {
        name: cleanName,
        isRobot: false,
        ...(existingSeat?.pairId ? { pairId: existingSeat.pairId } : {}),
        ...(isRejoin && nextTokenHash ? { participantTokenHash: nextTokenHash } : {}),
        ...(!isRejoin && participantTokenHash ? { participantTokenHash } : {}),
      };
      let executorsChanged = false;
      if (wasRobot) {
        executorsChanged = this.rebalanceRobotExecutors(state);
        this.appendAndBroadcastEvent(state, "seat_changed", {
          seat: chosenSeat,
          connected: false,
          name: cleanName,
          isRobot: false,
        });
      }
      await this.saveState(state);
      if (executorsChanged) {
        this.broadcastSnapshots(state);
      }
      const token = state.tokens[chosenSeat];
      const info = serializeTableInfo(state);
      return Response.json({
        ok: true,
        tableId: state.tableId,
        seat: chosenSeat,
        token,
        title: state.title,
        isOpen: Boolean(state.isOpen),
        boardNo: state.boardNo,
        seats: info.seats,
        ...(isRejoin ? { rejoined: true } : {}),
      });
    }

    if (url.pathname === "/ws") {
      const origin = request.headers.get("Origin");
      if (!isOriginAllowed(origin)) {
        return new Response("Origin niet toegestaan", { status: 403 });
      }
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Verwacht een WebSocket-upgrade", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.serializeAttachment({ role: null } satisfies SocketAttachment);
      this.ctx.acceptWebSocket(server);
      const state = await this.loadState();
      await this.touchActivity(state);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Niet gevonden", { status: 404 });
  }

  private resolveRoleFromToken(state: TableState, token: string | undefined): Role | null {
    if (!token) return null;
    for (const role of ["N", "O", "Z", "W", "spec"] as const) {
      if (state.tokens[role] && timingSafeEqual(state.tokens[role], token)) return role;
    }
    return null;
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(ws, {
        v: 1,
        seq: 0,
        type: "error",
        code: "BAD_JSON",
        message: "Ongeldig JSON-bericht",
      });
      return;
    }

    const state = await this.loadState();
    const att = (ws.deserializeAttachment() as SocketAttachment | null) ?? { role: null };

    if (msg.type === "claim") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId)) {
        return;
      }
      const acting = this.resolveActingSeat(state, att, msg.actingSeat);
      if (!acting.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: acting.code,
          message: acting.message,
          reqId: msg.reqId,
        });
        return;
      }
      if (state.paused || state.phase === "PAUSED") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "WRONG_PHASE",
          message: state.pausedReason ?? "De tafel is gepauzeerd",
          reqId: msg.reqId,
        });
        return;
      }
      if (state.phase !== "OPENING_LEAD" && state.phase !== "PLAYING") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "WRONG_PHASE",
          message: "Claimen is alleen toegestaan tijdens het spelen",
          reqId: msg.reqId,
        });
        return;
      }
      const explanation = (msg.explanation ?? "").trim();
      if (!explanation) {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "BAD_JSON", message: "Uitleg bij claim is verplicht", reqId: msg.reqId });
        return;
      }
      const tricks = Math.max(0, Math.min(13, Math.floor(Number(msg.tricks))));
      if (!Number.isFinite(tricks)) {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "BAD_JSON", message: "Ongeldig aantal slagen bij claim", reqId: msg.reqId });
        return;
      }
      state.pendingClaim = {
        by: acting.seat,
        tricks,
        explanation,
        approvals: {},
      };
      this.autoApproveRobotClaimOpponents(state);
      this.appendAndBroadcastEvent(state, "claim_proposed", {
        by: acting.seat,
        tricks,
        explanation,
      });
      const resolved = await this.resolvePendingClaimIfReady(state);
      await this.saveState(state);
      if (resolved) {
        this.broadcastSnapshots(state);
      }
      return;
    }

    if (msg.type === "claim_response") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId)) {
        return;
      }
      const acting = this.resolveActingSeat(state, att, msg.actingSeat);
      if (!acting.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: acting.code,
          message: acting.message,
          reqId: msg.reqId,
        });
        return;
      }
      if (state.paused || state.phase === "PAUSED") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "WRONG_PHASE",
          message: state.pausedReason ?? "De tafel is gepauzeerd",
          reqId: msg.reqId,
        });
        return;
      }
      if (!state.pendingClaim) return;
      const claimerIsNS = state.pendingClaim.by === "N" || state.pendingClaim.by === "Z";
      const responderIsNS = acting.seat === "N" || acting.seat === "Z";
      if (claimerIsNS === responderIsNS) return;
      state.pendingClaim.approvals[acting.seat] = Boolean(msg.accept);
      this.appendAndBroadcastEvent(state, "claim_response", {
        seat: acting.seat,
        accept: Boolean(msg.accept),
      });
      const resolved = await this.resolvePendingClaimIfReady(state);
      await this.saveState(state);
      if (resolved) {
        this.broadcastSnapshots(state);
      }
      return;
    }

    if (msg.type === "ping") {
      this.send(ws, { v: 1, seq: state.seq, type: "pong", reqId: msg.reqId });
      return;
    }

    if (msg.type === "hello") {
      const roleFromToken = this.resolveRoleFromToken(state, msg.token);
      if (!roleFromToken) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "INVALID_TOKEN",
          message: "Ongeldig of ontbrekend stoeltoken",
          reqId: msg.reqId,
        });
        ws.close(4008, "INVALID_TOKEN");
        return;
      }

      let resolvedName = "Toeschouwer";
      if (roleFromToken !== "spec") {
        for (const other of this.ctx.getWebSockets()) {
          if (other === ws) continue;
          const otherAtt = other.deserializeAttachment() as SocketAttachment | null;
          if (otherAtt?.role === roleFromToken) other.close(CLOSE_CODES.REPLACED, "REPLACED");
        }
        resolvedName = resolveSeatName(state, roleFromToken, msg.clientName, att.name);
        state.seats[roleFromToken] = {
          name: resolvedName,
          isRobot: false,
        };
      } else {
        resolvedName =
          normalizeNonPlaceholderName(msg.clientName) ??
          normalizeNonPlaceholderName(att.name) ??
          "Toeschouwer";
      }

      const nextAtt: SocketAttachment = {
        role: roleFromToken,
        name: resolvedName,
      };
      ws.serializeAttachment(nextAtt);

      let executorsChanged = false;
      if (roleFromToken !== "spec") {
        executorsChanged = this.rebalanceRobotExecutors(state);
        this.appendAndBroadcastEvent(state, "seat_changed", {
          seat: roleFromToken,
          connected: true,
          name: resolvedName,
        });
      }
      await this.touchActivity(state);
      await this.saveState(state);

      this.send(ws, {
        v: 1,
        seq: state.seq,
        type: "welcome",
        tableId: state.tableId,
        role: nextAtt.role,
        phase: state.phase,
        seats: this.getSeatInfo(state),
      });

      const earliest = state.events[0]?.seq ?? 1;
      const canReplay =
        typeof msg.lastSeq === "number" &&
        msg.lastSeq >= 0 &&
        msg.lastSeq < state.seq &&
        msg.lastSeq >= earliest - 1;

      if (canReplay) {
        const missed = state.events.filter((e) => e.seq > msg.lastSeq!);
        for (const ev of missed) {
          this.send(ws, {
            v: 1,
            seq: ev.seq,
            type: "event",
            eventType: ev.eventType,
            payload: sanitizeEventPayload(ev.eventType, ev.payload),
          });
        }
      }
      this.sendSnapshot(ws, state, nextAtt.role);
      if (executorsChanged) {
        this.broadcastSnapshots(state, ws);
      }
      return;
    }

    if (msg.type === "seat_claim") {
      if (!att.role || att.role === "spec" || att.role !== msg.seat) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "FORBIDDEN",
          message: "Stoelwissel niet toegestaan met huidig token",
          reqId: msg.reqId,
        });
        return;
      }

      for (const other of this.ctx.getWebSockets()) {
        if (other === ws) continue;
        const otherAtt = other.deserializeAttachment() as SocketAttachment | null;
        if (otherAtt?.role === msg.seat) other.close(CLOSE_CODES.REPLACED, "REPLACED");
      }
      const resolvedName = resolveSeatName(state, msg.seat, undefined, att.name);
      state.seats[msg.seat] = { name: resolvedName, isRobot: false };
      const nextAtt: SocketAttachment = { role: att.role, name: resolvedName };
      ws.serializeAttachment(nextAtt);
      const executorsChanged = this.rebalanceRobotExecutors(state);
      this.appendAndBroadcastEvent(state, "seat_changed", {
        seat: msg.seat,
        connected: true,
        name: resolvedName,
      });
      await this.touchActivity(state);
      await this.saveState(state);
      this.sendSnapshot(ws, state, nextAtt.role);
      if (executorsChanged) {
        this.broadcastSnapshots(state, ws);
      }
      return;
    }

    if (msg.type === "start_mock_board" || msg.type === "start_board") {
      if (!att.role || att.role === "spec") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "FORBIDDEN",
          message: "Alleen spelers aan een stoel kunnen een bord starten",
          reqId: msg.reqId,
        });
        return;
      }

      if (state.paused || state.phase === "PAUSED") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "WRONG_PHASE",
          message: state.pausedReason ?? "De tafel is gepauzeerd",
          reqId: msg.reqId,
        });
        return;
      }

      const prevTurn = state.turn;
      const hasPresetTournamentBoard =
        Boolean(state.lifecycle?.managedByTournament) &&
        state.boardNo > 0 &&
        SEATS.every((seat) => Array.isArray(state.hands[seat]) && state.hands[seat].length > 0);
      // Voorkom doorschieten naar bord 2/3/4 als er al een bord loopt
      if (state.phase === "BIDDING" || state.phase === "PLAYING") {
        this.sendSnapshot(ws, state, att.role);
        return;
      }

      const isInitialWaitingBoard =
        state.phase === "WAITING_FOR_PLAYERS" && state.boardNo <= 1;

      if (!hasPresetTournamentBoard) {
        const pbnDeck = !state.lifecycle?.managedByTournament ? await this.loadPbnDeck() : null;
        if (pbnDeck && pbnDeck.boards.length > 0) {
          let targetIndex: number;
          if (typeof msg.boardIndex === "number" && Number.isInteger(msg.boardIndex)) {
            if (msg.boardIndex < 0 || msg.boardIndex >= pbnDeck.boards.length) {
              this.send(ws, {
                v: 1,
                seq: state.seq,
                type: "error",
                code: "WRONG_PHASE",
                message: `Ongeldige boardIndex: ${msg.boardIndex}`,
                reqId: msg.reqId,
              });
              return;
            }
            targetIndex = msg.boardIndex;
          } else if (typeof msg.boardNo === "number" && Number.isInteger(msg.boardNo)) {
            const foundIdx = pbnDeck.boards.findIndex((b) => b.boardNo === msg.boardNo);
            if (foundIdx === -1) {
              this.send(ws, {
                v: 1,
                seq: state.seq,
                type: "error",
                code: "WRONG_PHASE",
                message: `Bordnummer ${msg.boardNo} niet gevonden in PBN-reeks`,
                reqId: msg.reqId,
              });
              return;
            }
            targetIndex = foundIdx;
          } else if (!pbnDeck.startedFromDeck) {
            targetIndex = 0;
          } else {
            targetIndex = (pbnDeck.currentBoardIndex + 1) % pbnDeck.boards.length;
          }

          const pbnBoard = pbnDeck.boards[targetIndex];
          pbnDeck.currentBoardIndex = targetIndex;
          pbnDeck.startedFromDeck = true;
          await this.savePbnDeck(pbnDeck);
          state.pbnMeta = sanitizePbnMeta(buildPbnMeta(pbnDeck));

          state.boardNo = pbnBoard.boardNo;
          state.dealer = pbnBoard.dealer;
          state.vulnerable = pbnBoard.vulnerable;
          const pbnBoardResult = buildPbnBoardResult(pbnBoard);
          if (pbnBoardResult) {
            state.pbnBoardResult = pbnBoardResult;
          } else {
            delete state.pbnBoardResult;
          }
          state.hands = {
            N: [...pbnBoard.hands.N],
            O: [...pbnBoard.hands.O],
            Z: [...pbnBoard.hands.Z],
            W: [...pbnBoard.hands.W],
          };
        } else {
          if (isInitialWaitingBoard) {
            state.boardNo = 1;
          } else {
            state.boardNo += 1;
          }
          state.dealer = dealerForBoard(state.boardNo);
          state.vulnerable = undefined;
          delete state.pbnBoardResult;
          const { hands } = dealHandsWithAudit();
          state.hands = hands;
        }
      }
      state.phase = "BIDDING";
      state.declarer = null;
      state.dummySeat = null;
      state.dummyRevealed = false;
      state.turn = state.dealer;
      state.contract = null;
      state.auction = [];
      state.trick = [];
      state.tricksWon = { NS: 0, EW: 0 };
      state.completedTricks = [];
      state.recentReqIds = [];
      this.rebalanceRobotExecutors(state);
      this.syncTurnTimer(state, prevTurn);

      this.appendAndBroadcastEvent(state, "board_started", {
        boardNo: state.boardNo,
        dealer: state.dealer,
      });
      await this.touchActivity(state);
      await this.saveState(state);
      this.broadcastSnapshots(state);
      return;
    }

    if (msg.type === "bid") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId, "bid")) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "DUPLICATE_REQUEST",
          message: `Dubbel verzoek genegeerd (reqId: ${msg.reqId})`,
          reqId: msg.reqId,
        });
        return;
      }
      const acting = this.resolveActingSeat(state, att, msg.actingSeat);
      if (!acting.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: acting.code,
          message: acting.message,
          reqId: msg.reqId,
        });
        return;
      }
      if (!att.role || att.role === "spec") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "FORBIDDEN",
          message: "Alleen spelers aan een stoel mogen bieden",
          reqId: msg.reqId,
        });
        return;
      }

      if (state.paused || state.phase === "PAUSED") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "WRONG_PHASE",
          message: state.pausedReason ?? "De tafel is gepauzeerd",
          reqId: msg.reqId,
        });
        return;
      }

      const prevTurn = state.turn;
      const alertFlag = msg.alert === true;
      const alertText = sanitizeAlertText(alertFlag, msg.alertText);
      const result = applyBid(state, acting.seat, msg.call, alertFlag, alertText);
      if (!result.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: result.code,
          message: result.message,
          reqId: msg.reqId,
        });
        return;
      }

      this.applyEngineUpdate(state, result.state);
      this.syncTurnTimer(state, prevTurn);
      for (const ev of result.events) {
        const eventType = ev.eventType as StoredEvent["eventType"];
        let payload = ev.payload;
        if (eventType === "board_finished") {
          const vulnerable = state.vulnerable ?? vulnerabilityForBoard(state.boardNo);
          const pbnBoardResult = !state.lifecycle?.managedByTournament
            ? sanitizePbnBoardResult(state.pbnBoardResult, state.phase, state.boardNo)
            : undefined;
          if (pbnBoardResult !== undefined) {
            payload = { ...payload, pbnBoardResult };
          }
          this.recordCompletedBoard(state, {
            boardNo: state.boardNo,
            dealer: state.dealer,
            vulnerable,
            contract: null,
            declarer: null,
            tricksWon: { ...state.tricksWon },
            result: "Rondpas",
            nsScore: 0,
            ...(pbnBoardResult !== undefined ? { pbnBoardResult } : {}),
          });
        }
        this.appendAndBroadcastEvent(state, eventType, payload);
      }
      if (state.phase === "BOARD_FINISHED") {
        this.broadcastSnapshots(state);
      }
      if (alertFlag && alertText) {
        const bidderSeat = acting.seat;
        const bidIndex = state.auction.length - 1;
        const canonicalCall = state.auction[bidIndex]?.call ?? msg.call;
        for (const client of this.ctx.getWebSockets()) {
          const cAtt = client.deserializeAttachment() as SocketAttachment | null;
          const r = cAtt?.role ?? null;
          if (isSeat(r) && canViewBidAlert(r, bidderSeat)) {
            this.send(client, {
              v: 1,
              seq: state.seq,
              type: "event",
              eventType: "bid_made",
              payload: { seat: bidderSeat, call: canonicalCall, alert: true, alertText, bidIndex },
            });
          }
        }
      }
      await this.touchActivity(state);
      await this.saveState(state);
      return;
    }

    if (msg.type === "request_explanation") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId)) {
        return;
      }
      const acting = this.resolveActingSeat(state, att, msg.actingSeat);
      if (!acting.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: acting.code,
          message: acting.message,
          reqId: msg.reqId,
        });
        return;
      }
      const bidIndex = msg.bidIndex;
      if (
        typeof bidIndex !== "number" ||
        !Number.isInteger(bidIndex) ||
        bidIndex < 0 ||
        bidIndex >= state.auction.length
      ) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "BAD_JSON",
          message: "Ongeldige bidIndex",
          reqId: msg.reqId,
        });
        return;
      }
      const entry = state.auction[bidIndex];
      if (sideOf(acting.seat) === sideOf(entry.seat)) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "FORBIDDEN",
          message: "Alleen tegenstanders mogen uitleg vragen over dit bod",
          reqId: msg.reqId,
        });
        return;
      }
      const question = sanitizeExplanationText(msg.question);
      this.appendAndBroadcastEvent(state, "explanation_requested", {
        bidIndex,
        bidSeat: entry.seat,
        requestedBy: acting.seat,
        ...(question ? { question } : {}),
      });
      await this.touchActivity(state);
      await this.saveState(state);
      return;
    }

    if (msg.type === "explain_bid") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId)) {
        return;
      }
      const acting = this.resolveActingSeat(state, att, msg.actingSeat);
      if (!acting.ok) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: acting.code,
          message: acting.message,
          reqId: msg.reqId,
        });
        return;
      }
      const bidIndex = msg.bidIndex;
      if (
        typeof bidIndex !== "number" ||
        !Number.isInteger(bidIndex) ||
        bidIndex < 0 ||
        bidIndex >= state.auction.length
      ) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "BAD_JSON",
          message: "Ongeldige bidIndex",
          reqId: msg.reqId,
        });
        return;
      }
      const entry = state.auction[bidIndex];
      if (sideOf(acting.seat) !== sideOf(entry.seat)) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "FORBIDDEN",
          message: "Alleen bieder of partner mag dit bod uitleggen",
          reqId: msg.reqId,
        });
        return;
      }
      const explanation = sanitizeExplanationText(msg.explanation);
      if (!explanation) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "BAD_JSON",
          message: "Uitleg bij bod is verplicht",
          reqId: msg.reqId,
        });
        return;
      }
      entry.explanation = explanation;
      this.appendAndBroadcastEvent(state, "bid_explanation", {
        bidIndex,
        bidSeat: entry.seat,
        by: acting.seat,
      });
      for (const client of this.ctx.getWebSockets()) {
        const cAtt = client.deserializeAttachment() as SocketAttachment | null;
        const r = cAtt?.role ?? null;
        if (isSeat(r) && canViewBidAlert(r, entry.seat)) {
          this.send(client, {
            v: 1,
            seq: state.seq,
            type: "event",
            eventType: "bid_explanation",
            payload: { bidIndex, bidSeat: entry.seat, by: acting.seat, explanation },
          });
        }
      }
      await this.touchActivity(state);
      await this.saveState(state);
      return;
    }

    if (msg.type === "play") {
      try {
        if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId, "play")) {
          this.send(ws, {
            v: 1,
            seq: state.seq,
            type: "error",
            code: "DUPLICATE_REQUEST",
            message: `Dubbel verzoek genegeerd (reqId: ${msg.reqId})`,
            reqId: msg.reqId,
          });
          return;
        }
        const acting = this.resolveActingSeat(state, att, msg.actingSeat, { forPlay: true });
        if (!acting.ok) {
          this.send(ws, {
            v: 1,
            seq: state.seq,
            type: "error",
            code: acting.code,
            message: acting.message,
            reqId: msg.reqId,
          });
          return;
        }
        if (!this.canActForTurn(att.role, state, msg.actingSeat)) {
          this.send(ws, {
            v: 1,
            seq: state.seq,
            type: "error",
            code:
              state.phase !== "OPENING_LEAD" && state.phase !== "PLAYING"
                ? "WRONG_PHASE"
                : "NOT_YOUR_TURN",
            message: `Niet aan de beurt (${state.turn})`,
            reqId: msg.reqId,
          });
          return;
        }

        if (state.paused || state.phase === "PAUSED") {
          this.send(ws, {
            v: 1,
            seq: state.seq,
            type: "error",
            code: "WRONG_PHASE",
            message: state.pausedReason ?? "De tafel is gepauzeerd",
            reqId: msg.reqId,
          });
          return;
        }

        const prevPhase = state.phase;
        const prevTurn = state.turn;
        const prevTrick = [...state.trick];
        const result = applyPlay(state, msg.card);
        if (!result.ok) {
          this.send(ws, {
            v: 1,
            seq: state.seq,
            type: "error",
            code: result.code,
            message: result.message,
            reqId: msg.reqId,
          });
          return;
        }

        if (prevTrick.length === 3 && result.state.trick.length === 0 && prevTurn) {
          const trickWonEv = result.events.find((e) => e.eventType === "trick_won");
          const winner = trickWonEv?.payload?.winner;
          if (isSeat(winner)) {
            state.completedTricks = [
              ...(state.completedTricks ?? []),
              {
                cards: [...prevTrick, { seat: prevTurn, card: msg.card }],
                winner,
              },
            ];
          }
        }

        this.applyEngineUpdate(state, result.state);
        this.syncTurnTimer(state, prevTurn);
        for (const ev of result.events) {
          const eventType = ev.eventType as StoredEvent["eventType"];
          const payload =
            eventType === "card_played"
              ? { ...ev.payload, nextTurn: state.turn, phase: state.phase }
              : ev.payload;
          this.appendAndBroadcastEvent(state, eventType, payload);
        }
        const executorsChanged =
          prevPhase === "OPENING_LEAD" && state.phase === "PLAYING"
            ? this.rebalanceRobotExecutors(state)
            : false;
        if (state.phase === "BOARD_FINISHED") {
          await this.finalizeBoard(state, "tricks");
          this.broadcastSnapshots(state);
        } else if (executorsChanged) {
          this.broadcastSnapshots(state);
        }
        await this.touchActivity(state);
        await this.saveState(state);
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Onverwachte fout bij spelen van kaart";
        console.error("[table][play] exception:", err);
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "INTERNAL_ERROR",
          message,
          reqId: msg.reqId,
        });
        return;
      }
    }

    if (msg.type === "chat_message") {
      if (this.checkAndRecordReqId(state, att.role ?? "spec", msg.reqId)) {
        return;
      }
      if (state.lifecycle?.managedByTournament && state.activeTdCall?.status !== "ACTIVE") {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "CHAT_DISABLED",
          message: "Chat is alleen beschikbaar tijdens een actieve TD-oproep",
          reqId: msg.reqId,
        });
        return;
      }
      if (att.role === "spec" || !isSeat(att.role)) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "SPECTATOR_CANNOT_CHAT",
          message: "Toeschouwers mogen geen chatberichten versturen",
          reqId: msg.reqId,
        });
        return;
      }
      const text = sanitizeChatText(msg.text);
      if (!text) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "EMPTY_CHAT_MESSAGE",
          message: "Chatbericht mag niet leeg zijn",
          reqId: msg.reqId,
        });
        return;
      }
      const seat = att.role;
      const now = Date.now();
      const prevTs = this.lastChatAtBySeat.get(seat) ?? 0;
      if (now - prevTs < CHAT_RATE_LIMIT_MS) {
        this.send(ws, {
          v: 1,
          seq: state.seq,
          type: "error",
          code: "RATE_LIMITED",
          message: "Wacht even voordat je opnieuw een chatbericht stuurt",
          reqId: msg.reqId,
        });
        return;
      }
      this.lastChatAtBySeat.set(seat, now);

      const chatEntry: ChatMessage = {
        id: crypto.randomUUID(),
        seat,
        name: resolveSeatName(state, seat, undefined, att.name),
        text,
        ts: now,
      };
      state.chat = [...(state.chat ?? []), chatEntry].slice(-MAX_CHAT_MESSAGES);
      this.appendAndBroadcastEvent(state, "chat_message", {
        id: chatEntry.id,
        seat: chatEntry.seat,
        name: chatEntry.name,
        text: chatEntry.text,
        ts: chatEntry.ts,
      });
      await this.touchActivity(state);
      await this.saveState(state);
      return;
    }

    const rawMsg = msg as { type?: string; reqId?: string };
    this.send(ws, {
      v: 1,
      seq: state.seq,
      type: "error",
      code: "UNKNOWN_TYPE",
      message: `Onbekend bericht: ${rawMsg.type ?? "onbekend"}`,
      reqId: rawMsg.reqId,
    });
  }

  private async handleSocketDisconnect(ws: WebSocket) {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    const state = await this.loadState();
    let executorsChanged = false;

    if (att?.role && att.role !== "spec") {
      const stillConnected = this.getConnectedSeats(ws).has(att.role);
      if (!stillConnected) {
        const seatName = resolveSeatName(state, att.role, undefined, att.name);
        executorsChanged = this.rebalanceRobotExecutors(state, att.role, ws);
        this.appendAndBroadcastEvent(
          state,
          "seat_changed",
          { seat: att.role, connected: false, name: seatName },
          ws
        );
      }
    }

    await this.saveState(state);
    if (executorsChanged) {
      this.broadcastSnapshots(state, ws);
    }
    await this.scheduleNextAlarm(state);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      // socket was mogelijk al gesloten
    }
    await this.handleSocketDisconnect(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown) {
    try {
      ws.close(1011, "WS_ERROR");
    } catch {
      // socket was mogelijk al gesloten
    }
    await this.handleSocketDisconnect(ws);
  }
}

async function upsertRegistry(
  env: Env,
  adminKey: string | undefined,
  payload: {
    tournamentId: string;
    title?: string;
    status?: "draft" | "active" | "paused" | "finished";
    currentRound?: number;
    totalRounds?: number;
    ownerTdId?: string;
  }
): Promise<void> {
  const stub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (adminKey) headers["X-Admin-Key"] = adminKey;
  await stub
    .fetch(
      new Request("https://internal/upsert", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      })
    )
    .catch(() => {
      // registry-update mag hoofdactie niet blokkeren
    });
}

async function resolveAuth(
  request: Request,
  env: Env
): Promise<
  | { role: "superadmin" }
  | { role: "td"; tdId: string; name: string; email: string }
  | null
> {
  const adminKey = request.headers.get("X-Admin-Key");
  if (adminKey && env.ADMIN_KEY && timingSafeEqual(adminKey, env.ADMIN_KEY)) {
    return { role: "superadmin" };
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    const dir = env.ADMIN_DIRECTORY.get(env.ADMIN_DIRECTORY.idFromName("global-admin"));
    const res = await dir.fetch("https://internal/internal/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        valid: boolean;
        td?: { tdId: string; name: string; email: string };
      };
      if (data.valid && data.td) {
        return { role: "td", ...data.td };
      }
    }
  }

  return null;
}

async function buildTournamentForwardHeaders(
  request: Request,
  env: Env
): Promise<Headers> {
  const headers = new Headers();
  const adminKey = request.headers.get("X-Admin-Key");
  if (adminKey && env.ADMIN_KEY && timingSafeEqual(adminKey, env.ADMIN_KEY)) {
    headers.set("X-Internal-Admin", "1");
  } else if (request.headers.get("Authorization")?.startsWith("Bearer ")) {
    const auth = await resolveAuth(request, env);
    if (auth?.role === "td") {
      headers.set("X-Auth-Role", "td");
      headers.set("X-TD-Id", auth.tdId);
    }
  }
  const tdToken = request.headers.get("X-TD-Token");
  if (tdToken) headers.set("X-TD-Token", tdToken);
  const participantToken = request.headers.get("X-Participant-Token");
  if (participantToken) headers.set("X-Participant-Token", participantToken);
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  return headers;
}

async function forwardTournamentWithAuth(
  request: Request,
  env: Env,
  stub: DurableObjectStub,
  requireAuth = true,
  targetUrl?: string
): Promise<Response> {
  const auth = await resolveAuth(request, env);
  if (requireAuth && !auth) {
    return new Response("Unauthorized", { status: 401 });
  }

  const headers = new Headers(request.headers);
  headers.delete("X-Admin-Key");
  headers.delete("Authorization");
  headers.delete("X-Auth-Role");
  headers.delete("X-TD-Id");

  if (auth?.role === "superadmin") {
    headers.set("X-Auth-Role", "superadmin");
  } else if (auth?.role === "td") {
    headers.set("X-Auth-Role", "td");
    headers.set("X-TD-Id", auth.tdId);
  }

  const proxied = new Request(targetUrl ?? request.url, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
  });

  return stub.fetch(proxied);
}


async function handleSuperadminDeleteTournament(
  request: Request,
  env: Env,
  rawTournamentId: string
): Promise<Response> {
  const auth = await resolveAuth(request, env);
  if (auth?.role !== "superadmin") {
    return withCors(
      request,
      Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 })
    );
  }

  let tournamentId = rawTournamentId;
  try {
    tournamentId = decodeURIComponent(tournamentId);
  } catch {
    return withCors(
      request,
      Response.json({ ok: false, error: "INVALID_TOURNAMENT_ID" }, { status: 400 })
    );
  }

  const reqUrl = new URL(request.url);
  const force = reqUrl.searchParams.get("force") === "1";
  const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
  const deleteRes = await tStub.fetch(
    new Request(`https://internal/delete${force ? "?force=1" : ""}`, {
      method: "DELETE",
      headers: { "X-Internal-Admin": "1" },
    })
  );

  if (deleteRes.status === 404) {
    return withCors(
      request,
      Response.json({ ok: false, error: "TOURNAMENT_NOT_FOUND" }, { status: 404 })
    );
  }
  if (!deleteRes.ok) {
    return withCors(request, deleteRes);
  }

  const deleteData = (await deleteRes.json().catch(() => null)) as {
    ok?: boolean;
    deletedTournamentId?: string;
    tableIds?: string[];
  } | null;

  const deletedTournamentId = deleteData?.deletedTournamentId ?? tournamentId;

  // Verwijder uit de globale registry-index
  const regStub = env.TOURNAMENT_REGISTRY_DO.get(
    env.TOURNAMENT_REGISTRY_DO.idFromName("global")
  );
  await regStub.fetch(
    new Request(
      `https://internal/tournaments/${encodeURIComponent(deletedTournamentId)}`,
      { method: "DELETE" }
    )
  );

  // Best-effort opruimen van eventueel gekoppelde <tournamentId>-T<n> TableObject-instanties
  const rawTableIds = Array.isArray(deleteData?.tableIds) ? deleteData.tableIds : [];
  if (rawTableIds.length > 0) {
    const tableDoNames = new Set<string>();
    const prefix = `${deletedTournamentId}-`;
    for (const rawId of rawTableIds) {
      if (typeof rawId !== "string" || !rawId.trim()) continue;
      const trimmed = rawId.trim();
      tableDoNames.add(trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`);
    }
    const tableHeaders: Record<string, string> = {};
    if (env.ADMIN_KEY) tableHeaders["X-Admin-Key"] = env.ADMIN_KEY;
    await Promise.allSettled(
      Array.from(tableDoNames).map((tableDoName) =>
        env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(tableDoName)).fetch(
          new Request("https://internal/delete", {
            method: "DELETE",
            headers: tableHeaders,
          })
        )
      )
    );
  }

  return withCors(
    request,
    Response.json({
      ok: true,
      deletedTournamentId,
    })
  );
}

async function runOpenTablesCleanup(
  env: Env,
  options: {
    dryRun?: boolean;
    emptyMinutes?: number;
    occupiedMinutes?: number;
    forceMaxAgeMinutes?: number;
  } = {}
) {
  const dryRun = Boolean(options.dryRun);
  const emptyMs = Math.max(0, Number(options.emptyMinutes ?? 30)) * 60_000;
  const occupiedMs = Math.max(0, Number(options.occupiedMinutes ?? 120)) * 60_000;
  const forceMaxAgeMs =
    options.forceMaxAgeMinutes !== undefined
      ? Math.max(0, Number(options.forceMaxAgeMinutes)) * 60_000
      : 24 * 60 * 60_000;
  const now = Date.now();

  const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
  const regHeaders: Record<string, string> = { "Content-Type": "application/json" };
  if (env.ADMIN_KEY) regHeaders["X-Admin-Key"] = env.ADMIN_KEY;

  const listRes = await regStub.fetch(
    new Request("https://internal/tables/open/cleanup", {
      method: "POST",
      headers: regHeaders,
      body: JSON.stringify({ dryRun: true }),
    })
  );
  if (!listRes.ok) {
    const errText = await listRes.text().catch(() => "");
    return { ok: false as const, step: "registry_list", status: listRes.status, error: errText };
  }
  const listJson = (await listRes.json().catch(() => ({}))) as {
    tables?: Array<{
      tableId: string;
      title?: string;
      updatedAt?: number;
      seats?: Record<string, { occupied?: boolean; isRobot?: boolean }>;
    }>;
  };

  const candidates: Array<{ tableId: string; title?: string; ageMinutes: number; reason: string }> = [];
  const skipped: Array<{ tableId: string; title?: string; ageMinutes: number; reason: string }> = [];

  for (const t of listJson.tables ?? []) {
    if (!t?.tableId) continue;
    const updatedAt = Number(t.updatedAt ?? 0);
    const ageMs = updatedAt > 0 ? Math.max(0, now - updatedAt) : 0;
    const ageMinutes = Math.round(ageMs / 60_000);

    const stub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(t.tableId));
    const infoRes = await stub.fetch(new Request("https://internal/info", { method: "GET" }));
    const info = (await infoRes.json().catch(() => null)) as {
      phase?: string;
      wsCount?: number;
      connectedCount?: number;
      seats?: Record<string, { occupied?: boolean; isRobot?: boolean }>;
    } | null;

    const phase = info?.phase ?? "WAITING_FOR_PLAYERS";
    const activeWs = Number(info?.wsCount ?? info?.connectedCount ?? 0);
    const seats = info?.seats ?? t.seats ?? {};
    const hasOccupiedSeat = Object.values(seats).some((s) => Boolean(s?.occupied));

    if (activeWs > 0) {
      skipped.push({ tableId: t.tableId, title: t.title, ageMinutes, reason: "has_connections" });
      continue;
    }

    if (phase !== "WAITING_FOR_PLAYERS") {
      if (ageMs >= forceMaxAgeMs) {
        candidates.push({ tableId: t.tableId, title: t.title, ageMinutes, reason: "stale_over_max_age" });
      } else {
        skipped.push({ tableId: t.tableId, title: t.title, ageMinutes, reason: `phase_${phase}` });
      }
      continue;
    }

    const thresholdMs = hasOccupiedSeat ? occupiedMs : emptyMs;
    if (ageMs >= thresholdMs) {
      candidates.push({
        tableId: t.tableId,
        title: t.title,
        ageMinutes,
        reason: hasOccupiedSeat ? "waiting_occupied_idle" : "waiting_empty_idle",
      });
    } else {
      skipped.push({
        tableId: t.tableId,
        title: t.title,
        ageMinutes,
        reason: hasOccupiedSeat ? "waiting_occupied_recent" : "waiting_empty_recent",
      });
    }
  }

  const thresholds = {
    emptyMinutes: emptyMs / 60_000,
    occupiedMinutes: occupiedMs / 60_000,
    forceMaxAgeMinutes: forceMaxAgeMs / 60_000,
  };

  if (dryRun || candidates.length === 0) {
    return { ok: true as const, dryRun: true, thresholds, candidates, deleted: [], skipped };
  }

  const targetIds = candidates.map((c) => c.tableId);
  const delRes = await regStub.fetch(
    new Request("https://internal/tables/open/cleanup", {
      method: "POST",
      headers: regHeaders,
      body: JSON.stringify({ dryRun: false, tableIds: targetIds }),
    })
  );
  const delJson = (await delRes.json().catch(() => ({}))) as { removed?: string[] };

  return {
    ok: true as const,
    dryRun: false,
    thresholds,
    candidates,
    deleted: delJson.removed ?? [],
    skipped,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (!isOriginAllowed(origin)) {
        return new Response("Origin niet toegestaan", {
          status: 403,
          headers: { Vary: "Origin" },
        });
      }
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if ((url.pathname === "/health" || url.pathname === "/ping") && request.method === "GET") {
      return withCors(request, Response.json({ ok: true, status: "ok" }));
    }

    if (
      url.pathname.startsWith("/superadmin/tds") ||
      url.pathname === "/td/login" ||
      url.pathname === "/td/logout"
    ) {
      const dir = env.ADMIN_DIRECTORY.get(env.ADMIN_DIRECTORY.idFromName("global-admin"));
      return withCors(request, await dir.fetch(request));
    }

    if (url.pathname === "/superadmin/tournaments" && request.method === "GET") {
      const adminKey = request.headers.get("X-Admin-Key");
      if (!adminKey || !env.ADMIN_KEY || !timingSafeEqual(adminKey, env.ADMIN_KEY)) {
        return withCors(request, new Response("Unauthorized", { status: 401 }));
      }
      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const res = await regStub.fetch(
        new Request("https://internal/superadmin/tournaments", {
          method: "GET",
          headers: { "X-Internal-Admin": "1" },
        })
      );
      return withCors(request, res);
    }

    const superadminDeleteMatch = url.pathname.match(
      /^\/superadmin\/tournaments\/([^/]+)$/
    );
    if (superadminDeleteMatch && request.method === "DELETE") {
      return handleSuperadminDeleteTournament(
        request,
        env,
        superadminDeleteMatch[1]
      );
    }

    const superadminTransferMatch = url.pathname.match(
      /^\/superadmin\/tournaments\/([^/]+)\/transfer$/
    );
    if (superadminTransferMatch && request.method === "POST") {
      const adminKey = request.headers.get("X-Admin-Key");
      if (!adminKey || !env.ADMIN_KEY || !timingSafeEqual(adminKey, env.ADMIN_KEY)) {
        return withCors(request, new Response("Unauthorized", { status: 401 }));
      }
      let tournamentId = superadminTransferMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const body = (await request.json().catch(() => null)) as {
        newTdId?: unknown;
      } | null;
      const newTdId =
        typeof body?.newTdId === "string" ? body.newTdId.trim().toLowerCase() : "";
      if (!newTdId) {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "newTdId is verplicht." },
            { status: 400 }
          )
        );
      }

      // Controleer of newTdId bestaat in ADMIN_DIRECTORY
      const dir = env.ADMIN_DIRECTORY.get(env.ADMIN_DIRECTORY.idFromName("global-admin"));
      const tdsRes = await dir.fetch(
        new Request("https://internal/superadmin/tds", {
          method: "GET",
          headers: { "X-Admin-Key": env.ADMIN_KEY },
        })
      );
      if (!tdsRes.ok) {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "TD_DIRECTORY_ERROR" },
            { status: 502 }
          )
        );
      }
      const tdsJson = (await tdsRes.json().catch(() => null)) as {
        tds?: Array<{ tdId: string }>;
      } | null;
      const tdExists = Boolean(
        tdsJson?.tds?.some((td) => td.tdId.toLowerCase() === newTdId)
      );
      if (!tdExists) {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "TD_NOT_FOUND" },
            { status: 404 }
          )
        );
      }

      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const transferRes = await tStub.fetch(
        new Request("https://internal/transfer", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Admin": "1",
          },
          body: JSON.stringify({ newTdId }),
        })
      );
      if (!transferRes.ok) {
        return withCors(request, transferRes);
      }

      const data = (await transferRes.json()) as {
        ok: true;
        tournamentId: string;
        previousTdId: string | null;
        newTdId: string;
        tournament?: TournamentSummary;
        expiresAt?: number | null;
      };

      if (data.tournament) {
        const regStub = env.TOURNAMENT_REGISTRY_DO.get(
          env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(data.tournamentId)}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                summary: data.tournament,
                tdId: data.newTdId,
                expiresAt: data.expiresAt ?? null,
              }),
            }
          )
        );
      }

      return withCors(
        request,
        Response.json({
          ok: true,
          tournamentId: data.tournamentId,
          previousTdId: data.previousTdId,
          newTdId: data.newTdId,
        })
      );
    }

    if (url.pathname === "/tables/open" && request.method === "GET") {
      const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
      const regHeaders: Record<string, string> = {};
      if (env.ADMIN_KEY) regHeaders["X-Admin-Key"] = env.ADMIN_KEY;
      const res = await regStub.fetch(
        new Request("https://internal/tables/open", {
          method: "GET",
          headers: regHeaders,
        })
      );
      return withCors(request, res);
    }

    if (url.pathname === "/tables/open/cleanup" && request.method === "POST") {
      const auth = await resolveAuth(request, env);
      if (!auth) {
        return withCors(request, new Response("Niet geautoriseerd", { status: 401 }));
      }
      const urlDryRun =
        url.searchParams.get("dryRun") === "1" ||
        url.searchParams.get("dryRun") === "true";
      const body = (await request.json().catch(() => ({}))) as {
        dryRun?: boolean;
        emptyMinutes?: number;
        occupiedMinutes?: number;
        forceMaxAgeMinutes?: number;
      };
      const result = await runOpenTablesCleanup(env, {
        dryRun: urlDryRun || Boolean(body.dryRun),
        emptyMinutes: body.emptyMinutes,
        occupiedMinutes: body.occupiedMinutes,
        forceMaxAgeMinutes: body.forceMaxAgeMinutes,
      });
      return withCors(
        request,
        Response.json(result, { status: result.ok ? 200 : 500 })
      );
    }

    const casualTableMatch = url.pathname.match(/^\/tables\/([^/]+)$/);
    if (casualTableMatch && request.method === "GET") {
      const tableId = decodeURIComponent(casualTableMatch[1]);
      if (!tableId || tableId === "open" || tableId === "casual") {
        return withCors(request, new Response("Niet gevonden", { status: 404 }));
      }
      const stub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(tableId));
      const res = await stub.fetch(new Request("https://internal/info", { method: "GET" }));
      return withCors(request, res);
    }

    if (url.pathname === "/tables/casual" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        title?: string;
        isOpen?: boolean;
        startBoardNo?: number;
        inactivityTimeout?: InactivityTimeoutConfig;
        seats?: Partial<Record<Seat, { name?: string; isRobot?: boolean }>>;
      };

      const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
      const title = (rawTitle || "Spontane tafel").slice(0, 60);
      const isOpen = body.isOpen === false ? false : true;
      const parsedBoardNo = Number(body.startBoardNo ?? 1);
      const startBoardNo =
        Number.isInteger(parsedBoardNo) && parsedBoardNo >= 1 && parsedBoardNo <= 100
          ? parsedBoardNo
          : 1;

      const sanitizedSeats: Partial<Record<Seat, { name?: string; isRobot?: boolean }>> = {};
      if (body.seats && typeof body.seats === "object") {
        for (const seat of ["N", "O", "Z", "W"] as const) {
          const sCfg = body.seats[seat];
          if (!sCfg) continue;
          const cleanName =
            typeof sCfg.name === "string" && sCfg.name.trim()
              ? sCfg.name.trim().slice(0, 32)
              : undefined;
          sanitizedSeats[seat] = {
            ...(cleanName ? { name: cleanName } : {}),
            isRobot: false, // 4p self-service: geen robotstoelen via casual endpoint
          };
        }
      }

      const tableId = crypto.randomUUID();
      const tokens: Record<Seat | "spec", string> = {
        N: `tok_N_${crypto.randomUUID().replace(/-/g, "")}`,
        O: `tok_O_${crypto.randomUUID().replace(/-/g, "")}`,
        Z: `tok_Z_${crypto.randomUUID().replace(/-/g, "")}`,
        W: `tok_W_${crypto.randomUUID().replace(/-/g, "")}`,
        spec: `tok_spec_${crypto.randomUUID().replace(/-/g, "")}`,
      };

      const stub = env.TABLE_OBJECT.get(env.TABLE_OBJECT.idFromName(tableId));
      const initRes = await stub.fetch(
        new Request("https://internal/init", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}),
          },
          body: JSON.stringify({
            tableId,
            tokens,
            managedByTournament: false,
            title,
            isOpen,
            startBoardNo,
            inactivityTimeout: body.inactivityTimeout,
            seats: sanitizedSeats,
          }),
        })
      );
      if (!initRes.ok) {
        return withCors(request, initRes);
      }

      if (isOpen) {
        const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
        await regStub.fetch(
          new Request("https://internal/tables/open/upsert", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}),
            },
            body: JSON.stringify({
              tableId,
              title,
              isOpen: true,
              boardNo: startBoardNo,
              seats: {
                N: { name: sanitizedSeats.N?.name, isRobot: false, occupied: Boolean(sanitizedSeats.N?.name) },
                O: { name: sanitizedSeats.O?.name, isRobot: false, occupied: Boolean(sanitizedSeats.O?.name) },
                Z: { name: sanitizedSeats.Z?.name, isRobot: false, occupied: Boolean(sanitizedSeats.Z?.name) },
                W: { name: sanitizedSeats.W?.name, isRobot: false, occupied: Boolean(sanitizedSeats.W?.name) },
              },
              updatedAt: Date.now(),
            }),
          })
        );
      }

      return withCors(
        request,
        Response.json({
          ok: true,
          tableId,
          tokens,
          title,
          isOpen,
          boardNo: startBoardNo,
        })
      );
    }

    if (url.pathname === "/tables" && request.method === "POST") {
      const auth = await resolveAuth(request, env);
      if (!auth) {
        return withCors(request, new Response("Niet geautoriseerd", { status: 401 }));
      }
      const body = (await request.json().catch(() => ({}))) as {
        title?: string;
        isOpen?: boolean;
        startBoardNo?: number;
        inactivityTimeout?: InactivityTimeoutConfig;
        seats?: Partial<Record<Seat, { name?: string; isRobot?: boolean }>>;
      };
      const tableId = crypto.randomUUID();
      const id = env.TABLE_OBJECT.idFromName(tableId);
      const stub = env.TABLE_OBJECT.get(id);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (env.ADMIN_KEY) headers["X-Admin-Key"] = env.ADMIN_KEY;
      const res = await stub.fetch(
        new Request("https://internal/init", {
          method: "POST",
          headers,
          body: JSON.stringify({
            tableId,
            title: body.title,
            isOpen: body.isOpen,
            startBoardNo: body.startBoardNo,
            seats: body.seats,
            managedByTournament: false,
          }),
        })
      );
      if (res.ok && body.isOpen) {
        const created = (await res.clone().json().catch(() => null)) as {
          tableId?: string;
          title?: string;
          boardNo?: number;
        } | null;
        if (created?.tableId) {
          const publicSeats: Record<string, { name?: string; isRobot: boolean; occupied: boolean }> = {};
          for (const s of SEATS) {
            const info = body.seats?.[s];
            publicSeats[s] = {
              name: info?.name,
              isRobot: Boolean(info?.isRobot),
              occupied: Boolean(info?.name && !info?.isRobot),
            };
          }
          const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
          const regHeaders: Record<string, string> = { "Content-Type": "application/json" };
          if (env.ADMIN_KEY) regHeaders["X-Admin-Key"] = env.ADMIN_KEY;
          await regStub.fetch(
            new Request("https://internal/tables/open/upsert", {
              method: "POST",
              headers: regHeaders,
              body: JSON.stringify({
                tableId: created.tableId,
                title: created.title ?? body.title ?? "Open Tafel",
                isOpen: true,
                boardNo: created.boardNo ?? body.startBoardNo ?? 1,
                seats: publicSeats,
              }),
            })
          );
        }
      }
      return withCors(request, res);
    }

    const challengeRetentionQuery = (env: Env): string =>
  env.CHALLENGE_RETENTION_HOURS
    ? `?retentionHours=${encodeURIComponent(env.CHALLENGE_RETENTION_HOURS)}`
    : "";

const challengeBoardMatch = url.pathname.match(/^\/challenges\/([^/]+)\/boards\/(\d+)$/);
    if (challengeBoardMatch && request.method === "GET") {
      const challengeId = decodeURIComponent(challengeBoardMatch[1]);
      const boardNo = Number(challengeBoardMatch[2]);
      if (!Number.isInteger(boardNo) || boardNo < 1) {
        return withCors(request, Response.json({ ok: false, error: "INVALID_BOARD_NO" }, { status: 400 }));
      }
      const draftBoard = await buildChallengeBoard(challengeId, boardNo);
      const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
      const regRes = await regStub.fetch(
        new Request(`https://internal/challenges/board/get-or-create${challengeRetentionQuery(env)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}) },
          body: JSON.stringify({ challengeId, boardNo, board: draftBoard }),
        })
      );
      const regData = (await regRes.json().catch(() => null)) as { board?: typeof draftBoard } | null;
      const board = regData?.board ?? draftBoard;
      return withCors(request, Response.json({ ok: true, board }));
    }

    const challengeSubmitMatch = url.pathname.match(/^\/challenges\/([^/]+)\/boards\/(\d+)\/submit$/);
    if (challengeSubmitMatch && request.method === "POST") {
      const challengeId = decodeURIComponent(challengeSubmitMatch[1]);
      const boardNo = Number(challengeSubmitMatch[2]);
      if (!Number.isInteger(boardNo) || boardNo < 1) {
        return withCors(request, Response.json({ ok: false, error: "INVALID_BOARD_NO" }, { status: 400 }));
      }
      const body = (await request.json().catch(() => null)) as ChallengeSubmitRequest | null;
      if (!body?.playerId || !body.verificationHash || !body.tricksWon) {
        return withCors(
          request,
          Response.json({ ok: false, error: "MISSING_FIELDS" }, { status: 400 })
        );
      }
      const draftBoard = await buildChallengeBoard(challengeId, boardNo);
      const regStubBoard = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
      const boardRes = await regStubBoard.fetch(
        new Request(`https://internal/challenges/board/get-or-create${challengeRetentionQuery(env)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}) },
          body: JSON.stringify({ challengeId, boardNo, board: draftBoard }),
        })
      );
      const boardData = (await boardRes.json().catch(() => null)) as { board?: typeof draftBoard } | null;
      const board = boardData?.board ?? draftBoard;
      const checked = verifyAndScoreChallengeSubmission(board, body);
      if (!checked.ok) {
        return withCors(request, Response.json({ ok: false, error: checked.error }, { status: 400 }));
      }
      const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
      const regRes = await regStub.fetch(
        new Request(`https://internal/challenges/submit${challengeRetentionQuery(env)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}) },
          body: JSON.stringify({
            challengeId,
            boardNo,
            entry: {
              playerId: body.playerId,
              submittedAt: new Date().toISOString(),
              contract: body.contract,
              declarer: body.declarer,
              doubled: body.doubled,
              tricksWon: body.tricksWon,
              scoreNS: checked.scoreNS,
              source: body.source ?? "tricks",
            },
          }),
        })
      );
      return withCors(request, regRes);
    }

    const challengeStandingsMatch = url.pathname.match(/^\/challenges\/([^/]+)\/boards\/(\d+)\/standings$/);
    if (challengeStandingsMatch && request.method === "GET") {
      const challengeId = decodeURIComponent(challengeStandingsMatch[1]);
      const boardNo = Number(challengeStandingsMatch[2]);
      if (!Number.isInteger(boardNo) || boardNo < 1) {
        return withCors(request, Response.json({ ok: false, error: "INVALID_BOARD_NO" }, { status: 400 }));
      }
      const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
      const regRes = await regStub.fetch(
        new Request(
          `https://internal/challenges/standings?challengeId=${encodeURIComponent(challengeId)}&boardNo=${boardNo}`,
          {
            method: "GET",
            headers: env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : undefined,
          }
        )
      );
      return withCors(request, regRes);
    }


    const joinMatch = url.pathname.match(/^\/tables\/([^/]+)\/join$/);
    if (joinMatch && request.method === "POST") {
      const joinTableId = decodeURIComponent(joinMatch[1]);
      const id = env.TABLE_OBJECT.idFromName(joinTableId);
      const stub = env.TABLE_OBJECT.get(id);
      const rawBody = await request.text();
      const joinHeaders = new Headers({ "Content-Type": "application/json" });
      const participantToken = request.headers.get("X-Participant-Token")?.trim();
      if (participantToken) {
        joinHeaders.set("X-Participant-Token", participantToken);
      }
      const tdToken = request.headers.get("X-TD-Token")?.trim();
      if (tdToken) {
        joinHeaders.set("X-TD-Token", tdToken);
      }
      const res = await stub.fetch(
        new Request(`https://internal/join${url.search}`, {
          method: "POST",
          headers: joinHeaders,
          body: rawBody || "{}",
        })
      );
      if (res.ok) {
        const joined = (await res.clone().json().catch(() => null)) as {
          tableId?: string;
          seat?: Role;
          title?: string;
          isOpen?: boolean;
          boardNo?: number;
          seats?: Record<string, { name?: string; isRobot: boolean; occupied: boolean }>;
        } | null;
        if (joined?.tableId && joined.isOpen && joined.seat !== "spec") {
          const allOccupied = Object.values(joined.seats ?? {}).length === 4 &&
            Object.values(joined.seats ?? {}).every((s) => s.occupied);
          const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
          const regHeaders: Record<string, string> = { "Content-Type": "application/json" };
          if (env.ADMIN_KEY) regHeaders["X-Admin-Key"] = env.ADMIN_KEY;
          await regStub.fetch(
            new Request("https://internal/tables/open/upsert", {
              method: "POST",
              headers: regHeaders,
              body: JSON.stringify({
                tableId: joined.tableId,
                title: joined.title,
                isOpen: !allOccupied,
                boardNo: joined.boardNo,
                seats: joined.seats,
              }),
            })
          );
        }
      }
      return withCors(request, res);
    }

    // Competities (duurzame opslag in TournamentRegistryDO)
    if (url.pathname === "/competitions" && request.method === "POST") {
      const auth = await resolveAuth(request, env);
      if (!auth) {
        return withCors(
          request,
          Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 })
        );
      }
      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const res = await regStub.fetch(
        new Request("https://internal/competitions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Admin": "1",
          },
          body: await request.text(),
        })
      );
      return withCors(request, res);
    }

    const compDetailMatch = url.pathname.match(/^\/competitions\/([^/]+)$/);
    if (compDetailMatch && request.method === "PATCH") {
      let compId = compDetailMatch[1];
      try {
        compId = decodeURIComponent(compId);
      } catch {
        return withCors(request, new Response("Ongeldig competitionId", { status: 400 }));
      }
      const headers = new Headers({ "Content-Type": "application/json" });
      const auth = await resolveAuth(request, env);
      if (auth !== null) {
        headers.set("X-Internal-Admin", "1");
      }
      const adminKey = request.headers.get("X-Admin-Key");
      if (adminKey && env.ADMIN_KEY && timingSafeEqual(adminKey, env.ADMIN_KEY)) {
        headers.set("X-Internal-Admin", "1");
      }
      const tdToken = request.headers.get("X-TD-Token");
      if (tdToken) headers.set("X-TD-Token", tdToken);

      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const res = await regStub.fetch(
        new Request(
          `https://internal/competitions/${encodeURIComponent(compId)}`,
          {
            method: "PATCH",
            headers,
            body: await request.text(),
          }
        )
      );
      return withCors(request, res);
    }

    if (compDetailMatch && request.method === "GET") {
      let compId = compDetailMatch[1];
      try {
        compId = decodeURIComponent(compId);
      } catch {
        return withCors(request, new Response("Ongeldig competitionId", { status: 400 }));
      }
      const headers = new Headers();
      const auth = await resolveAuth(request, env);
      if (auth !== null) {
        headers.set("X-Internal-Admin", "1");
      }
      const adminKey = request.headers.get("X-Admin-Key");
      if (adminKey && env.ADMIN_KEY && timingSafeEqual(adminKey, env.ADMIN_KEY)) {
        headers.set("X-Internal-Admin", "1");
      }
      const tdToken = request.headers.get("X-TD-Token");
      if (tdToken) headers.set("X-TD-Token", tdToken);

      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const compRes = await regStub.fetch(
        new Request(
          `https://internal/competitions/${encodeURIComponent(compId)}`,
          { method: "GET", headers }
        )
      );
      if (!compRes.ok) return withCors(request, compRes);

      const compData = (await compRes.json()) as {
        ok: true;
        competition: PublicCompetition;
      };

      const linkedTournaments: Array<{
        id: string;
        summary: TournamentSummary;
        finalizedAt: number | null;
      }> = [];
      const tournamentExports: CompetitionTournamentExport[] = [];

      for (const tid of compData.competition.tournamentIds) {
        const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tid));
        const expRes = await tStub.fetch(
          new Request("https://internal/competition-export", {
            method: "GET",
            headers: { "X-Internal-Admin": "1" },
          })
        );
        if (!expRes.ok) continue;
        const expData = (await expRes.json()) as {
          ok: true;
          summary: TournamentSummary;
          results: {
            finalizedAt?: number;
            standings?: Array<{
              pairId: string;
              player1Name: string;
              player2Name?: string;
              totalScore: number;
              percentage?: number;
              impTotal?: number;
            }>;
          } | null;
        };
        linkedTournaments.push({
          id: tid,
          summary: expData.summary,
          finalizedAt: expData.results?.finalizedAt ?? null,
        });
        tournamentExports.push({
          standings: expData.results?.standings ?? [],
        });
      }

      const standings = computeCompetitionStandings(
        {
          scoringFormat: compData.competition.scoringFormat,
          minSessionsForRanking: compData.competition.minSessionsForRanking,
          missedSessionPercentage: compData.competition.missedSessionPercentage,
          teams: compData.competition.teams,
        },
        tournamentExports
      );

      return withCors(
        request,
        Response.json({
          ok: true,
          competition: compData.competition,
          tournaments: linkedTournaments,
          standings,
        })
      );
    }

    const compLinkMatch = url.pathname.match(
      /^\/competitions\/([^/]+)\/tournaments$/
    );
    if (compLinkMatch && request.method === "POST") {
      let compId = compLinkMatch[1];
      try {
        compId = decodeURIComponent(compId);
      } catch {
        return withCors(request, new Response("Ongeldig competitionId", { status: 400 }));
      }
      const headers = new Headers({ "Content-Type": "application/json" });
      const auth = await resolveAuth(request, env);
      if (auth !== null) {
        headers.set("X-Internal-Admin", "1");
      }
      const adminKey = request.headers.get("X-Admin-Key");
      if (adminKey && env.ADMIN_KEY && timingSafeEqual(adminKey, env.ADMIN_KEY)) {
        headers.set("X-Internal-Admin", "1");
      }
      const tdToken = request.headers.get("X-TD-Token");
      if (tdToken) headers.set("X-TD-Token", tdToken);

      const bodyText = await request.text();
      const body = (() => {
        try {
          return JSON.parse(bodyText) as { tournamentId?: string };
        } catch {
          return null;
        }
      })();
      const tournamentId =
        typeof body?.tournamentId === "string" ? body.tournamentId.trim() : "";
      if (!tournamentId) {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "INVALID_TOURNAMENT_ID" },
            { status: 400 }
          )
        );
      }

      // Controleer dat het toernooi bestaat en FINISHED is
      const tStub = env.TOURNAMENT_DO.get(
        env.TOURNAMENT_DO.idFromName(tournamentId)
      );
      const expRes = await tStub.fetch(
        new Request("https://internal/competition-export", {
          method: "GET",
          headers: { "X-Internal-Admin": "1" },
        })
      );
      if (!expRes.ok) {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "TOURNAMENT_NOT_FOUND" },
            { status: 404 }
          )
        );
      }
      const expData = (await expRes.json()) as {
        summary: TournamentSummary;
      };
      if (expData.summary.status !== "FINISHED") {
        return withCors(
          request,
          Response.json(
            { ok: false, error: "TOURNAMENT_NOT_FINISHED" },
            { status: 409 }
          )
        );
      }

      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const res = await regStub.fetch(
        new Request(
          `https://internal/competitions/${encodeURIComponent(compId)}/tournaments`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ tournamentId }),
          }
        )
      );
      if (res.ok) {
        // Sla competitionId ook op in tournament meta
        await tStub.fetch(
          new Request("https://internal/update", {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              "X-Internal-Admin": "1",
            },
            body: JSON.stringify({ competitionId: compId }),
          })
        );
      }
      return withCors(request, res);
    }

    if (url.pathname === "/tournaments" && request.method === "GET") {
      const regStub = env.TOURNAMENT_REGISTRY_DO.get(
        env.TOURNAMENT_REGISTRY_DO.idFromName("global")
      );
      const res = await regStub.fetch(
        new Request("https://internal/tournaments", { method: "GET" })
      );
      return withCors(request, res);
    }

    if (url.pathname === "/tournaments" && request.method === "POST") {
      const auth = await resolveAuth(request, env);
      if (!auth) {
        return withCors(
          request,
          new Response("Niet geautoriseerd", { status: 401 })
        );
      }

      const rawBody = (await request.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const isStatelessPayload =
        rawBody.scoringFormat !== undefined ||
        rawBody.rounds !== undefined ||
        rawBody.boardsPerRound !== undefined ||
        rawBody.tdDisplayName !== undefined ||
        rawBody.admissionMode !== undefined ||
        rawBody.dateIso !== undefined;

      // Bestaande geauthenticeerde TD-toernooien blijven werken voor legacy payloads
      if (!isStatelessPayload) {
        const body = rawBody as {
          tournamentId?: string;
          title?: string;
          totalRounds?: number;
        };
        const tournamentId = body.tournamentId || crypto.randomUUID();
        const stub = env.TOURNAMENT_OBJECT.get(env.TOURNAMENT_OBJECT.idFromName(tournamentId));
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (env.ADMIN_KEY) headers["X-Admin-Key"] = env.ADMIN_KEY;
        if (auth.role === "td") headers["X-TD-Id"] = auth.tdId;
        const res = await stub.fetch(
          new Request("https://internal/init", {
            method: "POST",
            headers,
            body: JSON.stringify({
              title: body.title,
              totalRounds: body.totalRounds,
              ownerTdId: auth.role === "td" ? auth.tdId : undefined,
            }),
          })
        );
        if (res.ok) {
          const cloned = (await res.clone().json().catch(() => ({}))) as {
            tournament?: {
              title?: string;
              status?: "draft" | "active" | "paused" | "finished";
              currentRound?: number;
              totalRounds?: number;
            };
          };
          await upsertRegistry(env, env.ADMIN_KEY, {
            tournamentId,
            title: cloned.tournament?.title ?? body.title,
            status: cloned.tournament?.status ?? "active",
            currentRound: cloned.tournament?.currentRound ?? 1,
            totalRounds: cloned.tournament?.totalRounds ?? body.totalRounds ?? 1,
            ownerTdId: auth.role === "td" ? auth.tdId : undefined,
          });
        }
        return withCors(request, res);
      }

      // Stateless online toernooi (geen globale admin-auth)
      const id = crypto.randomUUID();
      const creatorTdId =
        auth.role === "td"
          ? auth.tdId
          : typeof rawBody.tdId === "string" && rawBody.tdId.trim()
            ? rawBody.tdId.trim().toLowerCase()
            : undefined;
      const rawTdDisplayName =
        typeof rawBody.tdDisplayName === "string"
          ? rawBody.tdDisplayName.trim()
          : "";
      const tdDisplayName =
        rawTdDisplayName ||
        (auth.role === "td" ? auth.name.trim() : "") ||
        "Wedstrijdleider";
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(id));
      const res = await tStub.fetch(
        new Request("https://internal/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...rawBody,
            id,
            tdDisplayName,
            ...(creatorTdId ? { tdId: creatorTdId } : {}),
          }),
        })
      );
      if (res.ok) {
        const data = (await res.clone().json().catch(() => null)) as {
          tournament?: TournamentSummary;
          tdId?: string | null;
          expiresAt?: number | null;
        } | null;
        if (data?.tournament) {
          const regStub = env.TOURNAMENT_REGISTRY_DO.get(
            env.TOURNAMENT_REGISTRY_DO.idFromName("global")
          );
          await regStub.fetch(
            new Request(
              `https://internal/tournaments/${encodeURIComponent(data.tournament.id)}`,
              {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  summary: data.tournament,
                  ...(data.tdId ? { tdId: data.tdId } : {}),
                  expiresAt: data.expiresAt ?? null,
                }),
              }
            )
          );
        }
      }
      return withCors(request, res);
    }

    const statelessTournamentMatch = url.pathname.match(/^\/tournaments\/([^/]+)$/);
    if (
      statelessTournamentMatch &&
      (request.method === "GET" ||
        request.method === "PATCH" ||
        request.method === "DELETE")
    ) {
      if (request.method === "DELETE") {
        return handleSuperadminDeleteTournament(
          request,
          env,
          statelessTournamentMatch[1]
        );
      }
      let tournamentId = statelessTournamentMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = await buildTournamentForwardHeaders(request, env);

      if (request.method === "GET") {
        const res = await tStub.fetch(
          new Request("https://internal/detail", { method: "GET", headers })
        );
        return withCors(request, res);
      }

      headers.set("Content-Type", "application/json");
      const res = await tStub.fetch(
        new Request("https://internal/update", {
          method: "PATCH",
          headers,
          body: await request.text(),
        })
      );
      if (res.ok) {
        const data = (await res.json()) as {
          ok: true;
          tournament: TournamentSummary;
          expiresAt?: number | null;
        };
        const regStub = env.TOURNAMENT_REGISTRY_DO.get(
          env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(tournamentId)}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                summary: data.tournament,
                expiresAt: data.expiresAt ?? null,
              }),
            }
          )
        );
        return withCors(
          request,
          Response.json({ ok: true, tournament: data.tournament })
        );
      }
      return withCors(request, res);
    }

    const statelessRegisterMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/register$/
    );
    if (statelessRegisterMatch && request.method === "POST") {
      let tournamentId = statelessRegisterMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const res = await tStub.fetch(
        new Request("https://internal/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: await request.text(),
        })
      );
      if (res.ok) {
        const data = (await res.json()) as {
          ok: true;
          registration: unknown;
          participantToken: string;
          recoveryCode: string;
          summary: TournamentSummary;
          expiresAt?: number | null;
        };
        const regStub = env.TOURNAMENT_REGISTRY_DO.get(
          env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(tournamentId)}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                summary: data.summary,
                expiresAt: data.expiresAt ?? null,
              }),
            }
          )
        );
        return withCors(
          request,
          Response.json({
            ok: true,
            registration: data.registration,
            participantToken: data.participantToken,
            recoveryCode: data.recoveryCode,
          })
        );
      }
      return withCors(request, res);
    }

    const statelessRegisterByTdMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/registrations(?:\/by-td)?$/
    );
    if (statelessRegisterByTdMatch && request.method === "POST") {
      let tournamentId = statelessRegisterByTdMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = await buildTournamentForwardHeaders(request, env);
      headers.set("Content-Type", "application/json");
      const res = await tStub.fetch(
        new Request("https://internal/registrations/by-td", {
          method: "POST",
          headers,
          body: await request.text(),
        })
      );
      if (res.ok) {
        const data = (await res.json()) as {
          ok: true;
          registration: unknown;
          participantToken?: string;
          recoveryCode?: string;
          summary: TournamentSummary;
          expiresAt?: number | null;
        };
        const regStub = env.TOURNAMENT_REGISTRY_DO.get(
          env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(tournamentId)}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                summary: data.summary,
                expiresAt: data.expiresAt ?? null,
              }),
            }
          )
        );
        return withCors(
          request,
          Response.json(
            {
              ok: true,
              registration: data.registration,
              ...(data.participantToken
                ? { participantToken: data.participantToken }
                : {}),
              ...(data.recoveryCode ? { recoveryCode: data.recoveryCode } : {}),
            },
            { status: 201 }
          )
        );
      }
      return withCors(request, res);
    }

    const statelessRegItemMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/registrations\/([^/]+)$/
    );
    if (
      statelessRegItemMatch &&
      (request.method === "PATCH" || request.method === "DELETE")
    ) {
      let tournamentId = statelessRegItemMatch[1];
      let pairId = statelessRegItemMatch[2];
      try {
        tournamentId = decodeURIComponent(tournamentId);
        pairId = decodeURIComponent(pairId);
      } catch {
        return withCors(request, new Response("Ongeldige parameter", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = await buildTournamentForwardHeaders(request, env);
      if (request.method === "PATCH") {
        headers.set("Content-Type", "application/json");
      }
      const res = await tStub.fetch(
        new Request(
          `https://internal/registrations/${encodeURIComponent(pairId)}`,
          {
            method: request.method,
            headers,
            ...(request.method === "PATCH" ? { body: await request.text() } : {}),
          }
        )
      );
      if (res.ok) {
        const data = (await res.json()) as {
          ok: true;
          registration?: unknown;
          deletedPairId?: string;
          summary: TournamentSummary;
          expiresAt?: number | null;
        };
        const regStub = env.TOURNAMENT_REGISTRY_DO.get(
          env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(tournamentId)}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                summary: data.summary,
                expiresAt: data.expiresAt ?? null,
              }),
            }
          )
        );
        return withCors(
          request,
          Response.json(
            request.method === "DELETE"
              ? { ok: true, deletedPairId: data.deletedPairId }
              : { ok: true, registration: data.registration }
          )
        );
      }
      return withCors(request, res);
    }

    const statelessRecoverMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/recover$/
    );
    if (statelessRecoverMatch && request.method === "POST") {
      let tournamentId = statelessRecoverMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const res = await tStub.fetch(
        new Request("https://internal/recover", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: await request.text(),
        })
      );
      return withCors(request, res);
    }

    const statelessDetailMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/detail$/
    );
    if (statelessDetailMatch && request.method === "GET") {
      let tournamentId = statelessDetailMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = await buildTournamentForwardHeaders(request, env);
      const res = await tStub.fetch(
        new Request("https://internal/detail", { method: "GET", headers })
      );
      return withCors(request, res);
    }

    // 7-stappen TD-flowchart endpoints op TournamentDO
    const statelessLifecycleMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)(\/(?:movement|boards|board-results|seating|start|finalize|broadcast|flags(?:\/[^/]+)?|td-call(?:\/resolve)?|integrity-signal|rounds\/\d+\/advance|runtime\/(?:pause|resume|substitute|reset-table|restart)|results\/[^/]+))$/
    );
    if (statelessLifecycleMatch) {
      let tournamentId = statelessLifecycleMatch[1];
      const subPath = statelessLifecycleMatch[2];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = await buildTournamentForwardHeaders(request, env);

      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      if (hasBody) headers.set("Content-Type", "application/json");

      const res = await tStub.fetch(
        new Request(`https://internal${subPath}`, {
          method: request.method,
          headers,
          ...(hasBody ? { body: await request.text() } : {}),
        })
      );

      // Synchroniseer samenvatting & expiresAt naar TournamentRegistryDO bij statuswijzigingen
      if (
        res.ok &&
        (subPath === "/movement" ||
          subPath === "/start" ||
          subPath === "/finalize")
      ) {
        const cloned = (await res.clone().json().catch(() => null)) as {
          summary?: TournamentSummary;
          tournament?: TournamentSummary;
          expiresAt?: number | null;
        } | null;
        const summary = cloned?.summary ?? cloned?.tournament;
        if (summary) {
          const regStub = env.TOURNAMENT_REGISTRY_DO.get(
            env.TOURNAMENT_REGISTRY_DO.idFromName("global")
          );
          await regStub.fetch(
            new Request(
              `https://internal/tournaments/${encodeURIComponent(tournamentId)}`,
              {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  summary,
                  expiresAt: cloned?.expiresAt ?? null,
                }),
              }
            )
          );
        }
      }

      return withCors(request, res);
    }

    const statelessPlayerSeatMatch = url.pathname.match(
      /^\/tournaments\/([^/]+)\/player-seat$/
    );
    if (statelessPlayerSeatMatch && request.method === "GET") {
      let tournamentId = statelessPlayerSeatMatch[1];
      try {
        tournamentId = decodeURIComponent(tournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }
      const tStub = env.TOURNAMENT_DO.get(env.TOURNAMENT_DO.idFromName(tournamentId));
      const headers = new Headers();
      const participantToken = request.headers.get("X-Participant-Token");
      if (participantToken) headers.set("X-Participant-Token", participantToken);
      const res = await tStub.fetch(
        new Request(`https://internal/player-seat${url.search}`, {
          method: "GET",
          headers,
        })
      );
      if (res.status === 404) {
        const body = (await res.clone().json().catch(() => null)) as {
          error?: string;
        } | null;
        if (body?.error !== "TOURNAMENT_NOT_FOUND") {
          return withCors(request, res);
        }
        // Geen stateless toernooi -> val door naar legacy TOURNAMENT_OBJECT
      } else {
        return withCors(request, res);
      }
    }

    const tournamentMatch = url.pathname.match(/^\/tournaments\/([^/]+)(\/.*)$/);
    if (tournamentMatch) {
      const [, rawTournamentId, forwardPath] = tournamentMatch;
      let tournamentId = rawTournamentId;
      try {
        tournamentId = decodeURIComponent(rawTournamentId);
      } catch {
        return withCors(request, new Response("Ongeldig tournamentId", { status: 400 }));
      }

      const stub = env.TOURNAMENT_OBJECT.get(env.TOURNAMENT_OBJECT.idFromName(tournamentId));
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = forwardPath;
      const publicPlayerPaths = new Set(["/join", "/state", "/player-seat"]);
      const requireAuth = !(request.method === "GET" && publicPlayerPaths.has(forwardPath));
      const res = await forwardTournamentWithAuth(
        request,
        env,
        stub,
        requireAuth,
        forwardUrl.toString()
      );

      if (res.ok && request.method === "POST") {
        if (forwardPath === "/finish") {
          const data = (await res.clone().json().catch(() => ({}))) as {
            title?: string;
            currentRound?: number;
            totalRounds?: number;
          };
          await upsertRegistry(env, env.ADMIN_KEY, {
            tournamentId,
            title: data.title,
            status: "finished",
            currentRound: data.currentRound,
            totalRounds: data.totalRounds,
          });
        } else if (forwardPath === "/pause-all" || forwardPath === "/resume-all") {
          const data = (await res.clone().json().catch(() => ({}))) as {
            status?: "draft" | "active" | "paused" | "finished";
          };
          await upsertRegistry(env, env.ADMIN_KEY, {
            tournamentId,
            status: data.status ?? (forwardPath === "/pause-all" ? "paused" : "active"),
          });
        }
      }
      return withCors(request, res);
    }

    const match = url.pathname.match(/^\/tables\/([^/]+)(\/.*)$/);
    if (!match) {
      return withCors(request, new Response("Not found", { status: 404 }));
    }
    const tableId = match[1];
    const forwardPath = match[2];

    if (forwardPath === "/ws") {
      const id = env.TABLE_OBJECT.idFromName(tableId);
      const stub = env.TABLE_OBJECT.get(id);
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = forwardPath;
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    const id = env.TABLE_OBJECT.idFromName(tableId);
    const stub = env.TABLE_OBJECT.get(id);
    const forwardUrl = new URL(request.url);
    forwardUrl.pathname = forwardPath;

    const tableAdminPaths = new Set([
      "/init",
      "/reset",
      "/pause",
      "/resume",
      "/replace-seat",
      "/notify",
    ]);
    const isTableAdminRoute = tableAdminPaths.has(forwardPath);
    const isSeatRobotRoute = /^\/seats\/[NOZW]\/robot$/.test(forwardPath);
    const isVisibilityRoute = forwardPath === "/visibility";
    const isLeaveRoute = forwardPath === "/leave";
    const isSeatReleaseRoute = /^\/seats\/[NOZW]\/release$/.test(forwardPath);

    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.delete("X-Auth-Role");
    forwardHeaders.delete("X-TD-Id");
    const forwardedParticipantToken = request.headers.get("X-Participant-Token")?.trim();
    if (forwardedParticipantToken) {
      forwardHeaders.set("X-Participant-Token", forwardedParticipantToken);
    }

    if (isTableAdminRoute || isSeatRobotRoute || isVisibilityRoute) {
      const auth = await resolveAuth(request, env);
      if (isTableAdminRoute && !auth) {
        return withCors(request, new Response("Niet geautoriseerd", { status: 401 }));
      }
      forwardHeaders.delete("X-Admin-Key");
      forwardHeaders.delete("Authorization");
      if (auth?.role === "superadmin") {
        forwardHeaders.set("X-Auth-Role", "superadmin");
      } else if (auth?.role === "td") {
        forwardHeaders.set("X-Auth-Role", "td");
        forwardHeaders.set("X-TD-Id", auth.tdId);
      }
    }

    const res = await stub.fetch(
      new Request(forwardUrl.toString(), {
        method: request.method,
        headers: forwardHeaders,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      })
    );
    if (res.ok && (request.method === "PATCH" || request.method === "POST") && isVisibilityRoute) {
      const data = (await res.clone().json().catch(() => null)) as {
        tableId?: string;
        title?: string;
        isOpen?: boolean;
        boardNo?: number;
        seats?: Record<Seat, { name?: string; isRobot: boolean; occupied: boolean }>;
      } | null;
      if (data?.tableId) {
        try {
          const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
          await regStub.fetch(
            new Request("https://internal/tables/open/upsert", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}),
              },
              body: JSON.stringify(
                data.isOpen
                  ? {
                      tableId: data.tableId,
                      title: data.title,
                      isOpen: true,
                      boardNo: data.boardNo,
                      seats: data.seats,
                    }
                  : {
                      tableId: data.tableId,
                      isOpen: false,
                    }
              ),
            })
          );
        } catch {
          // registry-sync best-effort
        }
      }
    }
    if (res.ok && (request.method === "POST" || request.method === "DELETE") && isSeatRobotRoute) {
      const data = (await res.clone().json().catch(() => ({}))) as {
        title?: string;
        isOpen?: boolean;
        boardNo?: number;
        seats?: Record<Seat, { name?: string; isRobot: boolean }>;
      };
      if (data.isOpen) {
        try {
          const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
          await regStub.fetch(
            new Request("https://internal/tables/open/upsert", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}),
              },
              body: JSON.stringify({
                tableId,
                title: data.title,
                isOpen: true,
                status: "active",
                boardNo: data.boardNo,
                seats: data.seats,
              }),
            })
          );
        } catch {
          // registry-sync best-effort
        }
      }
    }
    if (res.ok && request.method === "POST" && (isLeaveRoute || isSeatReleaseRoute)) {
      const data = (await res.clone().json().catch(() => null)) as {
        tableId?: string;
        seat?: Role;
        title?: string;
        isOpen?: boolean;
        boardNo?: number;
        seats?: Record<Seat, { name?: string; isRobot: boolean; occupied: boolean }>;
      } | null;
      if (data?.tableId && data.seat !== "spec" && data.isOpen) {
        try {
          const regStub = env.REGISTRY_OBJECT.get(env.REGISTRY_OBJECT.idFromName("global"));
          await regStub.fetch(
            new Request("https://internal/tables/open/upsert", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(env.ADMIN_KEY ? { "X-Admin-Key": env.ADMIN_KEY } : {}),
              },
              body: JSON.stringify({
                tableId: data.tableId,
                title: data.title,
                isOpen: true,
                boardNo: data.boardNo,
                seats: data.seats,
              }),
            })
          );
        } catch {
          // registry-sync best-effort
        }
      }
    }
    // seat_robot_sync
    return withCors(request, res);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runOpenTablesCleanup(env, {
        dryRun: false,
        emptyMinutes: 30,
        occupiedMinutes: 120,
        forceMaxAgeMinutes: 1440,
      }).then((res) => {
        if (res.ok && res.deleted.length > 0) {
          console.log(`[cleanup-cron] ${res.deleted.length} open tafels opgeruimd`, res.deleted);
        } else if (!res.ok) {
          console.error("[cleanup-cron] fout bij opruimen:", res);
        }
      })
    );
  },
} satisfies ExportedHandler<Env>;

