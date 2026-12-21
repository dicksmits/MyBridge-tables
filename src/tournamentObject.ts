import { DurableObject } from "cloudflare:workers";
import type { Seat } from "./protocol";

export interface TournamentEnv {
  TABLE_OBJECT: DurableObjectNamespace;
  TOURNAMENT_OBJECT: DurableObjectNamespace<TournamentObject>;
  ADMIN_KEY?: string;
}

export type TournamentStatus = "draft" | "active" | "paused" | "finished";

export interface TableAssignment {
  tableId: string;
  round: number;
  seats: Record<Seat, { pairId?: string; name?: string }>;
  status: "assigned" | "paused" | "completed";
}

export interface ReviewFlag {
  id: string;
  tableId: string;
  round: number;
  boardNo?: number;
  seat?: Seat;
  reason: string;
  createdAt: number;
}

export interface TournamentState {
  tournamentId: string;
  title: string;
  status: TournamentStatus;
  currentRound: number;
  totalRounds: number;
  tables: Record<string, TableAssignment>;
  flags: ReviewFlag[];
  updatedAt: number;
}

const TOURNAMENT_STORAGE_KEY = "tournament:state";

export class TournamentObject extends DurableObject<TournamentEnv> {
  private authorizeAdmin(request: Request): boolean {
    const adminKey = this.env.ADMIN_KEY;
    const provided = request.headers.get("X-Admin-Key");
    return Boolean(adminKey && provided === adminKey);
  }

  private tournamentIdFromCtx(): string {
    return this.ctx.id.name ?? "demo-tournament";
  }

  private async loadState(): Promise<TournamentState> {
    const stored = await this.ctx.storage.get<TournamentState>(TOURNAMENT_STORAGE_KEY);
    if (stored) return stored;
    const initial: TournamentState = {
      tournamentId: this.tournamentIdFromCtx(),
      title: "MyBridge Toernooi",
      status: "draft",
      currentRound: 0,
      totalRounds: 1,
      tables: {},
      flags: [],
      updatedAt: Date.now(),
    };
    await this.ctx.storage.put(TOURNAMENT_STORAGE_KEY, initial);
    return initial;
  }

  private async saveState(state: TournamentState): Promise<void> {
    state.updatedAt = Date.now();
    await this.ctx.storage.put(TOURNAMENT_STORAGE_KEY, state);
  }

  private tableStub(tableId: string) {
    return this.env.TABLE_OBJECT.get(this.env.TABLE_OBJECT.idFromName(tableId));
  }

  private async forwardTableAdmin(
    tableId: string,
    path: "/init" | "/pause" | "/resume" | "/reset" | "/replace-seat",
    body?: Record<string, unknown>
  ): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.env.ADMIN_KEY) headers["X-Admin-Key"] = this.env.ADMIN_KEY;
    return this.tableStub(tableId).fetch(
      new Request(`https://internal${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
      })
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/status" && request.method === "GET") {
      const state = await this.loadState();
      return Response.json({
        tournamentId: state.tournamentId,
        title: state.title,
        status: state.status,
        currentRound: state.currentRound,
        totalRounds: state.totalRounds,
        tableCount: Object.keys(state.tables).length,
        flagCount: state.flags.length,
      });
    }

    if (!this.authorizeAdmin(request)) {
      return new Response("Niet geautoriseerd", { status: 401 });
    }

    if (url.pathname === "/init" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        title?: string;
        totalRounds?: number;
      };
      const state = await this.loadState();
      state.title = body.title ?? state.title;
      state.totalRounds = Math.max(1, body.totalRounds ?? state.totalRounds);
      state.status = "active";
      state.currentRound = Math.max(1, state.currentRound);
      await this.saveState(state);
      return Response.json({ ok: true, tournament: state });
    }

    if (url.pathname === "/tables/assign" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        tableId?: string;
        round?: number;
        seats?: Partial<Record<Seat, { pairId?: string; name?: string }>>;
      };
      const state = await this.loadState();
      const tableId = body.tableId ?? crypto.randomUUID();
      const round = body.round ?? Math.max(1, state.currentRound);

      const initRes = await this.forwardTableAdmin(tableId, "/init", {
        tableId,
        managedByTournament: true,
      });
      if (!initRes.ok) {
        return new Response("Initialiseren van tafel mislukt", { status: 502 });
      }

      const seats: TableAssignment["seats"] = {
        N: body.seats?.N ?? {},
        O: body.seats?.O ?? {},
        Z: body.seats?.Z ?? {},
        W: body.seats?.W ?? {},
      };

      state.tables[tableId] = {
        tableId,
        round,
        seats,
        status: "assigned",
      };
      await this.saveState(state);
      return Response.json({ ok: true, assignment: state.tables[tableId] });
    }

    if (url.pathname === "/pause-all" || url.pathname === "/resume-all") {
      if (request.method !== "POST") {
        return new Response("Methode niet toegestaan", { status: 405 });
      }
      const body = (await request.json().catch(() => ({}))) as { reason?: string };
      const state = await this.loadState();
      const pausing = url.pathname === "/pause-all";
      const targetPath = pausing ? "/pause" : "/resume";

      const results: Array<{ tableId: string; ok: boolean }> = [];
      for (const tableId of Object.keys(state.tables)) {
        const res = await this.forwardTableAdmin(tableId, targetPath, {
          reason: body.reason ?? "Toernooipauze",
        });
        results.push({ tableId, ok: res.ok });
        if (res.ok) {
          state.tables[tableId].status = pausing ? "paused" : "assigned";
        }
      }
      state.status = pausing ? "paused" : "active";
      await this.saveState(state);
      return Response.json({ ok: true, status: state.status, results });
    }

    if (url.pathname === "/flags" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        tableId?: string;
        round?: number;
        boardNo?: number;
        seat?: Seat;
        reason?: string;
      };
      if (!body.tableId || !body.reason) {
        return new Response("tableId en reason zijn verplicht", { status: 400 });
      }
      const state = await this.loadState();
      const flag: ReviewFlag = {
        id: crypto.randomUUID(),
        tableId: body.tableId,
        round: body.round ?? state.currentRound,
        boardNo: body.boardNo,
        seat: body.seat,
        reason: body.reason,
        createdAt: Date.now(),
      };
      state.flags.push(flag);
      await this.saveState(state);
      return Response.json({ ok: true, flag });
    }

    return new Response("Niet gevonden", { status: 404 });
  }
}