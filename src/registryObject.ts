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

    return new Response("Niet gevonden", { status: 404 });
  }
}