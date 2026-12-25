import { generateBoard, formatBoardsToPbn, type TournamentBoard } from "./deals";
import { DurableObject } from "cloudflare:workers";
import type { Seat } from "./protocol";

export interface TournamentEnv {
  TABLE_OBJECT: DurableObjectNamespace;
  TOURNAMENT_OBJECT: DurableObjectNamespace<TournamentObject>;
  ADMIN_KEY?: string;
}

export type TournamentStatus = "draft" | "active" | "paused" | "finished";

export type MovementType = "howell" | "mitchell" | "multiplex" | "aangepast";

export interface TournamentPair {
  pairKey: string;
  label?: string;
  player1?: string;
  player2?: string;
  player1Token?: string;
  player2Token?: string;
  direction?: "NZ" | "OW" | "any";
  status?: "registered" | "checked_in" | "seated";
}

export interface StoredMovementTable {
  tafelNummer: number;
  nsPairKey?: string | null;
  ewPairKey?: string | null;
  spelSetNummer?: number | null;
  serieLetter?: string;
  spellenLabel?: string;
  borden?: number[];
  isDoorgeeftafel?: boolean;
  /** @deprecated Gebruik isDoorgeeftafel (kleine t). */
  isDoorgeefTafel?: boolean;
}

export interface StoredMovementRound {
  rondeNummer: number;
  tafels: StoredMovementTable[];
  stilzitPairKey?: string | null;
}

export interface StoredMovement {
  id: string;
  naam: string;
  type: MovementType;
  aantalParen: number;
  aantalTafels: number;
  aantalRonden: number;
  aantalSpelgroepen: number;
  spellenPerRonde: number;
  ronden: StoredMovementRound[];
}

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

export type TournamentMode = "physical" | "online";

export interface TournamentState {
  tournamentId: string;
  title: string;
  mode?: TournamentMode;
  ownerTdId?: string;
  status: TournamentStatus;
  boards?: Record<number, TournamentBoard>;
  currentRound: number;
  totalRounds: number;
  pairs: TournamentPair[];
  movement?: StoredMovement;
  tables: Record<string, TableAssignment>;
  tableTokens?: Record<string, Record<string, string>>;
  flags: ReviewFlag[];
  updatedAt: number;
  finishedAt?: number;
}

const TOURNAMENT_STORAGE_KEY = "tournament:state";

export class TournamentObject extends DurableObject<TournamentEnv> {
  private authorizeAdmin(request: Request): boolean {
    const role = request.headers.get("X-Auth-Role");
    if (role === "superadmin") return true;
    if (role === "td" && request.headers.get("X-TD-Id")) return true;

    const adminKey = this.env.ADMIN_KEY;
    const provided = request.headers.get("X-Admin-Key");
    return Boolean(adminKey && provided === adminKey);
  }

  private tournamentIdFromCtx(): string {
    return this.ctx.id.name ?? "demo-tournament";
  }

  private makePlayerToken(): string {
    return `ptk_${crypto.randomUUID().replace(/-/g, "")}`;
  }

  private async loadState(): Promise<TournamentState> {
    const stored = await this.ctx.storage.get<TournamentState>(TOURNAMENT_STORAGE_KEY);
    if (stored) {
      return {
        ...stored,
        pairs: stored.pairs ?? [],
        tables: stored.tables ?? {},
        tableTokens: stored.tableTokens ?? {},
        flags: stored.flags ?? [],
      };
    }
    const initial: TournamentState = {
      tournamentId: this.tournamentIdFromCtx(),
      title: "MyBridge Toernooi",
      status: "draft",
      currentRound: 0,
      totalRounds: 1,
      pairs: [],
      tables: {},
      tableTokens: {},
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
    path: "/init" | "/pause" | "/resume" | "/reset" | "/replace-seat" | "/notify",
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

  private formatPairName(pair?: TournamentPair): string | undefined {
    if (!pair) return undefined;
    const names = [pair.player1, pair.player2].filter(Boolean).join(" / ");
    if (names && pair.label) return `${pair.label} (${names})`;
    return names || pair.label || pair.pairKey;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const authRole = request.headers.get("X-Auth-Role");
    const authTdId = request.headers.get("X-TD-Id");
    const isAdminRoute =
      url.pathname === "/finish" ||
      url.pathname === "/boards/generate" ||
      url.pathname === "/boards/import" ||
      url.pathname === "/boards" ||
      url.pathname === "/boards/dd" ||
      url.pathname.startsWith("/exports/") ||
      /^\/rounds\/\d+\/generate$/.test(url.pathname);

    if (isAdminRoute && authRole === "td") {
      const current = await this.loadState();
      if (!current) return new Response("Toernooi niet gevonden", { status: 404 });
      if (current.ownerTdId && current.ownerTdId !== authTdId) {
        return new Response("Forbidden: geen toegang tot dit toernooi", { status: 403 });
      }
    }


    if (url.pathname === "/player-seat" && request.method === "GET") {
      const token = url.searchParams.get("token")?.trim();
      if (!token) {
        return new Response("token queryparameter is verplicht", { status: 400 });
      }

      const state = await this.loadState();
      const matchedPair = state.pairs.find(
        (p) => p.player1Token === token || p.player2Token === token
      );
      if (!matchedPair) {
        return new Response("Ongeldig spelerstoken", { status: 404 });
      }

      const isPlayer1 = matchedPair.player1Token === token;
      const fallbackName = isPlayer1
        ? matchedPair.player1 || this.formatPairName(matchedPair)
        : matchedPair.player2 || this.formatPairName(matchedPair);

      for (const assignment of Object.values(state.tables)) {
        if (assignment.round !== state.currentRound) continue;

        const matchingSeats = (["N", "O", "Z", "W"] as Seat[]).filter(
          (s) => assignment.seats[s]?.pairId === matchedPair.pairKey
        );
        if (matchingSeats.length === 0) continue;

        const preferredSeat: Seat =
          matchingSeats.length === 2
            ? matchingSeats.includes("N")
              ? isPlayer1
                ? "N"
                : "Z"
              : isPlayer1
              ? "O"
              : "W"
            : matchingSeats[0];

        const tableToken = state.tableTokens?.[assignment.tableId]?.[preferredSeat] ?? null;

        return Response.json({
          tournamentId: state.tournamentId,
          round: state.currentRound,
          tableId: assignment.tableId,
          seat: preferredSeat,
          tableToken,
          name: assignment.seats[preferredSeat]?.name ?? fallbackName ?? "Speler",
          status: assignment.status,
        });
      }

      return Response.json({
        tournamentId: state.tournamentId,
        round: state.currentRound,
        tableId: null,
        seat: null,
        tableToken: null,
        name: fallbackName ?? "Speler",
        status: state.status === "finished" ? "completed" : "waiting",
      });
    }

    if (!this.authorizeAdmin(request)) {
      return new Response("Niet geautoriseerd", { status: 401 });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      const state = await this.loadState();
      const tables = Object.values(state.tables);
      return Response.json({
        tournamentId: state.tournamentId,
        title: state.title,
        status: state.status,
        currentRound: state.currentRound,
        totalRounds: state.totalRounds,
        tableCount: tables.length,
        flagCount: state.flags.length,
        pairCount: state.pairs.length,
        pairs: state.pairs,
        movement: state.movement ?? null,
        tables,
      });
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
      const bodyWithOwner = body as { ownerTdId?: string };
      const ownerTdId = bodyWithOwner.ownerTdId || request.headers.get("X-TD-Id") || undefined;
      if (ownerTdId && !state.ownerTdId) {
        state.ownerTdId = ownerTdId;
      }
      await this.saveState(state);
      return Response.json({ ok: true, tournament: state });
    }

    if (url.pathname === "/pairs" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        pairs?: TournamentPair[];
      };
      if (!Array.isArray(body.pairs)) {
        return new Response("pairs moet een array zijn", { status: 400 });
      }

      const state = await this.loadState();
      const existingMap = new Map(state.pairs.map((p) => [p.pairKey, p]));

      const seen = new Set<string>();
      const normalized: TournamentPair[] = [];
      for (const raw of body.pairs) {
        const pairKey = raw?.pairKey?.trim();
        if (!pairKey) {
          return new Response("Elk paar moet een pairKey hebben", { status: 400 });
        }
        if (seen.has(pairKey)) {
          return new Response(`Dubbele pairKey: ${pairKey}`, { status: 400 });
        }
        seen.add(pairKey);

        const existing = existingMap.get(pairKey);
        normalized.push({
          pairKey,
          label: raw.label?.trim() || pairKey,
          player1: raw.player1?.trim() || undefined,
          player2: raw.player2?.trim() || undefined,
          player1Token:
            raw.player1Token?.trim() || existing?.player1Token || this.makePlayerToken(),
          player2Token:
            raw.player2Token?.trim() || existing?.player2Token || this.makePlayerToken(),
          direction: raw.direction ?? "any",
          status: raw.status ?? "registered",
        });
      }

      state.pairs = normalized;
      await this.saveState(state);
      return Response.json({
        ok: true,
        pairCount: state.pairs.length,
        pairs: state.pairs,
      });
    }

    if (url.pathname === "/movement" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        movement?: StoredMovement;
      };
      const incoming = body.movement;
      if (!incoming || !Array.isArray(incoming.ronden) || incoming.ronden.length === 0) {
        return new Response("movement.ronden is verplicht en mag niet leeg zijn", { status: 400 });
      }

      const seenRounds = new Set<number>();
      const normalizedRounds: StoredMovementRound[] = incoming.ronden.map((round) => {
        if (typeof round.rondeNummer !== "number" || seenRounds.has(round.rondeNummer)) {
          throw new Error(`Ongeldig of dubbel rondeNummer: ${String(round.rondeNummer)}`);
        }
        seenRounds.add(round.rondeNummer);

        const tafels: StoredMovementTable[] = (round.tafels ?? []).map((t) => ({
          tafelNummer: t.tafelNummer,
          nsPairKey: t.nsPairKey ?? null,
          ewPairKey: t.ewPairKey ?? null,
          spelSetNummer: t.spelSetNummer ?? null,
          serieLetter: t.serieLetter,
          spellenLabel: t.spellenLabel,
          borden: Array.isArray(t.borden) ? t.borden : undefined,
          isDoorgeeftafel: Boolean(t.isDoorgeeftafel ?? t.isDoorgeefTafel),
        }));

        return {
          rondeNummer: round.rondeNummer,
          tafels,
          stilzitPairKey: round.stilzitPairKey ?? null,
        };
      });

      const normalizedMovement: StoredMovement = {
        id: incoming.id || `movement-${Date.now()}`,
        naam: incoming.naam || "Aangepast schema",
        type: incoming.type ?? "aangepast",
        aantalParen: incoming.aantalParen ?? 0,
        aantalTafels: incoming.aantalTafels ?? 0,
        aantalRonden: normalizedRounds.length,
        aantalSpelgroepen: incoming.aantalSpelgroepen ?? 0,
        spellenPerRonde: incoming.spellenPerRonde ?? 0,
        ronden: normalizedRounds,
      };

      const state = await this.loadState();
      state.movement = normalizedMovement;
      state.totalRounds = Math.max(1, normalizedMovement.aantalRonden);
      await this.saveState(state);

      const tableCount = normalizedRounds.reduce((acc, r) => acc + r.tafels.length, 0);
      return Response.json({
        ok: true,
        movementId: normalizedMovement.id,
        totalRounds: state.totalRounds,
        tableCount,
      });
    }

    const roundGenerateMatch = url.pathname.match(/^\/rounds\/(\d+)\/generate$/);
    if (roundGenerateMatch && request.method === "POST") {
      const roundNumber = Number(roundGenerateMatch[1]);
      if (!Number.isInteger(roundNumber) || roundNumber < 1) {
        return new Response("Ongeldig rondenummer", { status: 400 });
      }

      const body = (await request.json().catch(() => ({}))) as {
        initTables?: boolean;
        tablePrefix?: string;
      };
      const initTables = body.initTables ?? true;
      const prefix = body.tablePrefix ?? "T";

      const state = await this.loadState();
      const roundSpec = state.movement?.ronden.find((r) => r.rondeNummer === roundNumber);
      if (!roundSpec) {
        return new Response(`Ronde ${roundNumber} niet gevonden in schema`, { status: 404 });
      }

      const pairMap = new Map<string, TournamentPair>(
        state.pairs.map((p) => [p.pairKey, p])
      );

      const generatedTables: TableAssignment[] = [];
      const tokensByTable: Record<string, Record<string, string>> = {};
      const missingPairKeysSet = new Set<string>();

      for (const tafel of roundSpec.tafels) {
        if (tafel.isDoorgeeftafel) continue;
        if (!tafel.nsPairKey && !tafel.ewPairKey) continue;

        const tableId = `${prefix}${tafel.tafelNummer}`;
        const nsPair = tafel.nsPairKey ? pairMap.get(tafel.nsPairKey) : undefined;
        const ewPair = tafel.ewPairKey ? pairMap.get(tafel.ewPairKey) : undefined;

        if (tafel.nsPairKey && !nsPair) missingPairKeysSet.add(tafel.nsPairKey);
        if (tafel.ewPairKey && !ewPair) missingPairKeysSet.add(tafel.ewPairKey);

        const seatNames = {
          N: { name: nsPair?.player1 || this.formatPairName(nsPair), isRobot: false },
          Z: { name: nsPair?.player2 || this.formatPairName(nsPair), isRobot: false },
          O: { name: ewPair?.player1 || this.formatPairName(ewPair), isRobot: false },
          W: { name: ewPair?.player2 || this.formatPairName(ewPair), isRobot: false },
        };

        if (initTables) {
          const initRes = await this.forwardTableAdmin(tableId, "/init", {
            tableId,
            managedByTournament: true,
            seats: seatNames,
          
          // ONLINE_ROUND_BOARDS_APPLIED
          ...(() => {
            const perRound = state.movement?.spellenPerRonde ?? 4;
            const boardNumbers = Array.from(
              { length: perRound },
              (_, idx) => (roundNumber - 1) * perRound + idx + 1
            );
            const firstBoardNo = boardNumbers[0];
            const firstBoardForRound = (state.boards as Record<string, { boardNo?: number; dealer?: string; deal?: string }> | undefined)?.[String(firstBoardNo)];
            return {
              ...(state.mode === "online" ? { boardNumbers } : {}),
              ...(firstBoardForRound?.deal ? {
                board: {
                  boardNo: firstBoardForRound.boardNo ?? firstBoardNo,
                  dealer: firstBoardForRound.dealer,
                  deal: firstBoardForRound.deal,
                },
              } : {}),
            };
          })(),
        });
          if (!initRes.ok) {
            return new Response(`Initialiseren van ${tableId} mislukt`, { status: 502 });
          }
          const initData = (await initRes.json().catch(() => ({}))) as {
            tokens?: Record<string, string>;
          };
          if (initData.tokens) tokensByTable[tableId] = initData.tokens;
        }

        const assignment: TableAssignment = {
          tableId,
          round: roundNumber,
          seats: {
            N: {
              pairId: tafel.nsPairKey ?? undefined,
              name: seatNames.N.name,
            },
            Z: {
              pairId: tafel.nsPairKey ?? undefined,
              name: seatNames.Z.name,
            },
            O: {
              pairId: tafel.ewPairKey ?? undefined,
              name: seatNames.O.name,
            },
            W: {
              pairId: tafel.ewPairKey ?? undefined,
              name: seatNames.W.name,
            },
          },
          status: "assigned",
        };

        state.tables[tableId] = assignment;
        generatedTables.push(assignment);
      }

      const missingPairKeys = Array.from(missingPairKeysSet).sort();
      const warnings: string[] = [];
      if (missingPairKeys.length > 0) {
        warnings.push(
          `Ontbrekende paren in toernooi voor ronde ${roundNumber}: ${missingPairKeys.join(", ")}`
        );
      }

      state.tableTokens = {
        ...(state.tableTokens ?? {}),
        ...tokensByTable,
      };
      state.currentRound = roundNumber;
      if (state.status === "draft") state.status = "active";
      await this.saveState(state);

      const notifyTableIds = Array.from(
        new Set([
          ...Object.keys(state.tables),
          ...generatedTables.map((t) => t.tableId),
        ])
      );
      await Promise.allSettled(
        notifyTableIds.map((tableId) =>
          this.forwardTableAdmin(tableId, "/notify", {
            type: "round_changed",
            tournamentId: state.tournamentId,
            round: roundNumber,
          })
        )
      );

      return Response.json({
        ok: true,
        round: roundNumber,
        generatedTables,
        tokensByTable,
        missingPairKeys,
        warnings,
      });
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

      const seats: TableAssignment["seats"] = {
        N: body.seats?.N ?? {},
        O: body.seats?.O ?? {},
        Z: body.seats?.Z ?? {},
        W: body.seats?.W ?? {},
      };

      const initRes = await this.forwardTableAdmin(tableId, "/init", {
        tableId,
        managedByTournament: true,
        seats: {
          N: { name: seats.N.name, isRobot: false },
          O: { name: seats.O.name, isRobot: false },
          Z: { name: seats.Z.name, isRobot: false },
          W: { name: seats.W.name, isRobot: false },
        },
      });
      if (!initRes.ok) {
        return new Response("Initialiseren van tafel mislukt", { status: 502 });
      }

      const initData = (await initRes.json().catch(() => ({}))) as {
        tokens?: Record<string, string>;
      };

      state.tables[tableId] = {
        tableId,
        round,
        seats,
        status: "assigned",
      };
      if (initData.tokens) {
        state.tableTokens = {
          ...(state.tableTokens ?? {}),
          [tableId]: initData.tokens,
        };
      }
      await this.saveState(state);

      return Response.json({
        ok: true,
        assignment: state.tables[tableId],
        tokens: initData.tokens,
      });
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

    if (url.pathname === "/boards/generate" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        count?: number;
        overwrite?: boolean;
      };
      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });

      const spellenPerRonde = state.movement?.spellenPerRonde ?? 4;
      const defaultCount = (state.totalRounds || 1) * spellenPerRonde;
      const count = Math.max(1, Math.min(200, body.count ?? defaultCount));
      const boards: Record<number, TournamentBoard> = { ...(state.boards ?? {}) };
      const generated: number[] = [];

      for (let boardNo = 1; boardNo <= count; boardNo++) {
        if (!boards[boardNo] || body.overwrite) {
          boards[boardNo] = generateBoard(boardNo);
          generated.push(boardNo);
        }
      }

      state.boards = boards;
      state.updatedAt = Date.now();
      await this.saveState(state);

      return Response.json({
        ok: true,
        totalBoards: Object.keys(boards).length,
        generated,
        boards,
      });
    }

    if (url.pathname === "/boards/import" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        replace?: boolean;
        boards?: Array<{
          board?: number;
          dealer?: string;
          vulnerable?: string;
          deal?: string;
          dd?: unknown;
        }>;
      } | null;

      if (!body || !Array.isArray(body.boards) || body.boards.length === 0) {
        return Response.json(
          { ok: false, error: "boards array is verplicht en mag niet leeg zijn" },
          { status: 400 }
        );
      }
      if (body.boards.length > 200) {
        return Response.json(
          { ok: false, error: "Maximaal 200 spellen per import" },
          { status: 400 }
        );
      }

      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });

      const existingBoards = state.boards ?? {};
      const existingCount = Object.keys(existingBoards).length;
      const replace = Boolean(body.replace);

      if (existingCount > 0 && !replace) {
        return Response.json(
          {
            ok: false,
            error: "Bestaande spellen aanwezig; stuur replace: true om te overschrijven",
            existingBoards: existingCount,
          },
          { status: 409 }
        );
      }

      const validDealers = new Set(["N", "E", "S", "W"]);
      const validVul = new Set(["None", "NS", "EW", "Both", "All"]);
      const nextBoards: Record<number, TournamentBoard> = replace
        ? {}
        : { ...existingBoards };

      let importedCount = 0;
      for (const item of body.boards) {
        const boardNo = Number(item.board);
        const deal = typeof item.deal === "string" ? item.deal.trim() : "";
        if (!Number.isInteger(boardNo) || boardNo < 1 || boardNo > 200 || !deal) {
          return Response.json(
            { ok: false, error: `Ongeldig spelnummer of deal bij board ${item.board ?? "?"}` },
            { status: 400 }
          );
        }

        const dealer = validDealers.has((item.dealer ?? "").toUpperCase())
          ? (item.dealer ?? "").toUpperCase()
          : "N";
        const vulnerable = validVul.has(item.vulnerable ?? "")
          ? (item.vulnerable as string)
          : "None";

        nextBoards[boardNo] = {
          ...(nextBoards[boardNo] ?? {}),
          boardNo,
          dealer,
          vulnerable,
          deal,
          ...(item.dd !== undefined ? { dd: item.dd } : { dd: undefined }),
        } as TournamentBoard;
        importedCount++;
      }

      state.boards = nextBoards;
      state.updatedAt = Date.now();
      await this.saveState(state);

      return Response.json({
        ok: true,
        replaced: replace,
        importedCount,
        totalBoards: Object.keys(nextBoards).length,
      });
    }

    if (url.pathname === "/boards" && request.method === "GET") {
      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });
      return Response.json({
        tournamentId: state.tournamentId,
        mode: state.mode ?? "physical",
        boards: state.boards ?? {},
      });
    }

    if (url.pathname === "/boards/dd" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        results?: Record<
          string,
          {
            optimumResultTable?: Record<string, number>;
            optimumScore?: string;
            engine?: string;
          }
        >;
      };
      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });
      if (!body.results || typeof body.results !== "object") {
        return new Response("Ontbrekend 'results'-object", { status: 400 });
      }

      const boards: Record<number, TournamentBoard> = { ...(state.boards ?? {}) };
      const updated: number[] = [];
      for (const [boardNoStr, dd] of Object.entries(body.results)) {
        const boardNo = Number(boardNoStr);
        if (!boards[boardNo]) continue;
        boards[boardNo] = {
          ...boards[boardNo],
          dd: {
            optimumResultTable: dd.optimumResultTable,
            optimumScore: dd.optimumScore,
            engine: dd.engine,
            computedAt: Date.now(),
          },
        };
        updated.push(boardNo);
      }

      state.boards = boards;
      state.updatedAt = Date.now();
      await this.saveState(state);
      return Response.json({ ok: true, updated });
    }

    if (url.pathname === "/exports/session.pbn" && request.method === "GET") {
      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });
      const list = Object.values(state.boards ?? {});
      const pbn = formatBoardsToPbn(state.title || state.tournamentId, list);
      return new Response(pbn, {
        headers: {
          "Content-Type": "application/x-chess-pgn; charset=utf-8",
          "Content-Disposition": `attachment; filename="${state.tournamentId}-session.pbn"`,
        },
      });
    }

    const pairExportMatch = url.pathname.match(/^\/exports\/pairs\/([^/]+)\.pbn$/);
    if (pairExportMatch && request.method === "GET") {
      const pairKey = decodeURIComponent(pairExportMatch[1]);
      const state = await this.loadState();
      if (!state) return new Response("Toernooi niet gevonden", { status: 404 });

      const boardSet = new Set<number>();
      const spellenPerRonde = state.movement?.spellenPerRonde ?? 4;
      const rounds = (state.movement?.ronden ?? []) as unknown as Array<Record<string, unknown>>;

      for (const ronde of rounds) {
        const rondeNo = Number(ronde.ronde ?? ronde.round ?? ronde.roundNumber ?? 0);
        const tables = (Array.isArray(ronde.tafels) ? ronde.tafels : Array.isArray(ronde.tables) ? ronde.tables : []) as Array<Record<string, unknown>>;

        for (const tafel of tables) {
          const ns = String(tafel.noordZuid ?? tafel.nsPairKey ?? tafel.ns ?? tafel.NS ?? "");
          const ew = String(tafel.oostWest ?? tafel.ewPairKey ?? tafel.ew ?? tafel.EW ?? "");
          if (ns === pairKey || ew === pairKey) {
            if (state.mode === "online" && rondeNo > 0) {
              const start = (rondeNo - 1) * spellenPerRonde + 1;
              for (let b = start; b < start + spellenPerRonde; b++) boardSet.add(b);
            } else {
              const boards = Array.isArray(tafel.borden)
                ? tafel.borden
                : Array.isArray(tafel.boards)
                  ? tafel.boards
                  : [];
              for (const b of boards) {
                const n = Number(b);
                if (Number.isFinite(n)) boardSet.add(n);
              }
            }
          }
        }
      }

      const list = Array.from(boardSet)
        .map((no) => state.boards?.[no])
        .filter((b): b is TournamentBoard => Boolean(b));
      const pbn = formatBoardsToPbn(`${state.title || state.tournamentId} - ${pairKey}`, list);
      return new Response(pbn, {
        headers: {
          "Content-Type": "application/x-chess-pgn; charset=utf-8",
          "Content-Disposition": `attachment; filename="${state.tournamentId}-${pairKey}.pbn"`,
        },
      });
    }

    if (url.pathname === "/finish" && request.method === "POST") {
      const state = await this.loadState();
      state.status = "finished";
      state.finishedAt = state.finishedAt ?? Date.now();
      for (const tableId of Object.keys(state.tables)) {
        if (state.tables[tableId].status === "assigned") {
          state.tables[tableId].status = "completed";
        }
      }
      await this.saveState(state);
      return Response.json({
        ok: true,
        tournamentId: state.tournamentId,
        title: state.title,
        status: state.status,
        currentRound: state.currentRound,
        totalRounds: state.totalRounds,
        finishedAt: state.finishedAt,
      });
    }

    if (url.pathname === "/board-results" && request.method === "GET") {
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }
      const results =
        (await this.ctx.storage.get<Record<string, unknown>>("board_results")) ?? {};
      return Response.json({ ok: true, count: Object.keys(results).length, results });
    }

    if (url.pathname === "/record-board-result") {
      if (request.method !== "POST") {
        return new Response("Gebruik POST voor /record-board-result", { status: 405 });
      }
      if (!this.authorizeAdmin(request)) {
        return new Response("Niet geautoriseerd", { status: 401 });
      }

      const body = (await request.json().catch(() => null)) as {
        idempotencyKey?: string;
        tableId?: string;
        round?: number;
        matchId?: string;
        room?: "open" | "closed";
        result?: {
          boardNo: number;
          contract: string | null;
          declarer: "N" | "O" | "Z" | "W" | null;
          doubled?: "X" | "XX";
          tricksWon: { NS: number; EW: number };
          vulnerable: "none" | "NS" | "EW" | "both";
          scoreNS: number;
          source: "tricks" | "claim";
        };
      } | null;

      const key =
        body?.idempotencyKey ||
        request.headers.get("Idempotency-Key") ||
        (body?.tableId && body?.result
          ? `${body.tableId}:${body.round ?? 1}:${body.result.boardNo}`
          : "");

      if (!key || !body?.result) {
        return new Response("Ongeldige borduitslag", { status: 400 });
      }

      const resultsKey = "board_results";
      const results =
        (await this.ctx.storage.get<Record<string, unknown>>(resultsKey)) ?? {};

      if (results[key]) {
        return Response.json({ ok: true, deduplicated: true, key });
      }

      results[key] = {
        key,
        tableId: body.tableId,
        round: body.round ?? 1,
        matchId: body.matchId,
        room: body.room,
        receivedAt: Date.now(),
        ...body.result,
      };

      await this.ctx.storage.put(resultsKey, results);
      return Response.json({ ok: true, deduplicated: false, key });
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
