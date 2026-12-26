import { DurableObject } from "cloudflare:workers";
import type { TournamentStatus } from "./tournamentObject";

export interface RegistryEnv {
  REGISTRY_OBJECT: DurableObjectNamespace<RegistryObject>;
  ADMIN_KEY?: string;
}

export interface TournamentSummary {
  tournamentId: string;
  title: string;
  status: TournamentStatus;
  currentRound: number;
  totalRounds: number;
  ownerTdId?: string;
  updatedAt: number;
}

interface RegistryState {
  tournaments: Record<string, TournamentSummary>;
}

const REGISTRY_STORAGE_KEY = "registry:state";

export class RegistryObject extends DurableObject<RegistryEnv> {
  private authorizeAdmin(request: Request): boolean {
    const adminKey = this.env.ADMIN_KEY;
    const provided = request.headers.get("X-Admin-Key");
    return Boolean(adminKey && provided === adminKey);
  }

  private async loadState(): Promise<RegistryState> {
    const stored = await this.ctx.storage.get<RegistryState>(REGISTRY_STORAGE_KEY);
    if (stored) return stored;
    const initial: RegistryState = { tournaments: {} };
    await this.ctx.storage.put(REGISTRY_STORAGE_KEY, initial);
    return initial;
  }

  private async saveState(state: RegistryState): Promise<void> {
    await this.ctx.storage.put(REGISTRY_STORAGE_KEY, state);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (!this.authorizeAdmin(request)) {
      return new Response("Niet geautoriseerd", { status: 401 });
    }

    if (url.pathname === "/tournaments" && request.method === "GET") {
      const includeFinished = url.searchParams.get("includeFinished") === "1";
      const state = await this.loadState();
      const items = Object.values(state.tournaments)
        .filter((t) => includeFinished || t.status !== "finished")
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return Response.json({ tournaments: items });
    }

    if (url.pathname === "/upsert" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as Partial<TournamentSummary>;
      if (!body.tournamentId) {
        return new Response("tournamentId is verplicht", { status: 400 });
      }
      const state = await this.loadState();
      const existing = state.tournaments[body.tournamentId];
      const next: TournamentSummary = {
        tournamentId: body.tournamentId,
        title: body.title ?? existing?.title ?? "MyBridge Toernooi",
        status: body.status ?? existing?.status ?? "active",
        currentRound: body.currentRound ?? existing?.currentRound ?? 1,
        totalRounds: body.totalRounds ?? existing?.totalRounds ?? 1,
      ownerTdId: body.ownerTdId ?? existing?.ownerTdId,
        updatedAt: Date.now(),
      };
      state.tournaments[body.tournamentId] = next;
      await this.saveState(state);
      return Response.json({ ok: true, tournament: next });
    }

    if (url.pathname === "/tables/open" && request.method === "GET") {
      const openTables =
        (await this.ctx.storage.get<Record<string, any>>("open_tables")) ?? {};
      const items = Object.values(openTables)
        .filter((t) => t && t.isOpen !== false)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      return Response.json({ ok: true, tables: items });
    }

    if (url.pathname === "/tables/open/upsert" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        tableId?: string;
        title?: string;
        isOpen?: boolean;
        boardNo?: number;
        seats?: Record<string, { name?: string; isRobot?: boolean; occupied?: boolean }>;
      } | null;
      if (!body?.tableId) {
        return new Response("tableId is verplicht", { status: 400 });
      }
      const openTables =
        (await this.ctx.storage.get<Record<string, any>>("open_tables")) ?? {};
      if (body.isOpen === false) {
        delete openTables[body.tableId];
        await this.ctx.storage.put("open_tables", openTables);
        return Response.json({ ok: true, removed: true, tableId: body.tableId });
      }
      const existing = openTables[body.tableId];
      const next = {
        tableId: body.tableId,
        title: body.title ?? existing?.title ?? "Open Tafel",
        isOpen: true,
        boardNo: body.boardNo ?? existing?.boardNo ?? 1,
        seats: body.seats ?? existing?.seats ?? {},
        updatedAt: Date.now(),
      };
      openTables[body.tableId] = next;
      await this.ctx.storage.put("open_tables", openTables);
      return Response.json({ ok: true, table: next });
    }

    if (url.pathname === "/challenges/board/get-or-create" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        boardNo?: number;
        board?: Record<string, any>;
      } | null;
      if (!body?.challengeId || !body.boardNo || !body.board) {
        return new Response("challengeId, boardNo en board zijn verplicht", { status: 400 });
      }
      const key = `${body.challengeId}:${body.boardNo}`;
      const boards =
        (await this.ctx.storage.get<Record<string, any>>("challenge_boards")) ?? {};
      if (boards[key]) {
        return Response.json({ ok: true, created: false, board: boards[key] });
      }
      boards[key] = body.board;
      await this.ctx.storage.put("challenge_boards", boards);
      return Response.json({ ok: true, created: true, board: body.board });
    }

    if (url.pathname === "/challenges/submit" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        boardNo?: number;
        entry?: {
          playerId: string;
          submittedAt: string;
          contract: string | null;
          declarer: string | null;
          doubled?: "X" | "XX";
          tricksWon: { NS: number; EW: number };
          scoreNS: number;
          source: "tricks" | "claim";
        };
      } | null;
      if (!body?.challengeId || !body.boardNo || !body.entry?.playerId) {
        return new Response("challengeId, boardNo en entry.playerId zijn verplicht", { status: 400 });
      }
      const key = `${body.challengeId}:${body.boardNo}`;
      const all =
        (await this.ctx.storage.get<Record<string, Record<string, any>>>("challenge_submissions")) ?? {};
      const boardEntries = all[key] ?? {};
      if (boardEntries[body.entry.playerId]) {
        return Response.json({
          ok: true,
          duplicate: true,
          entry: boardEntries[body.entry.playerId],
        });
      }
      boardEntries[body.entry.playerId] = body.entry;
      all[key] = boardEntries;
      await this.ctx.storage.put("challenge_submissions", all);
      return Response.json({
        ok: true,
        duplicate: false,
        entry: body.entry,
      });
    }

    if (url.pathname === "/challenges/standings" && request.method === "GET") {
      const challengeId = url.searchParams.get("challengeId");
      const boardNo = url.searchParams.get("boardNo");
      if (!challengeId || !boardNo) {
        return new Response("challengeId en boardNo zijn verplicht", { status: 400 });
      }
      const key = `${challengeId}:${boardNo}`;
      const all =
        (await this.ctx.storage.get<Record<string, Record<string, any>>>("challenge_submissions")) ?? {};
      const entries = Object.values(all[key] ?? {}).sort(
        (a, b) => (b.scoreNS ?? 0) - (a.scoreNS ?? 0)
      );
      return Response.json({ ok: true, challengeId, boardNo: Number(boardNo), entries });
    }

    return new Response("Niet gevonden", { status: 404 });
  }
}