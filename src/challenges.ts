import { generateBoard, type Seat as DealSeat, type TournamentBoard, type Vulnerability as DealVulnerability } from "./deals";
import { calculateBoardScoreNS, type ScoreInput } from "./scoring";

export type LocalSeat = "N" | "O" | "Z" | "W";

export interface ChallengeBoardPayload {
  challengeId: string;
  boardNo: number;
  dealer: LocalSeat;
  vulnerable: "none" | "NS" | "EW" | "both";
  hands: Record<LocalSeat, string[]>;
  verificationHash: string;
}

export interface ChallengeSubmitRequest {
  playerId: string;
  reqId?: string;
  verificationHash: string;
  contract: string | null;
  declarer: LocalSeat | null;
  doubled?: "X" | "XX";
  tricksWon: { NS: number; EW: number };
  source?: "tricks" | "claim";
}

export interface ChallengeStandingEntry {
  playerId: string;
  submittedAt: string;
  contract: string | null;
  declarer: LocalSeat | null;
  doubled?: "X" | "XX";
  tricksWon: { NS: number; EW: number };
  scoreNS: number;
  source: "tricks" | "claim";
}

function mapSeatToLocal(seat: DealSeat): LocalSeat {
  if (seat === "E") return "O";
  if (seat === "S") return "Z";
  return seat;
}

function mapVulToProtocol(vul: DealVulnerability): "none" | "NS" | "EW" | "both" {
  if (vul === "all") return "both";
  return vul;
}

function normalizeHands(board: TournamentBoard): Record<LocalSeat, string[]> {
  const empty: Record<LocalSeat, string[]> = { N: [], O: [], Z: [], W: [] };
  const dealStr = board.deal?.trim();
  if (!dealStr) return empty;

  const colonIdx = dealStr.indexOf(":");
  if (colonIdx === -1) return empty;

  const firstSeat = dealStr.slice(0, colonIdx).trim() as DealSeat;
  const handsPart = dealStr.slice(colonIdx + 1).trim();
  const seatOrder: DealSeat[] = ["N", "E", "S", "W"];
  const startIdx = seatOrder.indexOf(firstSeat);
  if (startIdx === -1) return empty;

  const suits = ["S", "H", "D", "C"] as const;
  const handTokens = handsPart.split(/\s+/);
  const result: Record<LocalSeat, string[]> = { N: [], O: [], Z: [], W: [] };

  for (let i = 0; i < 4 && i < handTokens.length; i++) {
    const dealSeat = seatOrder[(startIdx + i) % 4];
    const localSeat = mapSeatToLocal(dealSeat);
    const suitParts = handTokens[i].split(".");
    const cards: string[] = [];
    for (let sIdx = 0; sIdx < 4 && sIdx < suitParts.length; sIdx++) {
      const suit = suits[sIdx];
      for (const rank of suitParts[sIdx]) {
        cards.push(`${suit}${rank}`);
      }
    }
    result[localSeat] = cards;
  }

  return result;
}

export async function computeBoardVerificationHash(
  challengeId: string,
  boardNo: number,
  dealer: LocalSeat,
  vulnerable: "none" | "NS" | "EW" | "both",
  hands: Record<LocalSeat, string[]>
): Promise<string> {
  const canonical = JSON.stringify({
    challengeId,
    boardNo,
    dealer,
    vulnerable,
    hands: {
      N: [...hands.N].sort(),
      O: [...hands.O].sort(),
      Z: [...hands.Z].sort(),
      W: [...hands.W].sort(),
    },
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function buildChallengeBoard(
  challengeId: string,
  boardNo: number
): Promise<ChallengeBoardPayload> {
  const board = generateBoard(boardNo);
  const dealer = mapSeatToLocal(board.dealer);
  const vulnerable = mapVulToProtocol(board.vulnerable);
  const hands = normalizeHands(board);
  const verificationHash = await computeBoardVerificationHash(
    challengeId,
    boardNo,
    dealer,
    vulnerable,
    hands
  );

  return {
    challengeId,
    boardNo,
    dealer,
    vulnerable,
    hands,
    verificationHash,
  };
}

export function verifyAndScoreChallengeSubmission(
  board: ChallengeBoardPayload,
  input: ChallengeSubmitRequest
): { ok: true; scoreNS: number; hashValid: boolean } | { ok: false; error: string } {
  const hashValid = input.verificationHash === board.verificationHash;
  if (!hashValid) {
    return { ok: false, error: "INVALID_BOARD_HASH" };
  }

  const scoreInput: ScoreInput = {
    contract: input.contract,
    declarer: input.declarer,
    doubled: input.doubled,
    tricksWon: input.tricksWon,
    vulnerable: board.vulnerable,
  };

  const scoreNS = calculateBoardScoreNS(scoreInput);
  return { ok: true, scoreNS, hashValid: true };
}
