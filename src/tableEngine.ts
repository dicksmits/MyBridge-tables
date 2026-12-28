// tableEngine.ts
import type { Seat, TablePhase, TrickCard } from "./protocol";

export const SEATS: Seat[] = ["N", "O", "Z", "W"];
export const SUITS = ["♣", "♦", "♥", "♠"] as const;
export type Suit = (typeof SUITS)[number];
export type Strain = Suit | "SA";

const STRAIN_ORDER: Record<Strain, number> = {
  "♣": 0,
  "♦": 1,
  "♥": 2,
  "♠": 3,
  SA: 4,
};

const RANK_ORDER: Record<string, number> = {
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
  "10": 10,
  B: 11,
  V: 12,
  H: 13,
  A: 14,
};

export interface AuctionEntry {
  seat: Seat;
  call: string;
  alert?: boolean;
  alertText?: string;
  explanation?: string;
}

export interface EngineState {
  phase: TablePhase;
  boardNo: number;
  dealer: Seat;
  declarer: Seat | null;
  dummySeat: Seat | null;
  dummyRevealed: boolean;
  turn: Seat | null;
  contract: {
    level: number;
    strain: Strain;
    doubled: 0 | 1 | 2; // 0 = geen, 1 = doublet, 2 = redoublet
    by: Seat;
  } | null;
  auction: AuctionEntry[];
  hands: Record<Seat, string[]>;
  trick: TrickCard[];
  tricksWon: { NS: number; EW: number };
}

export type EngineResult =
  | { ok: true; state: EngineState; events: Array<{ eventType: string; payload: Record<string, unknown> }> }
  | { ok: false; code: "WRONG_PHASE" | "NOT_YOUR_TURN" | "ILLEGAL_CARD"; message: string };

export function nextSeat(seat: Seat): Seat {
  return SEATS[(SEATS.indexOf(seat) + 1) % 4];
}

export function partnerSeat(seat: Seat): Seat {
  return SEATS[(SEATS.indexOf(seat) + 2) % 4];
}

export function sideOf(seat: Seat): "NS" | "EW" {
  return seat === "N" || seat === "Z" ? "NS" : "EW";
}

function parseContractCall(call: string): { level: number; strain: Strain } | null {
  const m = call.trim().match(/^([1-7])(♣|♦|♥|♠|SA)$/i);
  if (!m) return null;
  const level = Number(m[1]);
  const rawStrain = m[2].toUpperCase() === "SA" ? "SA" : (m[2] as Suit);
  return { level, strain: rawStrain };
}

function callRank(level: number, strain: Strain): number {
  return level * 10 + STRAIN_ORDER[strain];
}

export function isPass(call: string): boolean {
  return call.trim().toLowerCase() === "pas";
}

export function isDouble(call: string): boolean {
  const c = call.trim().toLowerCase();
  return c === "dbl" || c === "x" || c === "k";
}

export function isRedouble(call: string): boolean {
  const c = call.trim().toLowerCase();
  return c === "rdbl" || c === "xx" || c === "rd";
}

function lastContractCall(auction: AuctionEntry[]): { seat: Seat; level: number; strain: Strain; doubled: 0 | 1 | 2 } | null {
  let result: { seat: Seat; level: number; strain: Strain; doubled: 0 | 1 | 2 } | null = null;
  for (const entry of auction) {
    const parsed = parseContractCall(entry.call);
    if (parsed) {
      result = { seat: entry.seat, level: parsed.level, strain: parsed.strain, doubled: 0 };
    } else if (result && isDouble(entry.call)) {
      result.doubled = 1;
    } else if (result && isRedouble(entry.call)) {
      result.doubled = 2;
    }
  }
  return result;
}

function determineDeclarer(auction: AuctionEntry[], winningSide: "NS" | "EW", strain: Strain): Seat {
  for (const entry of auction) {
    if (sideOf(entry.seat) !== winningSide) continue;
    const parsed = parseContractCall(entry.call);
    if (parsed && parsed.strain === strain) {
      return entry.seat;
    }
  }
  return winningSide === "NS" ? "N" : "O";
}

export function applyBid(
  state: EngineState,
  seat: Seat,
  rawCall: string,
  alert?: boolean,
  alertText?: string
): EngineResult {
  if (state.phase !== "BIDDING") {
    return { ok: false, code: "WRONG_PHASE", message: "Geen biedfase actief" };
  }
  if (state.turn !== seat) {
    return { ok: false, code: "NOT_YOUR_TURN", message: `Niet aan de beurt (${state.turn})` };
  }

  const call = rawCall.trim();
  const prev = lastContractCall(state.auction);

  // Valideer het bod
  if (isPass(call)) {
    // altijd toegestaan
  } else if (isDouble(call)) {
    if (!prev || sideOf(prev.seat) === sideOf(seat) || prev.doubled !== 0) {
      return { ok: false, code: "ILLEGAL_CARD", message: "Ongeldig doublet" };
    }
  } else if (isRedouble(call)) {
    if (!prev || sideOf(prev.seat) !== sideOf(seat) || prev.doubled !== 1) {
      return { ok: false, code: "ILLEGAL_CARD", message: "Ongeldig redoublet" };
    }
  } else {
    const parsed = parseContractCall(call);
    if (!parsed) {
      return { ok: false, code: "ILLEGAL_CARD", message: `Ongeldig bod: ${call}` };
    }
    if (prev && callRank(parsed.level, parsed.strain) <= callRank(prev.level, prev.strain)) {
      return { ok: false, code: "ILLEGAL_CARD", message: "Bod moet hoger zijn dan het vorige bod" };
    }
  }

  const nextState: EngineState = structuredClone(state);
  const entry: AuctionEntry = {
    seat,
    call: isPass(call) ? "Pas" : call,
    ...(alert === true ? { alert: true } : {}),
    ...(alert === true && alertText ? { alertText } : {}),
  };
  nextState.auction.push(entry);

  const events: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const a = nextState.auction;

  // 1) Eerste biedronde: 4x Pas -> rondgepast
  const passedOut = a.length === 4 && a.every((b) => isPass(b.call));
  // 2) Na minstens één bod: 3x Pas -> contract rond
  const hasBid = a.some((b) => !isPass(b.call));
  const threePassesAfterBid = hasBid && a.length >= 4 && a.slice(-3).every((b) => isPass(b.call));

  if (passedOut) {
    nextState.phase = "BOARD_FINISHED";
    nextState.turn = null;
    nextState.contract = null;
    events.push({
      eventType: "bid_made",
      payload: { seat, call: "Pas", alert: Boolean(alert), phase: nextState.phase, declarer: null, nextTurn: null },
    });
    events.push({
      eventType: "board_finished",
      payload: { boardNo: nextState.boardNo, passedOut: true, tricksWon: nextState.tricksWon },
    });
    return { ok: true, state: nextState, events };
  }

  if (threePassesAfterBid) {
    const final = lastContractCall(a)!;
    const winningSide = sideOf(final.seat);
    const declarer = determineDeclarer(a, winningSide, final.strain);
    nextState.contract = {
      level: final.level,
      strain: final.strain,
      doubled: final.doubled,
      by: declarer,
    };
    nextState.declarer = declarer;
    nextState.dummySeat = partnerSeat(declarer);
    nextState.phase = "OPENING_LEAD";
    nextState.turn = nextSeat(declarer);

    events.push({
      eventType: "bid_made",
      payload: {
        seat,
        call: "Pas",
        alert: Boolean(alert),
        phase: nextState.phase,
        declarer: nextState.declarer,
        nextTurn: nextState.turn,
      },
    });
    return { ok: true, state: nextState, events };
  }

  nextState.turn = nextSeat(seat);
  events.push({
    eventType: "bid_made",
    payload: {
      seat,
      call: isPass(call) ? "Pas" : call,
      alert: Boolean(alert),
      phase: nextState.phase,
      declarer: nextState.declarer,
      nextTurn: nextState.turn,
    },
  });
  return { ok: true, state: nextState, events };
}

function cardSuit(card: string): Suit {
  return card[0] as Suit;
}

function cardRank(card: string): number {
  return RANK_ORDER[card.slice(1)] ?? 0;
}

function determineTrickWinner(trick: TrickCard[], trump: Strain): Seat {
  const leadSuit = cardSuit(trick[0].card);
  let best = trick[0];

  for (let i = 1; i < trick.length; i++) {
    const cur = trick[i];
    const curSuit = cardSuit(cur.card);
    const bestSuit = cardSuit(best.card);

    if (trump !== "SA" && curSuit === trump && bestSuit !== trump) {
      best = cur;
    } else if (curSuit === bestSuit && cardRank(cur.card) > cardRank(best.card)) {
      best = cur;
    }
  }
  return best.seat;
}

export function applyPlay(state: EngineState, card: string): EngineResult {
  if (state.phase !== "OPENING_LEAD" && state.phase !== "PLAYING") {
    return { ok: false, code: "WRONG_PHASE", message: "Geen speelfase actief" };
  }
  if (!state.turn) {
    return { ok: false, code: "NOT_YOUR_TURN", message: "Geen actieve speler" };
  }

  const nextState: EngineState = structuredClone(state);
  const activeSeat = nextState.turn!;
  const hand = nextState.hands[activeSeat];
  const idx = hand.indexOf(card);
  if (idx === -1) {
    return { ok: false, code: "ILLEGAL_CARD", message: "Kaart niet in hand" };
  }

  // Kleur bekennen
  if (nextState.trick.length > 0) {
    const leadSuit = cardSuit(nextState.trick[0].card);
    if (cardSuit(card) !== leadSuit && hand.some((c) => cardSuit(c) === leadSuit)) {
      return { ok: false, code: "ILLEGAL_CARD", message: `Je moet kleur bekennen (${leadSuit})` };
    }
  }

  hand.splice(idx, 1);
  nextState.trick.push({ seat: activeSeat, card });

  const wasOpeningLead = nextState.phase === "OPENING_LEAD";
  nextState.phase = "PLAYING";

  const events: Array<{ eventType: string; payload: Record<string, unknown> }> = [
    {
      eventType: "card_played",
      payload: { seat: activeSeat, card, trickLen: nextState.trick.length },
    },
  ];

  if (wasOpeningLead && nextState.dummySeat && !nextState.dummyRevealed) {
    nextState.dummyRevealed = true;
    events.push({
      eventType: "dummy_shown",
      payload: { dummySeat: nextState.dummySeat, cards: nextState.hands[nextState.dummySeat] },
    });
  }

  if (nextState.trick.length === 4) {
    const trump = nextState.contract?.strain ?? "SA";
    const winner = determineTrickWinner(nextState.trick, trump);
    if (sideOf(winner) === "NS") nextState.tricksWon.NS += 1;
    else nextState.tricksWon.EW += 1;

    events.push({
      eventType: "trick_won",
      payload: { winner, tricksWon: nextState.tricksWon },
    });
    nextState.trick = [];

    const totalTricks = nextState.tricksWon.NS + nextState.tricksWon.EW;
    if (totalTricks >= 13) {
      nextState.phase = "BOARD_FINISHED";
      nextState.turn = null;
      events.push({
        eventType: "board_finished",
        payload: { boardNo: nextState.boardNo, passedOut: false, tricksWon: nextState.tricksWon },
      });
    } else {
      nextState.turn = winner;
    }
  } else {
    nextState.turn = nextSeat(activeSeat);
  }

  return { ok: true, state: nextState, events };
}