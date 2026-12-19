import { DurableObject } from "cloudflare:workers";
import type {
  ClientMessage,
  Role,
  Seat,
  SeatInfo,
  ServerMessage,
  StoredEvent,
  TablePhase,
  TrickCard,
} from "./protocol";

export interface Env {
  TABLE_OBJECT: DurableObjectNamespace<TableObject>;
  ADMIN_KEY?: string;
}

const ALLOWED_ORIGINS = [
  "https://aistudio.google.com",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
  // Voeg hier je echte MyBridge-domein / GitHub Pages toe, bijv.:
  // "https://<jouw-gebruikersnaam>.github.io",
];

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return true; // Nodig voor Node-testscripts / curl
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) return true;
  return false;
}

const SEATS: Seat[] = ["N", "O", "Z", "W"];
const MAX_STORED_EVENTS = 100;

interface TableState {
  tableId: string;
  tokens: Record<TokenRole, string>;
  phase: TablePhase;
  boardNo: number;
  dealer: Seat;
  declarer: Seat | null;
  dummySeat: Seat | null;
  dummyRevealed: boolean;
  turn: Seat | null;
  auction: Array<{ seat: Seat; call: string; alert?: boolean }>;
  hands: Record<Seat, string[]>;
  trick: TrickCard[];
  tricksWon: { NS: number; EW: number };
  seats: Record<Seat, { name?: string; isRobot: boolean }>;
  seq: number;
  events: StoredEvent[];
}

interface SocketAttachment {
  role: Role | null;
  name?: string;
}

const INITIAL_HANDS: Record<Seat, string[]> = {
  N: ["♠A", "♠H", "♠2", "♥A", "♥B", "♦H", "♦3", "♣V", "♣9", "♣4", "♣3", "♣2", "♦2"],
  O: ["♠V", "♠8", "♠5", "♥H", "♥V", "♥4", "♦A", "♦B", "♦8", "♣A", "♣H", "♣7", "♣5"],
  Z: ["♠B", "♠9", "♠4", "♥9", "♥8", "♥5", "♦V", "♦9", "♦7", "♦6", "♣B", "♣8", "♣6"],
  W: ["♠10", "♠7", "♠6", "♠3", "♥10", "♥7", "♥6", "♥3", "♥2", "♦10", "♦5", "♦4", "♣10"],
};

function nextSeat(seat: Seat): Seat {
  return SEATS[(SEATS.indexOf(seat) + 1) % 4];
}

function partnerSeat(seat: Seat): Seat {
  return SEATS[(SEATS.indexOf(seat) + 2) % 4];
}

type TokenRole = Role; // "N" | "O" | "Z" | "W" | "spec"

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

function defaultState(tableId = "demo-table", tokens?: Record<TokenRole, string>): TableState {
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
    auction: [],
    hands: structuredClone(INITIAL_HANDS),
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
  };
}

export class TableObject extends DurableObject<Env> {
  private async loadState(): Promise<TableState> {
    return (await this.ctx.storage.get<TableState>("state")) ?? defaultState();
  }

  private async saveState(state: TableState): Promise<void> {
    await this.ctx.storage.put("state", state);
  }

  private getConnectedSeats(): Set<Seat> {
    const connected = new Set<Seat>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.role && att.role !== "spec") connected.add(att.role);
    }
    return connected;
  }

  private getSeatInfo(state: TableState): SeatInfo[] {
    const connected = this.getConnectedSeats();
    return SEATS.map((seat) => ({
      seat,
      connected: connected.has(seat),
      name: state.seats[seat].name,
      isRobot: state.seats[seat].isRobot,
    }));
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    ws.send(JSON.stringify(msg));
  }

  private broadcastEvent(state: TableState, eventType: StoredEvent["eventType"], payload: Record<string, unknown>) {
    state.seq += 1;
    const ev: StoredEvent = { seq: state.seq, eventType, payload };
    state.events.push(ev);
    if (state.events.length > MAX_STORED_EVENTS) state.events.shift();

    const msg: ServerMessage = { v: 1, seq: ev.seq, type: "event", eventType, payload };
    for (const client of this.ctx.getWebSockets()) {
      this.send(client, msg);
    }
  }

  private sendSnapshot(ws: WebSocket, state: TableState, role: Role | null) {
    const hand = role && role !== "spec" ? state.hands[role] : [];
    const dummy =
      state.dummyRevealed && state.dummySeat ? state.hands[state.dummySeat] : undefined;

    this.send(ws, {
      v: 1,
      seq: state.seq,
      type: "snapshot",
      boardNo: state.boardNo,
      phase: state.phase,
      dealer: state.dealer,
      declarer: state.declarer,
      dummySeat: state.dummySeat,
      turn: state.turn,
      auction: state.auction,
      trick: state.trick,
      tricksWon: state.tricksWon,
      hand,
      dummy,
    });
  }

  private canActForTurn(role: Role | null, state: TableState): boolean {
    if (!role || role === "spec" || !state.turn) return false;
    if (role === state.turn) return true;
    // Leider speelt ook voor de dummy zodra die open ligt
    if (state.dummyRevealed && state.declarer === role && state.dummySeat === state.turn) {
      return true;
    }
    return false;
  }


  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ping") {
      const state = await this.loadState();
      return Response.json({ table: "demo", seq: state.seq, phase: state.phase, turn: state.turn });
    }

    if (url.pathname === "/reset") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /reset", { status: 405 });
      }
      const adminKey = this.env.ADMIN_KEY;
      const provided = request.headers.get("X-Admin-Key");
      if (!adminKey || provided !== adminKey) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const fresh = defaultState();
      await this.saveState(fresh);
      return Response.json({ ok: true, seq: 0 });
    }

    if (url.pathname === "/init") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /init", { status: 405 });
      }
      const adminKey = this.env.ADMIN_KEY;
      const provided = request.headers.get("X-Admin-Key");
      if (!adminKey || provided !== adminKey) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { tableId?: string };
      const tableId = body.tableId || "demo-table";
      const tokens = generateSeatTokens();
      const fresh = defaultState(tableId, tokens);
      await this.saveState(fresh);
      return Response.json({ ok: true, tableId, tokens });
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
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Niet gevonden", { status: 404 });
  }

  private resolveRoleFromToken(state: TableState, token: string | undefined): Role | null {
    if (!token) return null;
    for (const role of ["N", "O", "Z", "W", "spec"] as const) {
      if (state.tokens[role] === token) return role;
    }
    return null;
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(ws, { v: 1, seq: 0, type: "error", code: "BAD_JSON", message: "Ongeldig JSON-bericht" });
      return;
    }

    const state = await this.loadState();
    const att = (ws.deserializeAttachment() as SocketAttachment | null) ?? { role: null };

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

        if (roleFromToken !== "spec") {
          for (const other of this.ctx.getWebSockets()) {
            if (other === ws) continue;
            const otherAtt = other.deserializeAttachment() as SocketAttachment | null;
            if (otherAtt?.role === roleFromToken) other.close(4001, "REPLACED");
          }
          state.seats[roleFromToken] = { name: msg.clientName ?? state.seats[roleFromToken].name, isRobot: false };
        }
        att.role = roleFromToken;

      att.name = msg.clientName ?? att.name ?? "Speler";
      ws.serializeAttachment(att);

      this.send(ws, {
        v: 1,
        seq: state.seq,
        type: "welcome",
        tableId: state.tableId,
        role: att.role,
        phase: state.phase,
        seats: this.getSeatInfo(state),
      });

      const earliest = state.events[0]?.seq ?? 1;
      if (typeof msg.lastSeq === "number" && msg.lastSeq < state.seq && msg.lastSeq >= earliest - 1) {
        const missed = state.events.filter((e) => e.seq > msg.lastSeq!);
        for (const ev of missed) {
          this.send(ws, { v: 1, seq: ev.seq, type: "event", eventType: ev.eventType, payload: ev.payload });
        }
        this.sendSnapshot(ws, state, att.role);
      } else {
        this.sendSnapshot(ws, state, att.role);
      }

      if (roleFromToken && roleFromToken !== "spec") {
        this.broadcastEvent(state, "seat_changed", { seat: roleFromToken, connected: true, name: att.name });
        await this.saveState(state);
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
        if (otherAtt?.role === msg.seat) other.close(4001, "REPLACED");
      }
      state.seats[msg.seat] = { name: att.name, isRobot: false };
      ws.serializeAttachment(att);
      this.broadcastEvent(state, "seat_changed", { seat: msg.seat, connected: true, name: att.name });
      await this.saveState(state);
      this.sendSnapshot(ws, state, att.role);
      return;
    }

    if (msg.type === "start_mock_board") {
      state.boardNo += 1;
      state.phase = "BIDDING";
      state.dealer = "N";
      state.declarer = null;
      state.dummySeat = null;
      state.dummyRevealed = false;
      state.turn = "N";
      state.auction = [];
      state.hands = structuredClone(INITIAL_HANDS);
      state.trick = [];
      state.tricksWon = { NS: 0, EW: 0 };

      this.broadcastEvent(state, "board_started", { boardNo: state.boardNo, dealer: state.dealer });
      await this.saveState(state);
      for (const client of this.ctx.getWebSockets()) {
        const cAtt = client.deserializeAttachment() as SocketAttachment | null;
        this.sendSnapshot(client, state, cAtt?.role ?? null);
      }
      return;
    }

    if (msg.type === "bid") {
      if (state.phase !== "BIDDING") {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "WRONG_PHASE", message: "Geen biedfase actief", reqId: msg.reqId });
        return;
      }
      if (!this.canActForTurn(att.role, state)) {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "NOT_YOUR_TURN", message: `Niet aan de beurt (${state.turn})`, reqId: msg.reqId });
        return;
      }

      state.auction.push({ seat: state.turn!, call: msg.call, alert: msg.alert });
      const next = nextSeat(state.turn!);

      // Simpele mock-regel: na 1 bod + 3x Pas start het spel met Noord als leider
      const lastFour = state.auction.slice(-4);
      if (
        lastFour.length === 4 &&
        lastFour[0].call !== "Pas" &&
        lastFour.slice(1).every((b) => b.call === "Pas")
      ) {
        state.declarer = lastFour[0].seat;
        state.dummySeat = partnerSeat(state.declarer);
        state.phase = "OPENING_LEAD";
        state.turn = nextSeat(state.declarer);
      } else {
        state.turn = next;
      }

      this.broadcastEvent(state, "bid_made", {
        seat: lastFour[lastFour.length - 1].seat,
        call: msg.call,
        alert: Boolean(msg.alert),
        phase: state.phase,
        declarer: state.declarer,
        nextTurn: state.turn,
      });
      await this.saveState(state);
      return;
    }

    if (msg.type === "play") {
      if (state.phase !== "OPENING_LEAD" && state.phase !== "PLAYING") {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "WRONG_PHASE", message: "Geen speelfase actief", reqId: msg.reqId });
        return;
      }
      if (!this.canActForTurn(att.role, state)) {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "NOT_YOUR_TURN", message: `Niet aan de beurt (${state.turn})`, reqId: msg.reqId });
        return;
      }

      const activeSeat = state.turn!;
      const hand = state.hands[activeSeat];
      const idx = hand.indexOf(msg.card);
      if (idx === -1) {
        this.send(ws, { v: 1, seq: state.seq, type: "error", code: "ILLEGAL_CARD", message: "Kaart niet in hand", reqId: msg.reqId });
        return;
      }

      hand.splice(idx, 1);
      state.trick.push({ seat: activeSeat, card: msg.card });

      const wasOpeningLead = state.phase === "OPENING_LEAD";
      state.phase = "PLAYING";

      this.broadcastEvent(state, "card_played", { seat: activeSeat, card: msg.card, trickLen: state.trick.length });

      if (wasOpeningLead && state.dummySeat && !state.dummyRevealed) {
        state.dummyRevealed = true;
        this.broadcastEvent(state, "dummy_shown", {
          dummySeat: state.dummySeat,
          cards: state.hands[state.dummySeat],
        });
      }

      if (state.trick.length === 4) {
        // Eenvoudige mock-winnaar: eerste kaart in de slag voor de test
        const winner = state.trick[0].seat;
        if (winner === "N" || winner === "Z") state.tricksWon.NS += 1;
        else state.tricksWon.EW += 1;

        this.broadcastEvent(state, "trick_won", {
          winner,
          tricksWon: state.tricksWon,
        });
        state.trick = [];
        state.turn = winner;
      } else {
        state.turn = nextSeat(activeSeat);
      }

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

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    ws.close(code, reason);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/tables" && request.method === "POST") {
      const adminKey = env.ADMIN_KEY;
      const provided = request.headers.get("X-Admin-Key");
      if (!adminKey || provided !== adminKey) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const tableId = crypto.randomUUID();
      const id = env.TABLE_OBJECT.idFromName(tableId);
      const stub = env.TABLE_OBJECT.get(id);
      return stub.fetch(
        new Request("https://internal/init", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Admin-Key": adminKey,
          },
          body: JSON.stringify({ tableId }),
        }),
      );
    }

    const match = url.pathname.match(/^\/tables\/([^/]+)(\/.*)$/);
    const tableId = match ? match[1] : "demo-table";
    const forwardPath = match ? match[2] : url.pathname;

    const id = env.TABLE_OBJECT.idFromName(tableId);
    const stub = env.TABLE_OBJECT.get(id);
    const forwardUrl = new URL(request.url);
    forwardUrl.pathname = forwardPath;
    return stub.fetch(new Request(forwardUrl.toString(), request));
  },
} satisfies ExportedHandler<Env>;
