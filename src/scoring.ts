import type { Seat, Vulnerability } from "./protocol";

const VULN_CYCLE: Vulnerability[] = [
  "none", "NS", "EW", "both",
  "NS", "EW", "both", "none",
  "EW", "both", "none", "NS",
  "both", "none", "NS", "EW",
];

export function vulnerabilityForBoard(boardNo: number): Vulnerability {
  if (!Number.isFinite(boardNo) || boardNo <= 0) return "none";
  return VULN_CYCLE[(boardNo - 1) % 16];
}

export function isSeatVulnerable(seat: Seat, vulnerable: Vulnerability): boolean {
  if (vulnerable === "both") return true;
  if (vulnerable === "none") return false;
  const isNS = seat === "N" || seat === "Z";
  return vulnerable === "NS" ? isNS : !isNS;
}

export interface ScoreInput {
  contract: string | null; // bijv. "4♠", "3SA", of null (rondpas)
  declarer: Seat | null;
  doubled?: "X" | "XX";
  tricksWon: { NS: number; EW: number };
  vulnerable: Vulnerability;
}

export function calculateBoardScoreNS(input: ScoreInput): number {
  const { contract, declarer, doubled, tricksWon, vulnerable } = input;
  if (!contract || !declarer) return 0;

  const match = contract.trim().toUpperCase().match(/^([1-7])\s*(♠|♥|♦|♣|SA|NT|S|H|D|C)$/);
  if (!match) return 0;

  const level = Number(match[1]);
  const rawSuit = match[2];
  const isNT = rawSuit === "SA" || rawSuit === "NT";
  const isMajor = rawSuit === "♠" || rawSuit === "♥" || rawSuit === "S" || rawSuit === "H";
  const isMinor = rawSuit === "♦" || rawSuit === "♣" || rawSuit === "D" || rawSuit === "C";

  const declarerIsNS = declarer === "N" || declarer === "Z";
  const tricks = declarerIsNS ? tricksWon.NS : tricksWon.EW;
  const needed = 6 + level;
  const vuln = isSeatVulnerable(declarer, vulnerable);
  const diff = tricks - needed;

  let declarerScore = 0;

  if (diff < 0) {
    const down = -diff;
    if (!doubled) {
      declarerScore = -(down * (vuln ? 100 : 50));
    } else {
      const mult = doubled === "XX" ? 2 : 1;
      let penalty = 0;
      if (vuln) {
        penalty = down === 1 ? 200 : 200 + (down - 1) * 300;
      } else {
        if (down === 1) penalty = 100;
        else if (down <= 3) penalty = 100 + (down - 1) * 200;
        else penalty = 500 + (down - 3) * 300;
      }
      declarerScore = -(penalty * mult);
    }
  } else {
    // Basispunten voor de geboden slagen
    const baseTrickValue = isMinor ? 20 : 30;
    let trickPoints = isNT ? 40 + (level - 1) * 30 : level * baseTrickValue;
    if (doubled === "X") trickPoints *= 2;
    if (doubled === "XX") trickPoints *= 4;

    declarerScore += trickPoints;

    // Deelscore- of manchebonus
    if (trickPoints >= 100) {
      declarerScore += vuln ? 500 : 300;
    } else {
      declarerScore += 50;
    }

    // Slembonus
    if (level === 6) declarerScore += vuln ? 750 : 500;
    if (level === 7) declarerScore += vuln ? 1500 : 1000;

    // Insult-bonus (gemaakt gecontreerd / gerecontreerd)
    if (doubled === "X") declarerScore += 50;
    if (doubled === "XX") declarerScore += 100;

    // Overslagen
    if (diff > 0) {
      if (!doubled) {
        declarerScore += diff * (isMinor ? 20 : 30);
      } else if (doubled === "X") {
        declarerScore += diff * (vuln ? 200 : 100);
      } else {
        declarerScore += diff * (vuln ? 400 : 200);
      }
    }
  }

  return declarerIsNS ? declarerScore : -declarerScore;
}