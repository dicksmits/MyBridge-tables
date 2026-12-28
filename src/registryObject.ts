import { DurableObject } from "cloudflare:workers";
import type { TournamentStatus } from "./tournamentObject";
import { timingSafeEqual } from "./privacy";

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


function parseChallengeDayUtcMs(
  challengeId: string,
  boardRecord?: { challengeDayUtc?: string; createdAt?: string }
): number | null {
  if (boardRecord?.challengeDayUtc) {
    const ms = Date.parse(`${boardRecord.challengeDayUtc}T00:00:00.000Z`);
    if (Number.isFinite(ms)) return ms;
  }
  if (boardRecord?.createdAt) {
    const ms = Date.parse(boardRecord.createdAt);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
  }
  const match = challengeId.match(/(\d{4}-\d{2}-\d{2})/);
  if (match) {
    const ms = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function getChallengeDayUtc(challengeId: string, nowMs: number): string {
  const match = challengeId.match(/(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  return new Date(nowMs).toISOString().slice(0, 10);
}

async function purgeExpiredChallenges(
  storage: DurableObjectStorage,
  retentionHoursRaw: string | null | undefined,
  nowMs = Date.now()
): Promise<number> {
  const parsed = Number(retentionHoursRaw);
  const retentionHours = Number.isFinite(parsed) && parsed > 0 ? parsed : 72;
  const retentionDays = Math.max(1, Math.floor(retentionHours / 24));

  const nowDate = new Date(nowMs);
  const todayUtcMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate()
  );
  const cutoffUtcMs = todayUtcMs - retentionDays * 24 * 60 * 60 * 1000;

  const boards =
    (await storage.get<Record<string, any>>("challenge_boards")) ?? {};
  const submissions =
    (await storage.get<Record<string, Record<string, any>>>("challenge_submissions")) ?? {};

  const challengeIds = new Set<string>();
  const boardByChallenge = new Map<string, any>();

  for (const [key, board] of Object.entries(boards)) {
    const cid = key.split(":")[0] ?? key;
    challengeIds.add(cid);
    if (!boardByChallenge.has(cid)) boardByChallenge.set(cid, board);
  }
  for (const key of Object.keys(submissions)) {
    const cid = key.split(":")[0] ?? key;
    challengeIds.add(cid);
  }

  const expired = new Set<string>();
  for (const cid of challengeIds) {
    const dayMs = parseChallengeDayUtcMs(cid, boardByChallenge.get(cid));
    // Bij twijfel (null) of precies op de grens: handhaven
    if (dayMs !== null && dayMs < cutoffUtcMs) {
      expired.add(cid);
    }
  }

  if (expired.size === 0) return 0;

  let changedBoards = false;
  for (const key of Object.keys(boards)) {
    const cid = key.split(":")[0] ?? key;
    if (expired.has(cid)) {
      delete boards[key];
      changedBoards = true;
    }
  }

  let changedSubs = false;
  for (const key of Object.keys(submissions)) {
    const cid = key.split(":")[0] ?? key;
    if (expired.has(cid)) {
      delete submissions[key];
      changedSubs = true;
    }
  }

  if (changedBoards) await storage.put("challenge_boards", boards);
  if (changedSubs) await storage.put("challenge_submissions", submissions);
  return expired.size;
}

export class RegistryObject extends DurableObject<RegistryEnv> {
  private authorizeAdmin(request: Request): boolean {
    const adminKey = this.env.ADMIN_KEY;
    const provided = request.headers.get("X-Admin-Key");
    return Boolean(adminKey && provided && timingSafeEqual(provided, adminKey));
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
        .map((t) => ({
          ...t,
          isOpen: true,
          managedByTournament: Boolean(t.managedByTournament),
        }))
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
        managedByTournament: false,
        boardNo: body.boardNo ?? existing?.boardNo ?? 1,
        seats: body.seats ?? existing?.seats ?? {},
        updatedAt: Date.now(),
      };
      openTables[body.tableId] = next;
      await this.ctx.storage.put("open_tables", openTables);
      return Response.json({ ok: true, table: next });
    }

    if (url.pathname === "/tables/open/cleanup" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        dryRun?: boolean;
        tableIds?: string[];
      };
      const openTables =
        (await this.ctx.storage.get<Record<string, any>>("open_tables")) ?? {};

      if (body.dryRun) {
        const tables = Object.values(openTables).filter((t) => t && t.isOpen !== false);
        return Response.json({ ok: true, dryRun: true, tables });
      }

      const targetIds = Array.isArray(body.tableIds) ? body.tableIds : [];
      const removed: string[] = [];
      for (const id of targetIds) {
        if (typeof id === "string" && id in openTables) {
          delete openTables[id];
          removed.push(id);
        }
      }
      if (removed.length > 0) {
        await this.ctx.storage.put("open_tables", openTables);
      }
      return Response.json({ ok: true, dryRun: false, removed });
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
      await purgeExpiredChallenges(this.ctx.storage, url.searchParams.get("retentionHours"));
      const key = `${body.challengeId}:${body.boardNo}`;
      const boards =
        (await this.ctx.storage.get<Record<string, any>>("challenge_boards")) ?? {};
      if (boards[key]) {
        return Response.json({ ok: true, created: false, board: boards[key] });
      }
      const nowMs = Date.now();
      const boardRecord = {
        ...body.board,
        createdAt: new Date(nowMs).toISOString(),
        challengeDayUtc: getChallengeDayUtc(body.challengeId, nowMs),
      };
      boards[key] = boardRecord;
      await this.ctx.storage.put("challenge_boards", boards);
      return Response.json({ ok: true, created: true, board: boardRecord });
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
      await purgeExpiredChallenges(this.ctx.storage, url.searchParams.get("retentionHours"));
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
      const rawEntries = Object.values(all[key] ?? {});
      const n = rawEntries.length;
      const totalScore = rawEntries.reduce((sum, e) => sum + Number(e.scoreNS ?? 0), 0);
      const datum = n > 0 ? Math.round(totalScore / n) : 0;
      const mpMax = n > 1 ? 2 * (n - 1) : 0;

      const impTable: Array<[number, number]> = [
        [10, 0], [40, 1], [80, 2], [120, 3], [160, 4], [210, 5], [260, 6],
        [310, 7], [360, 8], [420, 9], [490, 10], [590, 11], [740, 12],
        [890, 13], [1090, 14], [1290, 15], [1490, 16], [1740, 17],
        [1990, 18], [2240, 19], [2490, 20], [2990, 21], [3490, 22], [3990, 23],
      ];
      const toImps = (diff: number): number => {
        const abs = Math.abs(diff);
        let imp = 24;
        for (const [maxDiff, value] of impTable) {
          if (abs <= maxDiff) {
            imp = value;
            break;
          }
        }
        return diff < 0 ? -imp : imp;
      };

      const entries = rawEntries
        .map((entry) => {
          const score = Number(entry.scoreNS ?? 0);
          let mp = 0;
          for (const other of rawEntries) {
            if (other === entry) continue;
            const otherScore = Number(other.scoreNS ?? 0);
            if (score > otherScore) mp += 2;
            else if (score === otherScore) mp += 1;
          }
          const mpPct = mpMax > 0 ? Math.round((mp / mpMax) * 1000) / 10 : 50;
          const imp = toImps(score - datum);
          return { ...entry, mp, mpMax, mpPct, imp };
        })
        .sort((a, b) => Number(b.scoreNS ?? 0) - Number(a.scoreNS ?? 0));

      return Response.json({
        ok: true,
        challengeId,
        boardNo: Number(boardNo),
        datum,
        fieldSize: n,
        entries,
      });
    }

    return new Response("Niet gevonden", { status: 404 });
  }
}