import type {
  PublicRegistration,
  StoredPairRegistration,
  StoredTournament,
  TournamentSummary,
} from "./types";

// Leesbaar alfabet zonder verwarrende tekens (0/O/1/I)
const READABLE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const FINISHED_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dagen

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

export function toTournamentSummary(
  t: StoredTournament,
  options?: { includePendingCount?: boolean }
): TournamentSummary {
  const counts = countByStatus(t.registrations);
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
  };
  return summary;
}

export function sanitizeTournamentSummary(raw: TournamentSummary): TournamentSummary {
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
  };
  return summary;
}

export function toPublicRegistration(reg: StoredPairRegistration): PublicRegistration {
  return {
    pairId: reg.pairId,
    player1Name: reg.player1Name,
    ...(reg.player2Name ? { player2Name: reg.player2Name } : {}),
    status: reg.status,
    createdAt: reg.createdAt,
  };
}

export function serializeTournamentList(
  summaries: TournamentSummary[]
): TournamentSummary[] {
  return summaries.map(sanitizeTournamentSummary);
}

export function serializeTournamentDetail(
  t: StoredTournament,
  isTd: boolean
): {
  tournament: TournamentSummary;
  registrations: PublicRegistration[];
} {
  const visible = isTd
    ? t.registrations
    : t.registrations.filter((r) => r.status === "APPROVED");
  return {
    tournament: toTournamentSummary(t, { includePendingCount: isTd }),
    registrations: visible.map(toPublicRegistration),
  };
}
