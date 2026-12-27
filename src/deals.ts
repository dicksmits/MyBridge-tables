import { dealHandsWithAudit, type DealAudit } from "./shuffle";

export type Seat = "N" | "E" | "S" | "W";
export type LocalSeat = "O" | "Z";
export type Vulnerability = "none" | "NS" | "EW" | "all";
export type Suit = "S" | "H" | "D" | "C";

export interface TournamentBoard {
  boardNo: number;
  dealer: Seat;
  vulnerable: Vulnerability;
  deal: string; // PBN Deal-formaat: "N:AKQ2.T98.765.432 ..."
  audit?: Pick<DealAudit, "algorithm" | "verificationHash" | "timestamp">;
  dd?: {
    optimumResultTable?: Record<string, number>;
    optimumScore?: string;
    computedAt: number;
    engine?: string;
  };
  createdAt: number;
}

const SUITS: Suit[] = ["S", "H", "D", "C"];
const RANKS = ["A", "K", "Q", "J", "T", "9", "8", "7", "6", "5", "4", "3", "2"] as const;
const SEAT_ORDER: Seat[] = ["N", "E", "S", "W"];

const VUL_CYCLE: Vulnerability[] = [
  "none", "NS", "EW", "all",
  "NS", "EW", "all", "none",
  "EW", "all", "none", "NS",
  "all", "none", "NS", "EW",
];

export function getDealerForBoard(boardNo: number): Seat {
  return SEAT_ORDER[(boardNo - 1) % 4];
}

export function getVulnerabilityForBoard(boardNo: number): Vulnerability {
  return VUL_CYCLE[(boardNo - 1) % 16];
}

export function pbnVulnerability(vul: Vulnerability): string {
  switch (vul) {
    case "none": return "None";
    case "NS": return "NS";
    case "EW": return "EW";
    case "all": return "All";
  }
}

export function pbnDealer(dealer: Seat | LocalSeat): Seat {
  if (dealer === "O") return "E";
  if (dealer === "Z") return "S";
  return dealer;
}

const PBN_RANK_MAP: Record<string, string> = {
  "10": "T",
  "0": "T",
  "H": "K",
  "V": "Q",
  "B": "J",
};

function toPbnRank(rank: string): string {
  const upper = rank.toUpperCase();
  return PBN_RANK_MAP[upper] ?? upper;
}

function parseCard(card: string): { suit: Suit; rank: string } | null {
  if (card.length < 2) return null;
  const first = card[0].toUpperCase();
  const last = card[card.length - 1].toUpperCase();

  // Ondersteun zowel "SA"/"♠A" als "AS"/"A♠"
  const suitMap: Record<string, Suit> = {
    S: "S", "♠": "S",
    H: "H", "♥": "H",
    D: "D", "♦": "D",
    C: "C", "♣": "C",
  };

  if (suitMap[first]) return { suit: suitMap[first], rank: toPbnRank(last) };
  if (suitMap[last]) return { suit: suitMap[last], rank: toPbnRank(first) };
  return null;
}

function formatHandPbn(cards: string[]): string {
  const bySuit: Record<Suit, string[]> = { S: [], H: [], D: [], C: [] };
  for (const card of cards) {
    const parsed = parseCard(card);
    if (!parsed) continue;
    bySuit[parsed.suit].push(parsed.rank);
  }
  for (const suit of SUITS) {
    bySuit[suit].sort(
      (a, b) =>
        RANKS.indexOf(a as (typeof RANKS)[number]) -
        RANKS.indexOf(b as (typeof RANKS)[number])
    );
  }
  return SUITS.map((s) => bySuit[s].join("")).join(".");
}

export function generateBoard(boardNo: number): TournamentBoard {
  const { hands, audit } = dealHandsWithAudit();
  const h = hands as Record<string, string[]>;

  const deal = [
    formatHandPbn(h.N ?? h.north ?? []),
    formatHandPbn(h.E ?? h.O ?? h.east ?? []),
    formatHandPbn(h.S ?? h.Z ?? h.south ?? []),
    formatHandPbn(h.W ?? h.west ?? []),
  ].join(" ");

  return {
    boardNo,
    dealer: pbnDealer(getDealerForBoard(boardNo)),
    vulnerable: getVulnerabilityForBoard(boardNo),
    deal: `N:${deal}`,
    audit: {
      algorithm: audit.algorithm,
      verificationHash: audit.verificationHash,
      timestamp: audit.timestamp,
    },
    createdAt: Date.now(),
  };
}

function normalizePbnDeal(deal: string): string {
  const parts = deal.split(":");
  if (parts.length !== 2) return deal;
  const seat = parts[0];
  const hands = parts[1].replace(/[BVH0]/g, (ch) => {
    if (ch === "B") return "J";
    if (ch === "V") return "Q";
    if (ch === "H") return "K";
    return "T";
  });
  return `${seat}:${hands}`;
}

export function formatBoardsToPbn(
  eventTitle: string,
  boards: TournamentBoard[],
  extraTags?: Record<number, Record<string, string>>
): string {
  const blocks: string[] = [];
  for (const board of [...boards].sort((a, b) => a.boardNo - b.boardNo)) {
    const lines: string[] = [
      `[Event "${eventTitle.replace(/"/g, "'")}"]`,
      `[Board "${board.boardNo}"]`,
      `[Dealer "${pbnDealer(board.dealer)}"]`,
      `[Vulnerable "${pbnVulnerability(board.vulnerable)}"]`,
      `[Deal "${normalizePbnDeal(board.deal)}"]`,
    ];

    if (extraTags?.[board.boardNo]) {
      for (const [key, value] of Object.entries(extraTags[board.boardNo])) {
        lines.push(`[${key} "${String(value).replace(/"/g, "'")}"]`);
      }
    }

    if (board.dd?.optimumScore) {
      lines.push(`[OptimumScore "${board.dd.optimumScore}"]`);
    }
    if (board.dd?.optimumResultTable) {
      lines.push(`[OptimumResultTable "Declarer;Denomination;Result"]`);
      const seats = ["N", "E", "S", "W"];
      const denoms = ["NT", "S", "H", "D", "C"];
      for (const [k, v] of Object.entries(board.dd.optimumResultTable)) {
        let declarer = "";
        let denom = "";
        if (k.includes("_")) {
          const parts = k.split("_");
          declarer = parts[0] ?? "";
          denom = parts[1] ?? "";
        } else {
          declarer = seats.find((seat) => k.startsWith(seat)) ?? "";
          const rest = declarer ? k.slice(declarer.length) : "";
          denom = denoms.includes(rest) ? rest : "";
        }
        if (declarer && denom) {
          lines.push(`${declarer} ${denom} ${v}`);
        }
      }
    }

    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n") + (blocks.length > 0 ? "\n" : "");
}
