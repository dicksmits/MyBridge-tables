import type {
  ApprovedPairEntry,
  IntegrityAlert,
  MovementAssignment,
  PairSeatingEntry,
  PublicCompetition,
  PublicRegistration,
  PublicTournamentMeta,
  StoredBoards,
  StoredCompetition,
  StoredMovement,
  StoredPairRegistration,
  StoredResults,
  StoredRuntime,
  StoredTournament,
  TournamentMeta,
  TournamentSummary,
} from "./types";

// Leesbaar alfabet zonder verwarrende tekens (0/O/1/I)
const READABLE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DEFAULT_FINISHED_RETENTION_DAYS = 30;
export const DEFAULT_MAX_OPEN_RETENTION_DAYS = 90;
export const FINISHED_TTL_MS = DEFAULT_FINISHED_RETENTION_DAYS * MS_PER_DAY;

export function parseRetentionDays(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function computeOpenExpiresAt(
  dateIso: string,
  baseNow: number,
  maxOpenDays = DEFAULT_MAX_OPEN_RETENTION_DAYS
): number {
  const parsedDate = Date.parse(dateIso);
  const anchor = Number.isFinite(parsedDate)
    ? Math.max(baseNow, parsedDate)
    : baseNow;
  return anchor + maxOpenDays * MS_PER_DAY;
}

export function computeFinishedExpiresAt(
  finalizedAt: number,
  finishedDays = DEFAULT_FINISHED_RETENTION_DAYS
): number {
  return finalizedAt + finishedDays * MS_PER_DAY;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

export async function hashCode(code: string): Promise<string> {
  return sha256Hex(normalizeCode(code));
}

export function generateToken(prefix: string, byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return `${prefix}${bytesToHex(bytes)}`;
}

export function generateReadableCode(length: number): string {
  const alphabetLen = READABLE_ALPHABET.length; // 32 (macht van 2, geen modulo-bias)
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += READABLE_ALPHABET[bytes[i] % alphabetLen];
  }
  return out;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function countByStatus(
  registrations: StoredPairRegistration[]
): { approved: number; pending: number; rejected: number } {
  let approved = 0;
  let pending = 0;
  let rejected = 0;
  for (const reg of registrations) {
    if (reg.status === "APPROVED") approved++;
    else if (reg.status === "PENDING") pending++;
    else if (reg.status === "REJECTED") rejected++;
  }
  return { approved, pending, rejected };
}

export function toPublicMeta(meta: TournamentMeta): PublicTournamentMeta {
  return {
    id: meta.id,
    title: meta.title,
    dateIso: meta.dateIso,
    scoringFormat: meta.scoringFormat,
    rounds: meta.rounds,
    boardsPerRound: meta.boardsPerRound,
    ...(typeof meta.maxPairs === "number" ? { maxPairs: meta.maxPairs } : {}),
    ...(meta.tdId ? { tdId: meta.tdId } : {}),
    tdDisplayName: meta.tdDisplayName,
    admissionMode: meta.admissionMode,
    requiresJoinCode: Boolean(meta.joinCodeHash),
    status: meta.status,
    ...(meta.competitionId ? { competitionId: meta.competitionId } : {}),
    ...(typeof meta.expiresAt === "number" ? { expiresAt: meta.expiresAt } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function toTournamentSummary(
  t: TournamentMeta | StoredTournament,
  options?: {
    includePendingCount?: boolean;
    registrations?: StoredPairRegistration[];
  }
): TournamentSummary {
  const regs =
    options?.registrations ??
    ("registrations" in t && Array.isArray(t.registrations)
      ? t.registrations
      : []);
  const counts = countByStatus(regs);
  const summary: TournamentSummary = {
    id: t.id,
    title: t.title,
    dateIso: t.dateIso,
    scoringFormat: t.scoringFormat,
    rounds: t.rounds,
    boardsPerRound: t.boardsPerRound,
    ...(typeof t.maxPairs === "number" ? { maxPairs: t.maxPairs } : {}),
    registeredCount: counts.approved,
    ...(options?.includePendingCount ? { pendingCount: counts.pending } : {}),
    tdDisplayName: t.tdDisplayName,
    admissionMode: t.admissionMode,
    requiresJoinCode: Boolean(t.joinCodeHash),
    status: t.status,
    ...(t.competitionId ? { competitionId: t.competitionId } : {}),
  };
  return summary;
}

export function sanitizeTournamentSummary(
  raw: TournamentSummary
): TournamentSummary {
  const summary: TournamentSummary = {
    id: raw.id,
    title: raw.title,
    dateIso: raw.dateIso,
    scoringFormat: raw.scoringFormat,
    rounds: raw.rounds,
    boardsPerRound: raw.boardsPerRound,
    ...(typeof raw.maxPairs === "number" ? { maxPairs: raw.maxPairs } : {}),
    registeredCount: raw.registeredCount,
    tdDisplayName: raw.tdDisplayName,
    admissionMode: raw.admissionMode,
    requiresJoinCode: Boolean(raw.requiresJoinCode),
    status: raw.status,
    ...(raw.competitionId ? { competitionId: raw.competitionId } : {}),
  };
  return summary;
}

export function toPublicRegistration(
  reg: StoredPairRegistration
): PublicRegistration {
  return {
    pairId: reg.pairId,
    player1Name: reg.player1Name,
    ...(reg.player2Name ? { player2Name: reg.player2Name } : {}),
    status: reg.status,
    ...(reg.isRobot ? { isRobot: true } : {}),
    createdAt: reg.createdAt,
    ...(typeof reg.updatedAt === "number" ? { updatedAt: reg.updatedAt } : {}),
  };
}

export function toPublicCompetition(
  comp: StoredCompetition
): PublicCompetition {
  return {
    id: comp.id,
    name: comp.name,
    scoringFormat: comp.scoringFormat,
    tournamentIds: [...comp.tournamentIds],
    ...(typeof comp.minSessionsForRanking === "number"
      ? { minSessionsForRanking: comp.minSessionsForRanking }
      : {}),
    ...(typeof comp.missedSessionPercentage === "number"
      ? { missedSessionPercentage: comp.missedSessionPercentage }
      : {}),
    ...(Array.isArray(comp.teams)
      ? {
          teams: comp.teams.map((t) => ({
            id: t.id,
            label: t.label,
            members: [...t.members],
          })),
        }
      : {}),
    createdAt: comp.createdAt,
    updatedAt: comp.updatedAt,
  };
}

export function serializeTournamentList(
  summaries: TournamentSummary[]
): TournamentSummary[] {
  return summaries.map(sanitizeTournamentSummary);
}

function findParticipantAssignment(
  pairId: string,
  pairNumber: number | undefined,
  movement: StoredMovement | null | undefined,
  runtime: StoredRuntime | null | undefined
): MovementAssignment | null {
  if (!movement || !runtime) return null;
  const currentRound = runtime.currentRound;
  const matchKeys = new Set<string>([pairId]);
  if (typeof pairNumber === "number") {
    matchKeys.add(String(pairNumber));
  }
  return (
    movement.assignments.find(
      (a) =>
        a.round === currentRound &&
        (matchKeys.has(a.nsPairId) || matchKeys.has(a.ewPairId))
    ) ?? null
  );
}

export interface SerializeRoleDetailOptions {
  meta: TournamentMeta;
  registrations: StoredPairRegistration[];
  movement?: StoredMovement | null;
  boards?: StoredBoards | null;
  pairSeating?: PairSeatingEntry[];
  runtime?: StoredRuntime | null;
  results?: StoredResults | null;
  integrityAlerts?: IntegrityAlert[];
  role: "public" | "participant" | "td";
  participantPairId?: string;
}

export function serializeTournamentForRole(opts: SerializeRoleDetailOptions) {
  const {
    meta,
    registrations,
    movement = null,
    boards = null,
    pairSeating = [],
    runtime = null,
    results = null,
    integrityAlerts = [],
    role,
    participantPairId,
  } = opts;

  if (role === "public") {
    return {
      tournament: toTournamentSummary(meta, {
        includePendingCount: false,
        registrations,
      }),
    };
  }

  if (role === "participant") {
    const pairNumberByPairId = new Map<string, number>();
    for (const s of pairSeating) {
      if (s.pairId !== "BYE") pairNumberByPairId.set(s.pairId, s.pairNumber);
    }

    const myReg = participantPairId
      ? registrations.find((r) => r.pairId === participantPairId) ?? null
      : null;
    const approvedRegistrations: ApprovedPairEntry[] = registrations
      .filter((r) => r.status === "APPROVED")
      .map((r) => ({
        pairId: r.pairId,
        ...(pairNumberByPairId.has(r.pairId)
          ? { pairNumber: pairNumberByPairId.get(r.pairId) }
          : {}),
        player1Name: r.player1Name,
        ...(r.player2Name ? { player2Name: r.player2Name } : {}),
        ...(r.isRobot ? { isRobot: true } : {}),
      }));

    const myPairNumber = participantPairId
      ? pairNumberByPairId.get(participantPairId)
      : undefined;
    const currentAssignment =
      meta.status === "RUNNING" && participantPairId
        ? findParticipantAssignment(
            participantPairId,
            myPairNumber,
            movement,
            runtime
          )
        : null;
    const myResult =
      meta.status === "FINISHED" && participantPairId && results
        ? results.standings.find((s) => s.pairId === participantPairId) ?? null
        : null;

    return {
      tournament: toTournamentSummary(meta, {
        includePendingCount: false,
        registrations,
      }),
      myRegistration: myReg ? toPublicRegistration(myReg) : null,
      approvedRegistrations,
      ...(meta.status === "RUNNING" ? { currentAssignment } : {}),
      ...(meta.status === "FINISHED" ? { myResult } : {}),
    };
  }

  // TD / Admin: volledig object zonder hashes
  const robotPairIds = new Set(
    registrations.filter((r) => r.isRobot === true).map((r) => r.pairId)
  );
  const publicPairSeating: PairSeatingEntry[] = pairSeating.map((entry) =>
    entry.pairId !== "BYE" && robotPairIds.has(entry.pairId)
      ? { ...entry, isRobot: true }
      : entry
  );
  return {
    meta: toPublicMeta(meta),
    tournament: toTournamentSummary(meta, {
      includePendingCount: true,
      registrations,
    }),
    registrations: registrations.map(toPublicRegistration),
    movement,
    boards,
    pairSeating: publicPairSeating,
    runtime,
    results,
    integrityAlerts,
  };
}

/**
 * Legacy helper behouden voor bestaande tests; gebruikt nu strikte rol-afscherming.
 * Zonder TD-rol retourneert dit alleen de publieke samenvatting (geen registrations).
 */
export function serializeTournamentDetail(
  t: StoredTournament,
  isTd: boolean
) {
  const { registrations, ...meta } = t;
  return serializeTournamentForRole({
    meta,
    registrations,
    role: isTd ? "td" : "public",
  });
}
