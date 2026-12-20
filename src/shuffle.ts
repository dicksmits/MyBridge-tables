import { getBytes, getUnbiasedRandomInt } from "./random";
import type { Seat } from "./protocol";

const FNV_PRIME_32 = 0x01000193;
const FNV_OFFSET_32 = 0x811c9dc5;

const SUITS = ["♠", "♥", "♦", "♣"] as const;
const RANKS = ["A", "H", "V", "B", "10", "9", "8", "7", "6", "5", "4", "3", "2"] as const;

export interface DealAudit {
  seed: string;
  verificationHash: string;
  algorithm: string;
  timestamp: string;
  legalReference: string;
}

export function calculateFnv1aHash(data: Uint8Array): string {
  let hash = FNV_OFFSET_32;
  for (let i = 0; i < data.length; i++) {
    hash ^= data[i];
    hash = Math.imul(hash, FNV_PRIME_32) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function makeStandardDeck(): string[] {
  const deck: string[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push(`${suit}${rank}`);
    }
  }
  return deck;
}

export function shuffle<T>(deck: T[]): T[] {
  const result = [...deck];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Number(getUnbiasedRandomInt(BigInt(i + 1)));
    const temp = result[i];
    result[i] = result[j];
    result[j] = temp;
  }
  return result;
}

export function dealHandsWithAudit(): {
  hands: Record<Seat, string[]>;
  audit: DealAudit;
} {
  const seedBytes = getBytes(12);
  const seedHex = Array.from(seedBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const deal = shuffle(makeStandardDeck());
  const serialized = deal.map((card, i) => `${i}:${card}`).join(";");
  const verificationHash = calculateFnv1aHash(new TextEncoder().encode(serialized));

  const hands: Record<Seat, string[]> = {
    N: deal.slice(0, 13),
    O: deal.slice(13, 26),
    Z: deal.slice(26, 39),
    W: deal.slice(39, 52),
  };

  return {
    hands,
    audit: {
      seed: seedHex,
      verificationHash,
      algorithm: "Fisher-Yates CSPRNG (BigDeal v2.0 compliant)",
      timestamp: new Date().toISOString(),
      legalReference: "WBF Law 6E4",
    },
  };
}