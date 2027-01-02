import { DurableObject } from "cloudflare:workers";
import { sanitizeChatText } from "../privacy";
import {
  DEFAULT_FINISHED_RETENTION_DAYS,
  DEFAULT_MAX_OPEN_RETENTION_DAYS,
  computeFinishedExpiresAt,
  computeOpenExpiresAt,
  countByStatus,
  generateReadableCode,
  generateToken,
  hashCode,
  parseRetentionDays,
  serializeTournamentForRole,
  sha256Hex,
  timingSafeEqualHex,
  toPublicMeta,
  toPublicRegistration,
  toTournamentSummary,
} from "./crypto";
import type {
  AdmissionMode,
  BoardResultDeclarer,
  BoardResultDoubled,
  BoardResultSource,
  BoardResultVulnerable,
  BoardSource,
  CreateTournamentInput,
  IntegrityAlert,
  IntegrityDeviceRecord,
  MovementAssignment,
  MovementType,
  PairSeatingEntry,
  RegistrationStatus,
  ReviewFlag,
  ReviewFlagStatus,
  RuntimeTableState,
  ScoringFormat,
  SeatLabel,
  StandingEntry,
  StoredBoardResult,
  StoredBoards,
  StoredIntegrity,
  StoredMovement,
  StoredPairRegistration,
  StoredPairSeating,
  StoredResults,
  StoredRuntime,
  StoredTournament,
  TdAnnouncement,
  TournamentMeta,
  TournamentStatus,
  UpdateTournamentInput,
} from "./types";

const LEGACY_STATE_KEY = "tournament:state";
const KEY_META = "meta";
const KEY_REGISTRATIONS = "registrations";
const KEY_MOVEMENT = "movement";
const KEY_BOARDS = "boards";
const KEY_PAIR_SEATING = "pairSeating";
const KEY_RUNTIME = "runtime";
const KEY_BOARD_RESULTS = "boardResults";
const KEY_RESULTS = "results";
const KEY_INTEGRITY = "integrity";

const MAX_INTEGRITY_ALERTS = 200;

const VALID_SCORING: ReadonlySet<string> = new Set(["MP", "IMP"]);
const VALID_ADMISSION: ReadonlySet<string> = new Set(["OPEN", "TD_APPROVAL"]);
const VALID_STATUS: ReadonlySet<string> = new Set([
  "OPEN",
  "CLOSED",
  "RUNNING",
  "FINISHED",
]);
const VALID_REG_STATUS: ReadonlySet<string> = new Set([
  "APPROVED",
  "PENDING",
  "REJECTED",
]);
const VALID_MOVEMENT_TYPES: ReadonlySet<string> = new Set([
  "HOWELL",
  "MITCHELL",
  "MULTIPLEX",
  "CUSTOM_JSON",
]);
const VALID_BOARD_SOURCES: ReadonlySet<string> = new Set([
  "GENERATED",
  "PBN_IMPORT",
]);
const VALID_SEATS: ReadonlySet<string> = new Set(["N", "E", "S", "W"]);
const VALID_DECLARERS: ReadonlySet<string> = new Set(["N", "O", "Z", "W"]);
const VALID_DOUBLED: ReadonlySet<string> = new Set(["X", "XX"]);
const VALID_VULNERABLE: ReadonlySet<string> = new Set([
  "none",
  "NS",
  "EW",
  "both",
]);
const VALID_RESULT_SOURCES: ReadonlySet<string> = new Set(["tricks", "claim"]);
const VALID_FLAG_STATUS: ReadonlySet<string> = new Set(["OPEN", "RESOLVED"]);

export interface TournamentDOEnv {
  TOURNAMENT_REGISTRY_DO?: DurableObjectNamespace;
  TABLE_OBJECT?: DurableObjectNamespace;
  ADMIN_KEY?: string;
  FINISHED_RETENTION_DAYS?: string;
  MAX_OPEN_RETENTION_DAYS?: string;
}

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function parsePositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function parsePairRef(value: unknown): string | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.toUpperCase() === "BYE") return "BYE";
    return trimmed.slice(0, 100);
  }
  return null;
}

function buildRoundTables(
  movement: StoredMovement | null,
  round: number
): Record<string, RuntimeTableState> {
  const tables: Record<string, RuntimeTableState> = {};
  if (!movement) return tables;
  for (const a of movement.assignments) {
    if (a.round === round) {
      tables[a.tableId] = {
        status:
          a.nsPairId === "BYE" || a.ewPairId === "BYE" ? "FINISHED" : "READY",
      };
    }
  }
  return tables;
}

function buildDefaultStandings(
  registrations: StoredPairRegistration[],
  seating: PairSeatingEntry[],
  scoringFormat: ScoringFormat,
  providedStandings?: unknown
): StandingEntry[] {
  const regById = new Map<string, StoredPairRegistration>();
  for (const r of registrations) {
    regById.set(r.pairId, r);
  }
  const pairNumById = new Map<string, number>();
  for (const s of seating) {
    if (s.pairId !== "BYE") pairNumById.set(s.pairId, s.pairNumber);
  }

  let list: StandingEntry[] = [];

  if (Array.isArray(providedStandings) && providedStandings.length > 0) {
    for (const raw of providedStandings) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const pairId = cleanString(item.pairId, 100);
      if (!pairId) continue;
      const reg = regById.get(pairId);
      if (reg?.isRobot === true) continue;
      const pairNumber =
        typeof item.pairNumber === "number" && Number.isInteger(item.pairNumber)
          ? item.pairNumber
          : pairNumById.get(pairId) ?? 0;
      const totalScore =
        typeof item.totalScore === "number" && Number.isFinite(item.totalScore)
          ? item.totalScore
          : 0;
      const percentage =
        typeof item.percentage === "number" && Number.isFinite(item.percentage)
          ? item.percentage
          : undefined;
      const impTotal =
        typeof item.impTotal === "number" && Number.isFinite(item.impTotal)
          ? item.impTotal
          : undefined;
      const player1Name =
        cleanString(item.player1Name, 60) || reg?.player1Name || "Onbekend";
      const player2Name =
        cleanString(item.player2Name, 60) || reg?.player2Name || undefined;
      list.push({
        pairId,
        pairNumber,
        player1Name,
        ...(player2Name ? { player2Name } : {}),
        totalScore,
        ...(percentage !== undefined ? { percentage } : {}),
        ...(impTotal !== undefined ? { impTotal } : {}),
        rank: 0,
      });
    }
  } else {
    const approved = registrations.filter(
      (r) => r.status === "APPROVED" && r.isRobot !== true
    );
    list = approved.map((reg, idx) => ({
      pairId: reg.pairId,
      pairNumber: pairNumById.get(reg.pairId) ?? idx + 1,
      player1Name: reg.player1Name,
      ...(reg.player2Name ? { player2Name: reg.player2Name } : {}),
      totalScore: 0,
      ...(scoringFormat === "MP" ? { percentage: 0 } : { impTotal: 0 }),
      rank: 0,
    }));
  }

  // Sorteer aflopend op primary score
  list.sort((a, b) => {
    const av =
      scoringFormat === "IMP"
        ? a.impTotal ?? a.totalScore
        : a.percentage ?? a.totalScore;
    const bv =
      scoringFormat === "IMP"
        ? b.impTotal ?? b.totalScore
        : b.percentage ?? b.totalScore;
    if (bv !== av) return bv - av;
    return a.pairNumber - b.pairNumber;
  });

  // Ken rangnummers toe (gelijke scores krijgen gelijke rang)
  for (let i = 0; i < list.length; i++) {
    if (i === 0) {
      list[i].rank = 1;
      continue;
    }
    const prev = list[i - 1];
    const curr = list[i];
    const pv =
      scoringFormat === "IMP"
        ? prev.impTotal ?? prev.totalScore
        : prev.percentage ?? prev.totalScore;
    const cv =
      scoringFormat === "IMP"
        ? curr.impTotal ?? curr.totalScore
        : curr.percentage ?? curr.totalScore;
    curr.rank = cv === pv ? prev.rank : i + 1;
  }

  return list;
}

export class TournamentDO extends DurableObject<TournamentDOEnv> {
  private getFinishedRetentionDays(): number {
    return parseRetentionDays(
      this.env?.FINISHED_RETENTION_DAYS,
      DEFAULT_FINISHED_RETENTION_DAYS
    );
  }

  private getMaxOpenRetentionDays(): number {
    return parseRetentionDays(
      this.env?.MAX_OPEN_RETENTION_DAYS,
      DEFAULT_MAX_OPEN_RETENTION_DAYS
    );
  }

  private async ensureMigrated(): Promise<void> {
    const existingMeta = await this.ctx.storage.get<TournamentMeta>(KEY_META);
    if (existingMeta) return;
    const legacy =
      await this.ctx.storage.get<StoredTournament>(LEGACY_STATE_KEY);
    if (!legacy) return;
    const { registrations, ...meta } = legacy;
    await this.ctx.storage.put({
      [KEY_META]: meta,
      [KEY_REGISTRATIONS]: registrations ?? [],
    });
    await this.ctx.storage.delete(LEGACY_STATE_KEY);
  }

  private async loadMeta(): Promise<TournamentMeta | null> {
    await this.ensureMigrated();
    return (await this.ctx.storage.get<TournamentMeta>(KEY_META)) ?? null;
  }

  private async saveMeta(meta: TournamentMeta): Promise<void> {
    await this.ctx.storage.put(KEY_META, meta);
  }

  private async loadRegistrations(): Promise<StoredPairRegistration[]> {
    return (
      (await this.ctx.storage.get<StoredPairRegistration[]>(
        KEY_REGISTRATIONS
      )) ?? []
    );
  }

  private async saveRegistrations(
    registrations: StoredPairRegistration[]
  ): Promise<void> {
    await this.ctx.storage.put(KEY_REGISTRATIONS, registrations);
  }

  private async loadMovement(): Promise<StoredMovement | null> {
    return (await this.ctx.storage.get<StoredMovement>(KEY_MOVEMENT)) ?? null;
  }

  private async saveMovement(movement: StoredMovement): Promise<void> {
    await this.ctx.storage.put(KEY_MOVEMENT, movement);
  }

  private async loadBoards(): Promise<StoredBoards | null> {
    return (await this.ctx.storage.get<StoredBoards>(KEY_BOARDS)) ?? null;
  }

  private async saveBoards(boards: StoredBoards): Promise<void> {
    await this.ctx.storage.put(KEY_BOARDS, boards);
  }

  private async loadPairSeating(): Promise<StoredPairSeating | null> {
    return (
      (await this.ctx.storage.get<StoredPairSeating>(KEY_PAIR_SEATING)) ?? null
    );
  }

  private async savePairSeating(seating: StoredPairSeating): Promise<void> {
    await this.ctx.storage.put(KEY_PAIR_SEATING, seating);
  }

  private async loadRuntime(): Promise<StoredRuntime | null> {
    return (await this.ctx.storage.get<StoredRuntime>(KEY_RUNTIME)) ?? null;
  }

  private async saveRuntime(runtime: StoredRuntime): Promise<void> {
    await this.ctx.storage.put(KEY_RUNTIME, runtime);
  }

  private async loadResults(): Promise<StoredResults | null> {
    return (await this.ctx.storage.get<StoredResults>(KEY_RESULTS)) ?? null;
  }

  private async loadBoardResults(): Promise<Record<string, StoredBoardResult>> {
    return (
      (await this.ctx.storage.get<Record<string, StoredBoardResult>>(
        KEY_BOARD_RESULTS
      )) ?? {}
    );
  }

  private async saveBoardResults(
    boardResults: Record<string, StoredBoardResult>
  ): Promise<void> {
    await this.ctx.storage.put(KEY_BOARD_RESULTS, boardResults);
  }

  private async saveResults(results: StoredResults): Promise<void> {
    await this.ctx.storage.put(KEY_RESULTS, results);
  }

  private async loadIntegrity(): Promise<StoredIntegrity | null> {
    return (await this.ctx.storage.get<StoredIntegrity>(KEY_INTEGRITY)) ?? null;
  }

  private async saveIntegrity(integrity: StoredIntegrity): Promise<void> {
    await this.ctx.storage.put(KEY_INTEGRITY, integrity);
  }

  private upsertIntegrityAlert(
    integrity: StoredIntegrity,
    alert: Omit<IntegrityAlert, "count" | "firstSeenAt" | "lastSeenAt">,
    now: number
  ): void {
    const existing = integrity.alerts.find((a) => a.id === alert.id);
    if (existing) {
      existing.count += 1;
      existing.lastSeenAt = now;
      if (alert.tableId !== undefined) existing.tableId = alert.tableId;
      if (alert.boardNo !== undefined) existing.boardNo = alert.boardNo;
      if (alert.awayCount !== undefined) existing.awayCount = alert.awayCount;
      if (alert.awayMs !== undefined) existing.awayMs = alert.awayMs;
      existing.players = alert.players;
      return;
    }
    integrity.alerts.push({
      ...alert,
      count: 1,
      firstSeenAt: now,
      lastSeenAt: now,
    });
    if (integrity.alerts.length > MAX_INTEGRITY_ALERTS) {
      integrity.alerts.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      integrity.alerts.splice(0, integrity.alerts.length - MAX_INTEGRITY_ALERTS);
    }
  }

  private isInternalAdmin(request: Request): boolean {
    return request.headers.get("X-Internal-Admin") === "1";
  }

  private async isValidTdToken(
    meta: TournamentMeta,
    request: Request
  ): Promise<boolean> {
    if (this.isInternalAdmin(request)) return true;
    const authRole = request.headers.get("X-Auth-Role");
    const authTdId = request.headers.get("X-TD-Id")?.trim().toLowerCase();
    if (
      authRole === "td" &&
      authTdId &&
      meta.tdId &&
      meta.tdId.trim().toLowerCase() === authTdId
    ) {
      return true;
    }
    const token = request.headers.get("X-TD-Token")?.trim();
    if (!token) return false;
    const hash = await sha256Hex(token);
    return timingSafeEqualHex(hash, meta.tdTokenHash);
  }

  private async findParticipantByToken(
    registrations: StoredPairRegistration[],
    request: Request
  ): Promise<StoredPairRegistration | null> {
    const token = request.headers.get("X-Participant-Token")?.trim();
    if (!token) return null;
    const hash = await sha256Hex(token);
    for (const reg of registrations) {
      if (reg.isRobot) continue;
      if (timingSafeEqualHex(hash, reg.participantTokenHash)) {
        return reg;
      }
    }
    return null;
  }

  private async isValidParticipantToken(
    reg: StoredPairRegistration,
    request: Request
  ): Promise<boolean> {
    if (reg.isRobot) return false;
    const token = request.headers.get("X-Participant-Token")?.trim();
    if (!token) return false;
    const hash = await sha256Hex(token);
    return timingSafeEqualHex(hash, reg.participantTokenHash);
  }

  private async scheduleAlarm(expiresAt: number): Promise<void> {
    await this.ctx.storage.setAlarm(expiresAt);
  }

  async alarm(): Promise<void> {
    const meta = await this.loadMeta().catch(() => null);
    if (meta?.id && this.env?.TOURNAMENT_REGISTRY_DO) {
      try {
        const regStub = this.env.TOURNAMENT_REGISTRY_DO.get(
          this.env.TOURNAMENT_REGISTRY_DO.idFromName("global")
        );
        await regStub.fetch(
          new Request(
            `https://internal/tournaments/${encodeURIComponent(meta.id)}`,
            { method: "DELETE" }
          )
        );
      } catch {
        // Storage wordt ongeacht een eventuele registry-fout definitief gewist
      }
    }
    await this.ctx.storage.deleteAll();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    // Stap 1: Aanmaken
    if (url.pathname === "/create" && request.method === "POST") {
      const existing = await this.loadMeta();
      if (existing) {
        return Response.json(
          { ok: false, error: "ALREADY_EXISTS" },
          { status: 409 }
        );
      }

      const body = (await request.json().catch(() => null)) as
        | (Partial<CreateTournamentInput> & { id?: string })
        | null;
      if (!body) {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      const id = cleanString(body.id, 100) || crypto.randomUUID();
      const title = cleanString(body.title, 100);
      const dateIso = cleanString(body.dateIso, 40);
      const tdId = cleanString(body.tdId, 100).toLowerCase() || undefined;
      const tdDisplayName =
        cleanString(body.tdDisplayName, 60) || "Wedstrijdleider";
      const scoringFormat = body.scoringFormat;
      const rounds = parsePositiveInt(body.rounds);
      const boardsPerRound = parsePositiveInt(body.boardsPerRound);
      const admissionMode: AdmissionMode = body.admissionMode ?? "OPEN";
      const competitionId = cleanString(body.competitionId, 100) || undefined;

      if (
        !title ||
        !dateIso ||
        !scoringFormat ||
        !VALID_SCORING.has(scoringFormat) ||
        rounds === null ||
        boardsPerRound === null ||
        !VALID_ADMISSION.has(admissionMode)
      ) {
        return Response.json(
          { ok: false, error: "INVALID_TOURNAMENT_FIELDS" },
          { status: 400 }
        );
      }

      let maxPairs: number | undefined;
      if (body.maxPairs !== undefined && body.maxPairs !== null) {
        const parsedMax = parsePositiveInt(body.maxPairs);
        if (parsedMax === null) {
          return Response.json(
            { ok: false, error: "INVALID_MAX_PAIRS" },
            { status: 400 }
          );
        }
        maxPairs = parsedMax;
      }

      const rawJoinCode =
        typeof body.joinCode === "string" ? body.joinCode.trim() : "";
      const joinCodeHash = rawJoinCode
        ? await hashCode(rawJoinCode)
        : undefined;

      const tdToken = generateToken("tdk_", 32);
      const tdRecoveryCode = generateReadableCode(10);
      const expiresAt = computeOpenExpiresAt(
        dateIso,
        now,
        this.getMaxOpenRetentionDays()
      );

      const meta: TournamentMeta = {
        id,
        title,
        dateIso,
        scoringFormat: scoringFormat as ScoringFormat,
        rounds,
        boardsPerRound,
        ...(maxPairs !== undefined ? { maxPairs } : {}),
        ...(tdId ? { tdId } : {}),
        tdDisplayName,
        admissionMode,
        status: "OPEN",
        tdTokenHash: await sha256Hex(tdToken),
        tdRecoveryCodeHash: await hashCode(tdRecoveryCode),
        ...(joinCodeHash ? { joinCodeHash } : {}),
        ...(competitionId ? { competitionId } : {}),
        expiresAt,
        createdAt: now,
        updatedAt: now,
      };

      await this.ctx.storage.put({
        [KEY_META]: meta,
        [KEY_REGISTRATIONS]: [],
      });
      await this.scheduleAlarm(expiresAt);

      return Response.json(
        {
          ok: true,
          tournament: toTournamentSummary(meta, { registrations: [] }),
          tdId: meta.tdId ?? null,
          expiresAt,
          tdToken,
          tdRecoveryCode,
        },
        { status: 200 }
      );
    }

    // Superadmin: toernooi definitief verwijderen
    if (url.pathname === "/delete" && request.method === "DELETE") {
      if (!this.isInternalAdmin(request)) {
        return Response.json(
          { ok: false, error: "FORBIDDEN" },
          { status: 403 }
        );
      }
      const metaToDelete = await this.loadMeta();
      if (!metaToDelete) {
        return Response.json(
          { ok: false, error: "TOURNAMENT_NOT_FOUND" },
          { status: 404 }
        );
      }
      const [movement, runtime] = await Promise.all([
        this.loadMovement(),
        this.loadRuntime(),
      ]);
      const tableIds = new Set<string>();
      if (movement?.assignments) {
        for (const a of movement.assignments) {
          if (a.tableId) tableIds.add(a.tableId);
        }
      }
      if (runtime?.tables) {
        for (const tableId of Object.keys(runtime.tables)) {
          if (tableId) tableIds.add(tableId);
        }
      }
      const force = url.searchParams.get("force") === "1";
      if (!force && metaToDelete.status === "RUNNING") {
        const tableDoNames = this.collectTournamentTableDoNames(
          metaToDelete.id,
          movement,
          runtime
        );
        const connectedPlayers = await this.countConnectedPlayers(tableDoNames);
        if (connectedPlayers >= 1) {
          return Response.json(
            {
              ok: false,
              error: "TOURNAMENT_HAS_CONNECTED_PLAYERS",
              connectedPlayers,
            },
            { status: 409 }
          );
        }
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return Response.json({
        ok: true,
        deletedTournamentId: metaToDelete.id,
        tableIds: Array.from(tableIds),
      });
    }

    const meta = await this.loadMeta();
    if (!meta) {
      return Response.json(
        { ok: false, error: "TOURNAMENT_NOT_FOUND" },
        { status: 404 }
      );
    }

    // Superadmin: toernooi overdragen naar andere TD
    if (url.pathname === "/transfer" && request.method === "POST") {
      if (!this.isInternalAdmin(request)) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        newTdId?: unknown;
      } | null;
      const newTdId = cleanString(body?.newTdId, 100).toLowerCase();
      if (!newTdId) {
        return Response.json(
          { ok: false, error: "INVALID_NEW_TD_ID" },
          { status: 400 }
        );
      }
      const previousTdId = meta.tdId ?? null;
      meta.tdId = newTdId;
      meta.updatedAt = now;
      await this.saveMeta(meta);
      const registrations = await this.loadRegistrations();
      return Response.json({
        ok: true,
        tournamentId: meta.id,
        previousTdId,
        newTdId,
        tournament: toTournamentSummary(meta, { registrations }),
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Interne export voor competitie-aggregatie
    if (url.pathname === "/competition-export" && request.method === "GET") {
      if (!this.isInternalAdmin(request)) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const [registrations, results] = await Promise.all([
        this.loadRegistrations(),
        this.loadResults(),
      ]);
      const robotPairIds = new Set(
        registrations.filter((r) => r.isRobot === true).map((r) => r.pairId)
      );
      const filteredResults = results
        ? {
            ...results,
            standings: results.standings.filter(
              (s) => !robotPairIds.has(s.pairId)
            ),
          }
        : null;
      return Response.json({
        ok: true,
        meta: toPublicMeta(meta),
        summary: toTournamentSummary(meta, { registrations }),
        results: filteredResults,
      });
    }

    // Rol-afgeschermde GET /tournaments/:id
    if (url.pathname === "/detail" && request.method === "GET") {
      const registrations = await this.loadRegistrations();
      const isTd = await this.isValidTdToken(meta, request);

      if (isTd) {
        const [movement, boards, pairSeatingObj, runtime, results, integrity] =
          await Promise.all([
            this.loadMovement(),
            this.loadBoards(),
            this.loadPairSeating(),
            this.loadRuntime(),
            this.loadResults(),
            this.loadIntegrity(),
          ]);
        return Response.json({
          ok: true,
          ...serializeTournamentForRole({
            meta,
            registrations,
            movement,
            boards,
            pairSeating: pairSeatingObj?.entries ?? [],
            runtime,
            results,
            integrityAlerts: integrity?.alerts ?? [],
            role: "td",
          }),
        });
      }

      const participant = await this.findParticipantByToken(
        registrations,
        request
      );
      if (participant) {
        const [movement, pairSeatingObj, runtime, results] = await Promise.all([
          this.loadMovement(),
          this.loadPairSeating(),
          this.loadRuntime(),
          this.loadResults(),
        ]);
        return Response.json({
          ok: true,
          ...serializeTournamentForRole({
            meta,
            registrations,
            movement,
            pairSeating: pairSeatingObj?.entries ?? [],
            runtime,
            results,
            role: "participant",
            participantPairId: participant.pairId,
          }),
        });
      }

      // Publieke bezoeker: alleen samenvatting
      return Response.json({
        ok: true,
        ...serializeTournamentForRole({
          meta,
          registrations,
          role: "public",
        }),
      });
    }

    // Spelerstoel / huidige tafeltoewijzing op basis van participantToken (query ?token= of header)
    if (url.pathname === "/player-seat" && request.method === "GET") {
      const rawToken =
        url.searchParams.get("token")?.trim() ||
        request.headers.get("X-Participant-Token")?.trim() ||
        "";
      if (!rawToken) {
        return Response.json(
          { ok: false, error: "MISSING_TOKEN" },
          { status: 400 }
        );
      }

      const registrations = await this.loadRegistrations();
      const tokenHash = await sha256Hex(rawToken);
      const reg = registrations.find((r) =>
        timingSafeEqualHex(tokenHash, r.participantTokenHash)
      );
      if (!reg) {
        return Response.json(
          { ok: false, error: "INVALID_TOKEN" },
          { status: 404 }
        );
      }

      const [movement, pairSeatingObj, runtime] = await Promise.all([
        this.loadMovement(),
        this.loadPairSeating(),
        this.loadRuntime(),
      ]);

      const currentRound = runtime?.currentRound ?? 1;
      const seatEntry = pairSeatingObj?.entries.find(
        (s) => s.pairId === reg.pairId
      );
      const pairNumber = seatEntry?.pairNumber ?? null;

      const matchKeys = new Set<string>([reg.pairId]);
      if (pairNumber !== null) {
        matchKeys.add(String(pairNumber));
      }

      const assignment =
        movement?.assignments.find(
          (a) =>
            a.round === currentRound &&
            (matchKeys.has(a.nsPairId) || matchKeys.has(a.ewPairId))
        ) ?? null;

      const direction: "NS" | "EW" | null = assignment
        ? matchKeys.has(assignment.nsPairId)
          ? "NS"
          : "EW"
        : null;
      const isBye = assignment
        ? assignment.nsPairId === "BYE" || assignment.ewPairId === "BYE"
        : false;
      const seat: "N" | "O" | null =
        direction === "NS" ? "N" : direction === "EW" ? "O" : null;

      return Response.json({
        ok: true,
        tournamentId: meta.id,
        status: meta.status,
        pairId: reg.pairId,
        pairNumber,
        player1Name: reg.player1Name,
        ...(reg.player2Name ? { player2Name: reg.player2Name } : {}),
        round: currentRound,
        tableId: assignment?.tableId ?? null,
        direction,
        seat,
        boardGroup: assignment?.boardGroup ?? null,
        isBye,
        assignment,
      });
    }

    // Stap 1: PATCH toernooi-meta
    if (url.pathname === "/update" && request.method === "PATCH") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      const body = (await request.json().catch(() => null)) as
        | UpdateTournamentInput
        | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      let alarmNeedsUpdate = false;

      if (body.title !== undefined) {
        const title = cleanString(body.title, 100);
        if (!title) {
          return Response.json(
            { ok: false, error: "INVALID_TITLE" },
            { status: 400 }
          );
        }
        meta.title = title;
      }
      if (body.dateIso !== undefined) {
        const dateIso = cleanString(body.dateIso, 40);
        if (!dateIso) {
          return Response.json(
            { ok: false, error: "INVALID_DATE" },
            { status: 400 }
          );
        }
        meta.dateIso = dateIso;
        if (meta.status !== "FINISHED") {
          meta.expiresAt = computeOpenExpiresAt(
            meta.dateIso,
            meta.createdAt,
            this.getMaxOpenRetentionDays()
          );
          alarmNeedsUpdate = true;
        }
      }
      if (body.scoringFormat !== undefined) {
        if (!VALID_SCORING.has(body.scoringFormat)) {
          return Response.json(
            { ok: false, error: "INVALID_SCORING_FORMAT" },
            { status: 400 }
          );
        }
        meta.scoringFormat = body.scoringFormat;
      }
      if (body.rounds !== undefined) {
        const rounds = parsePositiveInt(body.rounds);
        if (rounds === null) {
          return Response.json(
            { ok: false, error: "INVALID_ROUNDS" },
            { status: 400 }
          );
        }
        meta.rounds = rounds;
      }
      if (body.boardsPerRound !== undefined) {
        const boards = parsePositiveInt(body.boardsPerRound);
        if (boards === null) {
          return Response.json(
            { ok: false, error: "INVALID_BOARDS_PER_ROUND" },
            { status: 400 }
          );
        }
        meta.boardsPerRound = boards;
      }
      if (body.maxPairs !== undefined) {
        if (body.maxPairs === null) {
          delete meta.maxPairs;
        } else {
          const maxPairs = parsePositiveInt(body.maxPairs);
          if (maxPairs === null) {
            return Response.json(
              { ok: false, error: "INVALID_MAX_PAIRS" },
              { status: 400 }
            );
          }
          meta.maxPairs = maxPairs;
        }
      }
      if (body.admissionMode !== undefined) {
        if (!VALID_ADMISSION.has(body.admissionMode)) {
          return Response.json(
            { ok: false, error: "INVALID_ADMISSION_MODE" },
            { status: 400 }
          );
        }
        meta.admissionMode = body.admissionMode;
      }
      if (body.joinCode !== undefined) {
        const cleaned =
          typeof body.joinCode === "string" ? body.joinCode.trim() : "";
        if (!cleaned) {
          delete meta.joinCodeHash;
        } else {
          meta.joinCodeHash = await hashCode(cleaned);
        }
      }
      if (body.competitionId !== undefined) {
        if (body.competitionId === null || body.competitionId === "") {
          delete meta.competitionId;
        } else {
          meta.competitionId = cleanString(body.competitionId, 100);
        }
      }
      if (body.status !== undefined) {
        if (!VALID_STATUS.has(body.status)) {
          return Response.json(
            { ok: false, error: "INVALID_STATUS" },
            { status: 400 }
          );
        }
        meta.status = body.status as TournamentStatus;
        if (meta.status === "FINISHED") {
          meta.expiresAt = computeFinishedExpiresAt(
            now,
            this.getFinishedRetentionDays()
          );
        } else {
          meta.expiresAt = computeOpenExpiresAt(
            meta.dateIso,
            Math.max(meta.createdAt, now),
            this.getMaxOpenRetentionDays()
          );
        }
        alarmNeedsUpdate = true;
      }

      meta.updatedAt = now;
      await this.saveMeta(meta);
      if (alarmNeedsUpdate && typeof meta.expiresAt === "number") {
        await this.scheduleAlarm(meta.expiresAt);
      }

      const registrations = await this.loadRegistrations();
      return Response.json({
        ok: true,
        tournament: toTournamentSummary(meta, {
          includePendingCount: true,
          registrations,
        }),
        meta: toPublicMeta(meta),
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Stap 1: Inschrijven
    if (url.pathname === "/register" && request.method === "POST") {
      if (meta.status !== "OPEN") {
        return Response.json(
          { ok: false, error: "REGISTRATION_CLOSED" },
          { status: 409 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        player1Name?: string;
        player2Name?: string;
        joinCode?: string;
      } | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      if (meta.joinCodeHash) {
        const providedJoinCode =
          typeof body.joinCode === "string" ? body.joinCode.trim() : "";
        if (!providedJoinCode) {
          return Response.json(
            { ok: false, error: "INVALID_JOIN_CODE" },
            { status: 403 }
          );
        }
        const providedHash = await hashCode(providedJoinCode);
        if (!timingSafeEqualHex(providedHash, meta.joinCodeHash)) {
          return Response.json(
            { ok: false, error: "INVALID_JOIN_CODE" },
            { status: 403 }
          );
        }
      }

      const registrations = await this.loadRegistrations();
      const counts = countByStatus(registrations);
      if (
        meta.admissionMode === "OPEN" &&
        typeof meta.maxPairs === "number" &&
        counts.approved >= meta.maxPairs
      ) {
        return Response.json(
          { ok: false, error: "TOURNAMENT_FULL" },
          { status: 409 }
        );
      }

      const player1Name = cleanString(body.player1Name, 60);
      if (!player1Name) {
        return Response.json(
          { ok: false, error: "INVALID_PLAYER_NAME" },
          { status: 400 }
        );
      }
      const player2Name = cleanString(body.player2Name, 60);

      const status: RegistrationStatus =
        meta.admissionMode === "OPEN" ? "APPROVED" : "PENDING";
      const pairId = crypto.randomUUID();
      const participantToken = generateToken("ptk_", 32);
      const recoveryCode = generateReadableCode(6);

      const reg: StoredPairRegistration = {
        pairId,
        player1Name,
        ...(player2Name ? { player2Name } : {}),
        status,
        participantTokenHash: await sha256Hex(participantToken),
        recoveryCodeHash: await hashCode(recoveryCode),
        createdAt: now,
        updatedAt: now,
      };

      registrations.push(reg);
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_REGISTRATIONS]: registrations,
        [KEY_META]: meta,
      });

      return Response.json({
        ok: true,
        registration: toPublicRegistration(reg),
        participantToken,
        recoveryCode,
        summary: toTournamentSummary(meta, { registrations }),
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Stap 1: TD schrijft handmatig een paar in (ook bij TD_APPROVAL / CLOSED, vóór RUNNING/FINISHED)
    if (
      url.pathname === "/registrations/by-td" &&
      request.method === "POST"
    ) {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      if (meta.status === "RUNNING" || meta.status === "FINISHED") {
        return Response.json(
          { ok: false, error: "REGISTRATION_CLOSED" },
          { status: 409 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        player1Name?: string;
        player2Name?: string;
        status?: RegistrationStatus;
        isRobot?: boolean;
      } | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      const isRobot = body.isRobot === true;
      const player1Name =
        cleanString(body.player1Name, 60) || (isRobot ? "Robot 1" : "");
      if (!player1Name) {
        return Response.json(
          { ok: false, error: "INVALID_PLAYER_NAME" },
          { status: 400 }
        );
      }
      const player2Name =
        cleanString(body.player2Name, 60) || (isRobot ? "Robot 2" : "");

      const status: RegistrationStatus = isRobot
        ? "APPROVED"
        : body.status ?? "APPROVED";
      if (status !== "APPROVED" && status !== "PENDING") {
        return Response.json(
          { ok: false, error: "INVALID_REGISTRATION_STATUS" },
          { status: 400 }
        );
      }

      const registrations = await this.loadRegistrations();
      const pairId = crypto.randomUUID();
      const participantToken = isRobot ? "" : generateToken("ptk_", 32);
      const recoveryCode = isRobot ? "" : generateReadableCode(6);

      const reg: StoredPairRegistration = {
        pairId,
        player1Name,
        ...(player2Name ? { player2Name } : {}),
        status,
        ...(isRobot ? { isRobot: true } : {}),
        participantTokenHash: isRobot ? "" : await sha256Hex(participantToken),
        recoveryCodeHash: isRobot ? "" : await hashCode(recoveryCode),
        createdAt: now,
        updatedAt: now,
      };

      registrations.push(reg);
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_REGISTRATIONS]: registrations,
        [KEY_META]: meta,
      });

      if (isRobot) {
        return Response.json(
          {
            ok: true,
            registration: toPublicRegistration(reg),
            summary: toTournamentSummary(meta, { registrations }),
            expiresAt: meta.expiresAt ?? null,
          },
          { status: 201 }
        );
      }

      return Response.json(
        {
          ok: true,
          registration: toPublicRegistration(reg),
          participantToken,
          recoveryCode,
          summary: toTournamentSummary(meta, { registrations }),
          expiresAt: meta.expiresAt ?? null,
        },
        { status: 201 }
      );
    }

    // Stap 1: Inschrijving wijzigen/goedkeuren/weigeren/verwijderen
    const regMatch = url.pathname.match(/^\/registrations\/([^/]+)$/);
    if (
      regMatch &&
      (request.method === "PATCH" || request.method === "DELETE")
    ) {
      const pairId = decodeURIComponent(regMatch[1]);
      const registrations = await this.loadRegistrations();
      const regIndex = registrations.findIndex((r) => r.pairId === pairId);
      if (regIndex === -1) {
        return Response.json(
          { ok: false, error: "REGISTRATION_NOT_FOUND" },
          { status: 404 }
        );
      }
      const reg = registrations[regIndex];

      const isTd = await this.isValidTdToken(meta, request);
      const isParticipant = isTd
        ? false
        : await this.isValidParticipantToken(reg, request);

      if (!isTd && !isParticipant) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      if (!isTd && meta.status !== "OPEN") {
        return Response.json(
          { ok: false, error: "REGISTRATION_CLOSED" },
          { status: 409 }
        );
      }

      if (request.method === "DELETE") {
        registrations.splice(regIndex, 1);
        meta.updatedAt = now;
        await this.ctx.storage.put({
          [KEY_REGISTRATIONS]: registrations,
          [KEY_META]: meta,
        });
        return Response.json({
          ok: true,
          deletedPairId: pairId,
          summary: toTournamentSummary(meta, { registrations }),
          expiresAt: meta.expiresAt ?? null,
        });
      }

      const body = (await request.json().catch(() => null)) as {
        player1Name?: string;
        player2Name?: string | null;
        status?: RegistrationStatus;
      } | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      if (body.status !== undefined) {
        if (!isTd) {
          return Response.json(
            { ok: false, error: "FORBIDDEN" },
            { status: 403 }
          );
        }
        if (!VALID_REG_STATUS.has(body.status)) {
          return Response.json(
            { ok: false, error: "INVALID_REGISTRATION_STATUS" },
            { status: 400 }
          );
        }
        reg.status = body.status;
      }

      if (body.player1Name !== undefined) {
        const p1 = cleanString(body.player1Name, 60);
        if (!p1) {
          return Response.json(
            { ok: false, error: "INVALID_PLAYER_NAME" },
            { status: 400 }
          );
        }
        reg.player1Name = p1;
      }

      if (body.player2Name !== undefined) {
        if (body.player2Name === null) {
          delete reg.player2Name;
        } else {
          const p2 = cleanString(body.player2Name, 60);
          if (!p2) delete reg.player2Name;
          else reg.player2Name = p2;
        }
      }

      reg.updatedAt = now;
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_REGISTRATIONS]: registrations,
        [KEY_META]: meta,
      });

      return Response.json({
        ok: true,
        registration: toPublicRegistration(reg),
        summary: toTournamentSummary(meta, { registrations }),
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Herstelcode
    if (url.pathname === "/recover" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        role?: string;
        recoveryCode?: string;
      } | null;
      if (
        !body ||
        (body.role !== "participant" && body.role !== "td") ||
        typeof body.recoveryCode !== "string" ||
        !body.recoveryCode.trim()
      ) {
        return Response.json(
          { ok: false, error: "INVALID_RECOVERY_CODE" },
          { status: 401 }
        );
      }

      const providedHash = await hashCode(body.recoveryCode);
      const registrations = await this.loadRegistrations();

      if (body.role === "td") {
        if (!timingSafeEqualHex(providedHash, meta.tdRecoveryCodeHash)) {
          return Response.json(
            { ok: false, error: "INVALID_RECOVERY_CODE" },
            { status: 401 }
          );
        }
        const newTdToken = generateToken("tdk_", 32);
        meta.tdTokenHash = await sha256Hex(newTdToken);
        meta.updatedAt = now;
        await this.saveMeta(meta);

        return Response.json({
          ok: true,
          role: "td",
          tdToken: newTdToken,
          tournament: toTournamentSummary(meta, {
            includePendingCount: true,
            registrations,
          }),
        });
      }

      const reg = registrations.find((r) =>
        timingSafeEqualHex(providedHash, r.recoveryCodeHash)
      );
      if (!reg) {
        return Response.json(
          { ok: false, error: "INVALID_RECOVERY_CODE" },
          { status: 401 }
        );
      }

      const newParticipantToken = generateToken("ptk_", 32);
      reg.participantTokenHash = await sha256Hex(newParticipantToken);
      reg.updatedAt = now;
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_REGISTRATIONS]: registrations,
        [KEY_META]: meta,
      });

      return Response.json({
        ok: true,
        role: "participant",
        pairId: reg.pairId,
        participantToken: newParticipantToken,
        registration: toPublicRegistration(reg),
      });
    }

    // Stap 2: Schema kiezen / inlezen
    if (url.pathname === "/movement" && request.method === "PUT") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      const type = body.type;
      const name = cleanString(body.name, 120);
      const totalPairs = parsePositiveInt(body.totalPairs);
      const rounds = parsePositiveInt(body.rounds);
      const boardsPerRound = parsePositiveInt(body.boardsPerRound);
      const isOdd =
        typeof body.isOdd === "boolean"
          ? body.isOdd
          : totalPairs !== null
            ? totalPairs % 2 === 1
            : false;

      if (
        typeof type !== "string" ||
        !VALID_MOVEMENT_TYPES.has(type) ||
        !name ||
        totalPairs === null ||
        rounds === null ||
        boardsPerRound === null ||
        !Array.isArray(body.assignments) ||
        body.assignments.length === 0
      ) {
        return Response.json(
          { ok: false, error: "INVALID_MOVEMENT" },
          { status: 400 }
        );
      }

      const assignments: MovementAssignment[] = [];
      for (const raw of body.assignments) {
        if (!raw || typeof raw !== "object") {
          return Response.json(
            { ok: false, error: "INVALID_MOVEMENT_ASSIGNMENT" },
            { status: 400 }
          );
        }
        const a = raw as Record<string, unknown>;
        const round = parsePositiveInt(a.round);
        const tableId = cleanString(a.tableId, 40);
        const nsPairId = parsePairRef(a.nsPairId);
        const ewPairId = parsePairRef(a.ewPairId);
        const boardGroup =
          typeof a.boardGroup === "number" && Number.isFinite(a.boardGroup)
            ? a.boardGroup
            : cleanString(a.boardGroup, 40);
        if (
          round === null ||
          !tableId ||
          !nsPairId ||
          !ewPairId ||
          boardGroup === ""
        ) {
          return Response.json(
            { ok: false, error: "INVALID_MOVEMENT_ASSIGNMENT" },
            { status: 400 }
          );
        }
        assignments.push({ round, tableId, nsPairId, ewPairId, boardGroup });
      }

      const movement: StoredMovement = {
        type: type as MovementType,
        name,
        totalPairs,
        isOdd,
        rounds,
        boardsPerRound,
        assignments,
        updatedAt: now,
      };
      meta.rounds = rounds;
      meta.boardsPerRound = boardsPerRound;
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_MOVEMENT]: movement,
        [KEY_META]: meta,
      });

      const registrations = await this.loadRegistrations();
      return Response.json({
        ok: true,
        movement,
        summary: toTournamentSummary(meta, {
          includePendingCount: true,
          registrations,
        }),
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Stap 3: Spellen maken / laden
    if (url.pathname === "/boards" && request.method === "PUT") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }
      const source = body.source;
      const count = parsePositiveInt(body.count);
      if (
        typeof source !== "string" ||
        !VALID_BOARD_SOURCES.has(source) ||
        count === null
      ) {
        return Response.json(
          { ok: false, error: "INVALID_BOARDS" },
          { status: 400 }
        );
      }
      const pbnText =
        typeof body.pbnText === "string" ? body.pbnText : undefined;
      const ddResults =
        body.ddResults &&
        typeof body.ddResults === "object" &&
        !Array.isArray(body.ddResults)
          ? (body.ddResults as Record<number, unknown>)
          : undefined;

      const boards: StoredBoards = {
        source: source as BoardSource,
        count,
        ...(pbnText !== undefined ? { pbnText } : {}),
        ...(ddResults !== undefined ? { ddResults } : {}),
        updatedAt: now,
      };
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_BOARDS]: boards,
        [KEY_META]: meta,
      });

      return Response.json({ ok: true, boards });
    }

    // Stap 4: Paren indelen incl. oneven / "BYE"
    if (url.pathname === "/seating" && request.method === "PUT") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as unknown;
      const rawEntries = Array.isArray(body)
        ? body
        : body &&
            typeof body === "object" &&
            Array.isArray((body as { pairSeating?: unknown }).pairSeating)
          ? (body as { pairSeating: unknown[] }).pairSeating
          : body &&
              typeof body === "object" &&
              Array.isArray((body as { entries?: unknown }).entries)
            ? (body as { entries: unknown[] }).entries
            : null;

      if (!rawEntries || rawEntries.length === 0) {
        return Response.json(
          { ok: false, error: "INVALID_SEATING" },
          { status: 400 }
        );
      }

      const registrations = await this.loadRegistrations();
      const regById = new Map(registrations.map((r) => [r.pairId, r]));
      const approvedIds = new Set(
        registrations
          .filter((r) => r.status === "APPROVED")
          .map((r) => r.pairId)
      );
      const seenNumbers = new Set<number>();
      const seenPairIds = new Set<string>();
      const entries: PairSeatingEntry[] = [];

      for (const raw of rawEntries) {
        if (!raw || typeof raw !== "object") {
          return Response.json(
            { ok: false, error: "INVALID_SEATING_ENTRY" },
            { status: 400 }
          );
        }
        const e = raw as Record<string, unknown>;
        const pairNumber = parsePositiveInt(e.pairNumber);
        const pairId = parsePairRef(e.pairId);
        if (pairNumber === null || !pairId) {
          return Response.json(
            { ok: false, error: "INVALID_SEATING_ENTRY" },
            { status: 400 }
          );
        }
        if (seenNumbers.has(pairNumber)) {
          return Response.json(
            { ok: false, error: "DUPLICATE_PAIR_NUMBER" },
            { status: 400 }
          );
        }
        if (pairId !== "BYE") {
          if (!approvedIds.has(pairId)) {
            return Response.json(
              { ok: false, error: "PAIR_NOT_APPROVED", pairId },
              { status: 400 }
            );
          }
          if (seenPairIds.has(pairId)) {
            return Response.json(
              { ok: false, error: "DUPLICATE_PAIR_ID" },
              { status: 400 }
            );
          }
          seenPairIds.add(pairId);
        }
        seenNumbers.add(pairNumber);
        const isRobot = pairId !== "BYE" && regById.get(pairId)?.isRobot === true;
        entries.push({
          pairNumber,
          pairId,
          ...(isRobot ? { isRobot: true } : {}),
        });
      }

      entries.sort((a, b) => a.pairNumber - b.pairNumber);
      const seating: StoredPairSeating = { entries, updatedAt: now };
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_PAIR_SEATING]: seating,
        [KEY_META]: meta,
      });

      return Response.json({
        ok: true,
        pairSeating: entries,
        updatedAt: seating.updatedAt,
      });
    }

    // Stap 4: Start toernooi
    if (url.pathname === "/start" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const [movement, boards, seatingObj, registrations] = await Promise.all([
        this.loadMovement(),
        this.loadBoards(),
        this.loadPairSeating(),
        this.loadRegistrations(),
      ]);

      if (!movement) {
        return Response.json(
          { ok: false, error: "MISSING_MOVEMENT" },
          { status: 409 }
        );
      }
      if (!boards) {
        return Response.json(
          { ok: false, error: "MISSING_BOARDS" },
          { status: 409 }
        );
      }
      if (!seatingObj || seatingObj.entries.length === 0) {
        return Response.json(
          { ok: false, error: "MISSING_SEATING" },
          { status: 409 }
        );
      }

      const runtime: StoredRuntime = {
        currentRound: 1,
        pausedAll: false,
        tables: buildRoundTables(movement, 1),
        reviewFlags: [],
        updatedAt: now,
      };
      meta.status = "RUNNING";
      meta.updatedAt = now;

      await this.ctx.storage.put({
        [KEY_RUNTIME]: runtime,
        [KEY_META]: meta,
      });

      await this.prepareRoundTables(
        meta.id,
        movement,
        seatingObj.entries,
        registrations,
        1
      );

      return Response.json({
        ok: true,
        tournament: toTournamentSummary(meta, {
          includePendingCount: true,
          registrations,
        }),
        runtime,
        expiresAt: meta.expiresAt ?? null,
      });
    }

    // Stap 5: Ronde vooruitzetten
    const advanceMatch = url.pathname.match(/^\/rounds\/(\d+)\/advance$/);
    if (advanceMatch && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const round = parsePositiveInt(advanceMatch[1]);
      if (round === null) {
        return Response.json(
          { ok: false, error: "INVALID_ROUND" },
          { status: 400 }
        );
      }
      const [movement, existingRuntime, seatingObj, registrations] =
        await Promise.all([
          this.loadMovement(),
          this.loadRuntime(),
          this.loadPairSeating(),
          this.loadRegistrations(),
        ]);
      const runtime: StoredRuntime = {
        currentRound: round,
        pausedAll: existingRuntime?.pausedAll ?? false,
        ...(existingRuntime?.pauseReason
          ? { pauseReason: existingRuntime.pauseReason }
          : {}),
        tables: buildRoundTables(movement, round),
        reviewFlags: existingRuntime?.reviewFlags ?? [],
        updatedAt: now,
      };
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_RUNTIME]: runtime,
        [KEY_META]: meta,
      });
      await this.prepareRoundTables(
        meta.id,
        movement,
        seatingObj?.entries ?? [],
        registrations,
        round
      );
      return Response.json({ ok: true, runtime });
    }

    // Stap 5: Pauzeren
    if (url.pathname === "/runtime/pause" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "NOT_RUNNING" },
          { status: 409 }
        );
      }
      const body = (await request.json().catch(() => ({}))) as {
        tableId?: string;
        reason?: string;
      };
      const tableId = cleanString(body.tableId, 40);
      const reason = cleanString(body.reason, 200) || undefined;

      if (tableId) {
        const current = runtime.tables[tableId] ?? { status: "READY" };
        runtime.tables[tableId] = {
          ...current,
          status: "PAUSED",
          ...(reason ? { pausedReason: reason } : {}),
        };
      } else {
        runtime.pausedAll = true;
        if (reason) runtime.pauseReason = reason;
        else delete runtime.pauseReason;
      }
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);

      const prefix = `${meta.id}-`;
      const targetTableDoNames = tableId
        ? [tableId.startsWith(prefix) ? tableId : `${prefix}${tableId}`]
        : this.collectCurrentRoundTableDoNames(
            meta.id,
            await this.loadMovement(),
            runtime
          );
      await this.notifyTablePauseState(targetTableDoNames, "pause", reason);

      return Response.json({ ok: true, runtime });
    }

    // Stap 5: Hervatten
    if (url.pathname === "/runtime/resume" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "NOT_RUNNING" },
          { status: 409 }
        );
      }
      const body = (await request.json().catch(() => ({}))) as {
        tableId?: string;
      };
      const tableId = cleanString(body.tableId, 40);

      if (tableId) {
        const current = runtime.tables[tableId] ?? { status: "READY" };
        delete current.pausedReason;
        runtime.tables[tableId] = { ...current, status: "PLAYING" };
      } else {
        runtime.pausedAll = false;
        delete runtime.pauseReason;
      }
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);

      const prefix = `${meta.id}-`;
      const targetTableDoNames = tableId
        ? [tableId.startsWith(prefix) ? tableId : `${prefix}${tableId}`]
        : this.collectCurrentRoundTableDoNames(
            meta.id,
            await this.loadMovement(),
            runtime
          );
      await this.notifyTablePauseState(targetTableDoNames, "resume");

      return Response.json({ ok: true, runtime });
    }

    // Stap 5: Speler vervangen
    if (url.pathname === "/runtime/substitute" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "NOT_RUNNING" },
          { status: 409 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        tableId?: string;
        seat?: string;
        newName?: string;
      } | null;
      const tableId = cleanString(body?.tableId, 40);
      const seat = cleanString(body?.seat, 4).toUpperCase();
      const newName = cleanString(body?.newName, 60);
      if (!tableId || !VALID_SEATS.has(seat) || !newName) {
        return Response.json(
          { ok: false, error: "INVALID_SUBSTITUTION" },
          { status: 400 }
        );
      }
      const current = runtime.tables[tableId] ?? { status: "READY" };
      runtime.tables[tableId] = {
        ...current,
        substitutions: {
          ...(current.substitutions ?? {}),
          [seat as SeatLabel]: newName,
        },
      };
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, runtime });
    }

    // Stap 5: Tafel resetten
    if (url.pathname === "/runtime/reset-table" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "NOT_RUNNING" },
          { status: 409 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        tableId?: string;
      } | null;
      const tableId = cleanString(body?.tableId, 40);
      if (!tableId) {
        return Response.json(
          { ok: false, error: "INVALID_TABLE_ID" },
          { status: 400 }
        );
      }
      runtime.tables[tableId] = {
        status: "READY",
        lastResetAt: now,
      };
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, runtime });
    }

    // TD-mededeling broadcasten naar alle tafels van het toernooi
    if (url.pathname === "/broadcast" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        text?: unknown;
      } | null;
      if (typeof body?.text !== "string" || !body.text.trim()) {
        return Response.json(
          { ok: false, error: "EMPTY_MESSAGE" },
          { status: 400 }
        );
      }
      if (body.text.trim().length > 280) {
        return Response.json(
          { ok: false, error: "MESSAGE_TOO_LONG" },
          { status: 400 }
        );
      }
      const text = sanitizeChatText(body.text, 280);
      if (!text) {
        return Response.json(
          { ok: false, error: "EMPTY_MESSAGE" },
          { status: 400 }
        );
      }
      const announcement: TdAnnouncement = {
        id: `ann_${crypto.randomUUID()}`,
        text,
        ts: now,
        type: "broadcast",
      };
      const [movement, existingRuntime] = await Promise.all([
        this.loadMovement(),
        this.loadRuntime(),
      ]);
      const runtime: StoredRuntime = existingRuntime
        ? { ...existingRuntime, lastAnnouncement: announcement, updatedAt: now }
        : {
            currentRound: 1,
            pausedAll: false,
            tables: buildRoundTables(movement, 1),
            reviewFlags: [],
            lastAnnouncement: announcement,
            updatedAt: now,
          };
      await this.saveRuntime(runtime);
      const tableDoNames = this.collectTournamentTableDoNames(
        meta.id,
        movement,
        runtime
      );
      const deliveredTables = await this.notifyTableAnnouncement(
        tableDoNames,
        announcement
      );
      return Response.json({ ok: true, announcement, deliveredTables });
    }

    // Actieve TD-mededeling wissen op het toernooi en alle actieve tafels van de huidige ronde
    if (url.pathname === "/broadcast" && request.method === "DELETE") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const [movement, existingRuntime] = await Promise.all([
        this.loadMovement(),
        this.loadRuntime(),
      ]);
      let runtime = existingRuntime;
      if (existingRuntime && existingRuntime.lastAnnouncement !== undefined) {
        const { lastAnnouncement: _removed, ...rest } = existingRuntime;
        runtime = { ...rest, updatedAt: now };
        await this.saveRuntime(runtime);
      }
      const tableDoNames = this.collectCurrentRoundTableDoNames(
        meta.id,
        movement,
        runtime
      );
      const clearedTables = await this.notifyTableAnnouncementClear(tableDoNames);
      return Response.json({ ok: true, clearedTables });
    }

    // Toernooi herstarten met verplichte boodschap
    if (url.pathname === "/runtime/restart" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        message?: unknown;
      } | null;
      if (typeof body?.message !== "string" || !body.message.trim()) {
        return Response.json(
          { ok: false, error: "MESSAGE_REQUIRED" },
          { status: 400 }
        );
      }
      if (body.message.trim().length > 280) {
        return Response.json(
          { ok: false, error: "MESSAGE_TOO_LONG" },
          { status: 400 }
        );
      }
      const text = sanitizeChatText(body.message, 280);
      if (!text) {
        return Response.json(
          { ok: false, error: "MESSAGE_REQUIRED" },
          { status: 400 }
        );
      }
      const [movement, existingRuntime] = await Promise.all([
        this.loadMovement(),
        this.loadRuntime(),
      ]);
      const announcement: TdAnnouncement = {
        id: `ann_${crypto.randomUUID()}`,
        text,
        ts: now,
        type: "restart",
      };
      const tableDoNames = this.collectTournamentTableDoNames(
        meta.id,
        movement,
        existingRuntime
      );
      await this.notifyTableAnnouncement(tableDoNames, announcement);
      const runtime: StoredRuntime = {
        currentRound: 1,
        pausedAll: false,
        tables: buildRoundTables(movement, 1),
        reviewFlags: [],
        lastAnnouncement: announcement,
        updatedAt: now,
      };
      meta.status = "RUNNING";
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_RUNTIME]: runtime,
        [KEY_META]: meta,
      });
      return Response.json({ ok: true, announcement, runtime });
    }

    // Stap 5: Arbitrage review-flags
    if (url.pathname === "/flags" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        const participantTok = request.headers.get("X-Participant-Token")?.trim() ?? "";
        const tdTok = request.headers.get("X-TD-Token")?.trim() ?? "";
        if (participantTok || tdTok.startsWith("ptk_")) {
          return Response.json(
            {
              ok: false,
              error: "WRONG_TOKEN_TYPE",
              message:
                "Gebruik POST /tables/:tableId/td-call of /tournaments/:id/td-call voor speler-oproepen met X-Participant-Token",
            },
            { status: 401 }
          );
        }
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime =
        (await this.loadRuntime()) ?? {
          currentRound: 1,
          pausedAll: false,
          tables: {},
          reviewFlags: [],
          updatedAt: now,
        };
      const body = (await request.json().catch(() => null)) as {
        tableId?: string;
        round?: number;
        board?: number;
        reason?: string;
      } | null;
      const tableId = cleanString(body?.tableId, 40);
      const round = parsePositiveInt(body?.round ?? runtime.currentRound);
      const reason = cleanString(body?.reason, 300);
      if (!tableId || round === null || !reason) {
        return Response.json(
          { ok: false, error: "INVALID_FLAG" },
          { status: 400 }
        );
      }
      const board =
        body?.board !== undefined ? parsePositiveInt(body.board) : null;
      const flag: ReviewFlag = {
        id: crypto.randomUUID(),
        tableId,
        round,
        ...(board !== null ? { board } : {}),
        reason,
        status: "OPEN",
        createdAt: now,
      };
      runtime.reviewFlags.push(flag);
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, flag, runtime });
    }

    const flagMatch = url.pathname.match(/^\/flags\/([^/]+)$/);
    if (flagMatch && request.method === "PATCH") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "FLAG_NOT_FOUND" },
          { status: 404 }
        );
      }
      const flagId = decodeURIComponent(flagMatch[1]);
      const flag = runtime.reviewFlags.find((f) => f.id === flagId);
      if (!flag) {
        return Response.json(
          { ok: false, error: "FLAG_NOT_FOUND" },
          { status: 404 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        status?: string;
        resolution?: string;
      } | null;
      if (body?.status !== undefined) {
        if (!VALID_FLAG_STATUS.has(body.status)) {
          return Response.json(
            { ok: false, error: "INVALID_FLAG_STATUS" },
            { status: 400 }
          );
        }
        flag.status = body.status as ReviewFlagStatus;
      }
      if (body?.resolution !== undefined) {
        const resText = cleanString(body.resolution, 300);
        if (resText) flag.resolution = resText;
        else delete flag.resolution;
      }
      flag.updatedAt = now;
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, flag, runtime });
    }

    // Verificatie van expliciet TD-token (tdk_...) door gekoppelde TableObject-instanties
    if (url.pathname === "/verify-td-token" && request.method === "POST") {
      const tdToken = request.headers.get("X-TD-Token")?.trim() ?? "";
      if (!tdToken || !tdToken.startsWith("tdk_")) {
        return Response.json(
          { ok: false, error: "INVALID_TD_TOKEN" },
          { status: 401 }
        );
      }
      const hash = await sha256Hex(tdToken);
      if (!timingSafeEqualHex(hash, meta.tdTokenHash)) {
        return Response.json(
          { ok: false, error: "INVALID_TD_TOKEN" },
          { status: 401 }
        );
      }
      return Response.json({
        ok: true,
        tournamentId: meta.id,
        tdDisplayName: meta.tdDisplayName,
      });
    }

    // Speler-oproep naar TD / arbiter vanaf een gekoppelde toernooitafel
    if (url.pathname === "/td-call" && request.method === "POST") {
      const participantToken = request.headers.get("X-Participant-Token")?.trim() ?? "";
      if (!participantToken) {
        return Response.json(
          { ok: false, error: "MISSING_TOKEN" },
          { status: 401 }
        );
      }
      if (!participantToken.startsWith("ptk_")) {
        return Response.json(
          { ok: false, error: "WRONG_TOKEN_TYPE", expected: "ptk_..." },
          { status: 401 }
        );
      }
      const registrations = await this.loadRegistrations();
      const participant = await this.findParticipantByToken(registrations, request);
      if (!participant) {
        return Response.json(
          { ok: false, error: "TOKEN_NOT_FOUND", tournamentId: meta.id },
          { status: 401 }
        );
      }
      if (participant.status !== "APPROVED") {
        return Response.json(
          { ok: false, error: "PARTICIPANT_NOT_APPROVED" },
          { status: 403 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        flagId?: string;
        tableId?: string;
        round?: number;
        board?: number;
        seat?: string;
        reason?: string;
        note?: string;
        createdAt?: number;
      } | null;

      const tableId = cleanString(body?.tableId, 80);
      if (tableId) {
        const prefixMatch = tableId.match(/^(.+)-T(\d+)$/i);
        if (prefixMatch && prefixMatch[1] !== meta.id) {
          return Response.json(
            {
              ok: false,
              error: "TOURNAMENT_MISMATCH",
              tournamentId: meta.id,
              bodyTournamentId: prefixMatch[1],
            },
            { status: 401 }
          );
        }
      }
      const round = parsePositiveInt(body?.round ?? 1);
      const reason = cleanString(body?.reason, 140);
      if (!tableId || round === null || !reason) {
        return Response.json(
          { ok: false, error: "INVALID_TD_CALL" },
          { status: 400 }
        );
      }

      const board =
        body?.board !== undefined && Number.isInteger(body.board) && body.board >= 0
          ? body.board
          : undefined;
      const note = cleanString(body?.note, 300) ?? undefined;
      const rawSeat = typeof body?.seat === "string" ? body.seat.trim().toUpperCase() : "";
      const seat =
        rawSeat === "N" || rawSeat === "O" || rawSeat === "Z" || rawSeat === "W" || rawSeat === "E" || rawSeat === "S"
          ? (rawSeat as ReviewFlag["seat"])
          : undefined;
      const flagId = cleanString(body?.flagId, 80) ?? crypto.randomUUID();
      const createdAt =
        typeof body?.createdAt === "number" && Number.isFinite(body.createdAt)
          ? body.createdAt
          : now;

      const runtime =
        (await this.loadRuntime()) ?? {
          currentRound: round,
          pausedAll: false,
          tables: {},
          reviewFlags: [],
          updatedAt: now,
        };

      const flag: ReviewFlag = {
        id: flagId,
        tableId,
        round,
        ...(board !== undefined ? { board } : {}),
        ...(seat !== undefined ? { seat } : {}),
        reason,
        ...(note !== undefined ? { note } : {}),
        status: "OPEN",
        source: "player",
        createdByPairId: participant.pairId,
        createdAt,
      };
      runtime.reviewFlags.push(flag);
      runtime.updatedAt = now;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, flag, runtime });
    }

    // Lichte TD-only integriteitssignalen (apparaat-overlap & focusverlies).
    // Geen ruwe IP's opslaan; nooit automatisch blokkeren of aan spelers tonen.
    if (url.pathname === "/integrity-signal" && request.method === "POST") {
      const participantToken = request.headers.get("X-Participant-Token")?.trim() ?? "";
      if (!participantToken) {
        return Response.json(
          { ok: false, error: "MISSING_TOKEN" },
          { status: 401 }
        );
      }
      if (!participantToken.startsWith("ptk_")) {
        return Response.json(
          { ok: false, error: "WRONG_TOKEN_TYPE", expected: "ptk_..." },
          { status: 401 }
        );
      }
      const registrations = await this.loadRegistrations();
      const participant = await this.findParticipantByToken(registrations, request);
      if (!participant) {
        return Response.json(
          { ok: false, error: "TOKEN_NOT_FOUND", tournamentId: meta.id },
          { status: 401 }
        );
      }
      if (participant.status !== "APPROVED") {
        return Response.json(
          { ok: false, error: "PARTICIPANT_NOT_APPROVED" },
          { status: 403 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        type?: unknown;
        tableId?: unknown;
        boardNo?: unknown;
        seatLabel?: unknown;
        seat?: unknown;
        deviceId?: unknown;
        deviceSignature?: unknown;
        awayCount?: unknown;
        awayMs?: unknown;
      } | null;

      const signalType = body?.type;
      if (signalType !== "device" && signalType !== "focus_loss") {
        return Response.json(
          { ok: false, error: "INVALID_INTEGRITY_SIGNAL" },
          { status: 400 }
        );
      }

      const tableId = cleanString(body?.tableId, 80) || undefined;
      const boardNo =
        typeof body?.boardNo === "number" &&
        Number.isInteger(body.boardNo) &&
        body.boardNo >= 0
          ? body.boardNo
          : undefined;
      const deviceId = cleanString(body?.deviceId, 80) || undefined;
      const deviceSignature =
        cleanString(body?.deviceSignature, 32) || undefined;
      const awayCount =
        typeof body?.awayCount === "number" &&
        Number.isFinite(body.awayCount) &&
        body.awayCount >= 0
          ? Math.floor(body.awayCount)
          : undefined;
      const awayMs =
        typeof body?.awayMs === "number" &&
        Number.isFinite(body.awayMs) &&
        body.awayMs >= 0
          ? Math.floor(body.awayMs)
          : undefined;

      if (signalType === "device" && !deviceId && !deviceSignature) {
        return Response.json(
          { ok: false, error: "MISSING_DEVICE_IDENTIFIER" },
          { status: 400 }
        );
      }

      // Bepaal seatLabel (optioneel uit body, anders afgeleid uit huidige indeling)
      const rawSeat =
        typeof body?.seatLabel === "string"
          ? body.seatLabel.trim().toUpperCase()
          : typeof body?.seat === "string"
            ? body.seat.trim().toUpperCase()
            : "";
      let seatLabel =
        rawSeat === "O"
          ? "E"
          : rawSeat === "Z"
            ? "S"
            : VALID_SEATS.has(rawSeat)
              ? rawSeat
              : "";

      if (!seatLabel) {
        const [movement, pairSeatingObj, runtime] = await Promise.all([
          this.loadMovement(),
          this.loadPairSeating(),
          this.loadRuntime(),
        ]);
        const currentRound = runtime?.currentRound ?? 1;
        const seatEntry = pairSeatingObj?.entries.find(
          (s) => s.pairId === participant.pairId
        );
        const matchKeys = new Set<string>([participant.pairId]);
        if (seatEntry) matchKeys.add(String(seatEntry.pairNumber));
        const assignment = movement?.assignments.find(
          (a) =>
            a.round === currentRound &&
            (matchKeys.has(a.nsPairId) || matchKeys.has(a.ewPairId))
        );
        seatLabel = assignment
          ? matchKeys.has(assignment.nsPairId)
            ? "N"
            : "E"
          : "?";
      }

      const playerKey = `${participant.pairId}:${seatLabel}`;
      const regByPairId = new Map(registrations.map((r) => [r.pairId, r]));
      const playerName = (pairId: string, sLabel: string): string | undefined => {
        const reg = regByPairId.get(pairId);
        if (!reg) return undefined;
        if (sLabel === "S" || sLabel === "W") {
          return reg.player2Name || reg.player1Name;
        }
        return reg.player1Name;
      };

      const integrity: StoredIntegrity = (await this.loadIntegrity()) ?? {
        devices: {},
        alerts: [],
        updatedAt: now,
      };

      if (signalType === "device") {
        const prev = integrity.devices[playerKey];
        const nextRecord: IntegrityDeviceRecord = {
          pairId: participant.pairId,
          seatLabel,
          ...(deviceId
            ? { deviceId }
            : prev?.deviceId
              ? { deviceId: prev.deviceId }
              : {}),
          ...(deviceSignature
            ? { deviceSignature }
            : prev?.deviceSignature
              ? { deviceSignature: prev.deviceSignature }
              : {}),
          ...(tableId ? { tableId } : prev?.tableId ? { tableId: prev.tableId } : {}),
          ...(boardNo !== undefined
            ? { boardNo }
            : prev?.boardNo !== undefined
              ? { boardNo: prev.boardNo }
              : {}),
          updatedAt: now,
        };
        integrity.devices[playerKey] = nextRecord;

        for (const [otherKey, other] of Object.entries(integrity.devices)) {
          if (otherKey === playerKey) continue;
          const sameDeviceId = Boolean(
            nextRecord.deviceId &&
              other.deviceId &&
              nextRecord.deviceId === other.deviceId
          );
          const sameSignature = Boolean(
            nextRecord.deviceSignature &&
              other.deviceSignature &&
              nextRecord.deviceSignature === other.deviceSignature
          );
          if (!sameDeviceId && !sameSignature) continue;

          const code = sameDeviceId ? "SAME_BROWSER" : "SIMILAR_DEVICE";
          const severity = sameDeviceId ? "high" : "low";
          const sortedPair = [playerKey, otherKey].sort();
          const alertId = `${code}:${sortedPair[0]}|${sortedPair[1]}`;
          const pNameA = playerName(participant.pairId, seatLabel);
          const pNameB = playerName(other.pairId, other.seatLabel);
          const players = [
            {
              pairId: participant.pairId,
              seatLabel,
              ...(pNameA ? { name: pNameA } : {}),
            },
            {
              pairId: other.pairId,
              seatLabel: other.seatLabel,
              ...(pNameB ? { name: pNameB } : {}),
            },
          ].sort((a, b) =>
            `${a.pairId}:${a.seatLabel}`.localeCompare(`${b.pairId}:${b.seatLabel}`)
          );

          this.upsertIntegrityAlert(
            integrity,
            {
              id: alertId,
              code,
              severity,
              players,
              ...(tableId ? { tableId } : {}),
              ...(boardNo !== undefined ? { boardNo } : {}),
            },
            now
          );
        }
      } else {
        // focus_loss
        const alertId = `FOCUS_LOSS:${playerKey}:${tableId ?? ""}:${boardNo ?? ""}`;
        const pName = playerName(participant.pairId, seatLabel);
        this.upsertIntegrityAlert(
          integrity,
          {
            id: alertId,
            code: "FOCUS_LOSS",
            severity: "low",
            players: [
              {
                pairId: participant.pairId,
                seatLabel,
                ...(pName ? { name: pName } : {}),
              },
            ],
            ...(tableId ? { tableId } : {}),
            ...(boardNo !== undefined ? { boardNo } : {}),
            ...(awayCount !== undefined ? { awayCount } : {}),
            ...(awayMs !== undefined ? { awayMs } : {}),
          },
          now
        );
      }

      integrity.updatedAt = now;
      await this.saveIntegrity(integrity);

      // Antwoord bevat bewust geen alerts of gegevens van andere spelers.
      return Response.json({ ok: true });
    }

    // TD markeert een actieve speler-oproep op een tafel als afgehandeld
    if (url.pathname === "/td-call/resolve" && request.method === "POST") {
      const tdToken = request.headers.get("X-TD-Token")?.trim() ?? "";
      if (!tdToken || !tdToken.startsWith("tdk_")) {
        return Response.json(
          { ok: false, error: "INVALID_TD_TOKEN" },
          { status: 401 }
        );
      }
      const tdHash = await sha256Hex(tdToken);
      if (!timingSafeEqualHex(tdHash, meta.tdTokenHash)) {
        return Response.json(
          { ok: false, error: "INVALID_TD_TOKEN" },
          { status: 401 }
        );
      }

      const runtime = await this.loadRuntime();
      if (!runtime) {
        return Response.json(
          { ok: false, error: "TD_CALL_NOT_FOUND" },
          { status: 404 }
        );
      }

      const body = (await request.json().catch(() => null)) as {
        flagId?: string;
        tableId?: string;
        shortTableId?: string;
        resolution?: string;
        resolvedAt?: number;
      } | null;

      const flagId = cleanString(body?.flagId, 80);
      const tableId = cleanString(body?.tableId, 80);
      const shortTableId = cleanString(body?.shortTableId, 80);
      const resolution = cleanString(body?.resolution, 300) ?? undefined;
      const resolvedAt =
        typeof body?.resolvedAt === "number" && Number.isFinite(body.resolvedAt)
          ? body.resolvedAt
          : now;

      let flag: ReviewFlag | undefined;
      if (flagId) {
        flag = runtime.reviewFlags.find((f) => f.id === flagId);
      }
      if (!flag && (tableId || shortTableId)) {
        for (let i = runtime.reviewFlags.length - 1; i >= 0; i--) {
          const candidate = runtime.reviewFlags[i];
          if (candidate.status !== "OPEN") continue;
          if (
            (tableId && candidate.tableId === tableId) ||
            (shortTableId && candidate.tableId === shortTableId)
          ) {
            flag = candidate;
            break;
          }
        }
      }
      if (!flag) {
        return Response.json(
          { ok: false, error: "TD_CALL_NOT_FOUND" },
          { status: 404 }
        );
      }

      flag.status = "RESOLVED";
      if (resolution !== undefined) {
        flag.resolution = resolution;
      }
      flag.updatedAt = resolvedAt;
      flag.resolvedAt = resolvedAt;
      runtime.updatedAt = resolvedAt;
      await this.saveRuntime(runtime);
      return Response.json({ ok: true, flag, runtime });
    }

    // Stap 5: Losse borduitslagen opslaan & opvragen
    if (url.pathname === "/board-results" && request.method === "GET") {
      if (
        meta.status !== "FINISHED" &&
        !(await this.isValidTdToken(meta, request))
      ) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const boardResultsMap = await this.loadBoardResults();
      const boardResults = Object.values(boardResultsMap).sort((a, b) => {
        if (a.round !== b.round) return a.round - b.round;
        if (a.tableId !== b.tableId) return a.tableId.localeCompare(b.tableId);
        return a.boardNo - b.boardNo;
      });
      return Response.json({
        ok: true,
        count: boardResults.length,
        boardResults,
      });
    }

    if (url.pathname === "/board-results" && request.method === "POST") {
      const isTd = await this.isValidTdToken(meta, request);
      const registrations = isTd ? [] : await this.loadRegistrations();
      const participant = isTd
        ? null
        : await this.findParticipantByToken(registrations, request);

      if (!isTd && !participant) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      const tableId = cleanString(body.tableId, 40);
      const round = parsePositiveInt(body.round);
      const boardNo = parsePositiveInt(body.boardNo);

      if (!tableId || round === null || boardNo === null) {
        return Response.json(
          { ok: false, error: "INVALID_BOARD_RESULT" },
          { status: 400 }
        );
      }

      // Als deelnemer: controleer dat het paar daadwerkelijk op deze tafel/ronde speelt
      if (!isTd && participant) {
        const [movement, seatingObj] = await Promise.all([
          this.loadMovement(),
          this.loadPairSeating(),
        ]);
        const assignment = movement?.assignments.find(
          (a) => a.round === round && a.tableId === tableId
        );
        if (!assignment) {
          return Response.json(
            { ok: false, error: "FORBIDDEN" },
            { status: 403 }
          );
        }
        const matchKeys = new Set<string>([participant.pairId]);
        const seatEntry = seatingObj?.entries.find(
          (s) => s.pairId === participant.pairId
        );
        if (seatEntry) {
          matchKeys.add(String(seatEntry.pairNumber));
        }
        if (
          !matchKeys.has(assignment.nsPairId) &&
          !matchKeys.has(assignment.ewPairId)
        ) {
          return Response.json(
            { ok: false, error: "FORBIDDEN" },
            { status: 403 }
          );
        }
      }

      const contractRaw = body.contract;
      if (contractRaw !== null && typeof contractRaw !== "string") {
        return Response.json(
          { ok: false, error: "INVALID_CONTRACT" },
          { status: 400 }
        );
      }
      const contract =
        contractRaw === null ? null : contractRaw.trim().slice(0, 20) || null;

      const declarerRaw = body.declarer;
      let declarer: BoardResultDeclarer;
      if (declarerRaw === null) {
        declarer = null;
      } else if (
        typeof declarerRaw === "string" &&
        VALID_DECLARERS.has(declarerRaw.trim().toUpperCase())
      ) {
        declarer = declarerRaw.trim().toUpperCase() as BoardResultDeclarer;
      } else {
        return Response.json(
          { ok: false, error: "INVALID_DECLARER" },
          { status: 400 }
        );
      }

      let doubled: BoardResultDoubled | undefined;
      if (body.doubled !== undefined && body.doubled !== null) {
        if (
          typeof body.doubled !== "string" ||
          !VALID_DOUBLED.has(body.doubled.trim().toUpperCase())
        ) {
          return Response.json(
            { ok: false, error: "INVALID_DOUBLED" },
            { status: 400 }
          );
        }
        doubled = body.doubled.trim().toUpperCase() as BoardResultDoubled;
      }

      const tricksRaw = body.tricksWon as
        | { NS?: unknown; EW?: unknown }
        | undefined;
      const nsTricks =
        tricksRaw && typeof tricksRaw === "object" ? Number(tricksRaw.NS) : NaN;
      const ewTricks =
        tricksRaw && typeof tricksRaw === "object" ? Number(tricksRaw.EW) : NaN;
      if (
        !Number.isInteger(nsTricks) ||
        nsTricks < 0 ||
        !Number.isInteger(ewTricks) ||
        ewTricks < 0
      ) {
        return Response.json(
          { ok: false, error: "INVALID_TRICKS_WON" },
          { status: 400 }
        );
      }

      const vulnerableRaw =
        typeof body.vulnerable === "string" ? body.vulnerable.trim() : "";
      if (!VALID_VULNERABLE.has(vulnerableRaw)) {
        return Response.json(
          { ok: false, error: "INVALID_VULNERABLE" },
          { status: 400 }
        );
      }

      const scoreNS = Number(body.scoreNS);
      if (typeof body.scoreNS !== "number" || !Number.isFinite(scoreNS)) {
        return Response.json(
          { ok: false, error: "INVALID_SCORE" },
          { status: 400 }
        );
      }

      const sourceRaw =
        typeof body.source === "string" ? body.source.trim() : "";
      if (!VALID_RESULT_SOURCES.has(sourceRaw)) {
        return Response.json(
          { ok: false, error: "INVALID_SOURCE" },
          { status: 400 }
        );
      }

      const slotKey = `${tableId}:${round}:${boardNo}`;
      const idempotencyKey =
        cleanString(body.idempotencyKey, 120) ||
        cleanString(request.headers.get("Idempotency-Key"), 120) ||
        slotKey;

      const boardResults = await this.loadBoardResults();
      const existing =
        boardResults[slotKey] ??
        Object.values(boardResults).find(
          (r) => r.idempotencyKey === idempotencyKey
        );
      if (existing) {
        return Response.json({
          ok: true,
          deduplicated: true,
          boardResult: existing,
        });
      }

      const boardResult: StoredBoardResult = {
        key: slotKey,
        idempotencyKey,
        tableId,
        round,
        boardNo,
        contract,
        declarer,
        ...(doubled ? { doubled } : {}),
        tricksWon: { NS: nsTricks, EW: ewTricks },
        vulnerable: vulnerableRaw as BoardResultVulnerable,
        scoreNS,
        source: sourceRaw as BoardResultSource,
        submittedBy: isTd ? "td" : "participant",
        ...(participant ? { submittedByPairId: participant.pairId } : {}),
        receivedAt: now,
      };

      boardResults[slotKey] = boardResult;
      meta.updatedAt = now;
      await this.ctx.storage.put({
        [KEY_BOARD_RESULTS]: boardResults,
        [KEY_META]: meta,
      });

      return Response.json({ ok: true, boardResult });
    }

    // Stap 6: Afronden & opslag
    if (url.pathname === "/finalize" && request.method === "POST") {
      if (!(await this.isValidTdToken(meta, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => ({}))) as {
        standings?: unknown;
      };
      const [registrations, seatingObj] = await Promise.all([
        this.loadRegistrations(),
        this.loadPairSeating(),
      ]);

      const standings = buildDefaultStandings(
        registrations,
        seatingObj?.entries ?? [],
        meta.scoringFormat,
        body.standings
      );

      const finalizedAt = now;
      const expiresAt = computeFinishedExpiresAt(
        finalizedAt,
        this.getFinishedRetentionDays()
      );
      const results: StoredResults = {
        finalizedAt,
        standings,
        updatedAt: finalizedAt,
      };
      meta.status = "FINISHED";
      meta.expiresAt = expiresAt;
      meta.updatedAt = finalizedAt;

      await this.ctx.storage.put({
        [KEY_RESULTS]: results,
        [KEY_META]: meta,
      });
      await this.scheduleAlarm(expiresAt);

      return Response.json({
        ok: true,
        tournament: toTournamentSummary(meta, {
          includePendingCount: true,
          registrations,
        }),
        meta: toPublicMeta(meta),
        results,
        expiresAt,
      });
    }

    // Stap 7: Individueel resultaat + paar-specifieke PBN-export
    const resultMatch = url.pathname.match(/^\/results\/([^/]+)$/);
    if (resultMatch && request.method === "GET") {
      const pairId = decodeURIComponent(resultMatch[1]);
      const registrations = await this.loadRegistrations();
      const isTd = await this.isValidTdToken(meta, request);
      const reg = registrations.find((r) => r.pairId === pairId);

      if (!isTd) {
        if (!reg || !(await this.isValidParticipantToken(reg, request))) {
          return Response.json(
            { ok: false, error: "UNAUTHORIZED" },
            { status: 401 }
          );
        }
      }

      const [results, boards] = await Promise.all([
        this.loadResults(),
        this.loadBoards(),
      ]);
      const standing =
        results?.standings.find((s) => s.pairId === pairId) ?? null;

      return Response.json({
        ok: true,
        tournament: toTournamentSummary(meta, { registrations }),
        pairId,
        result: standing,
        finalizedAt: results?.finalizedAt ?? null,
        pbnExport: boards
          ? {
              source: boards.source,
              count: boards.count,
              ...(boards.pbnText !== undefined
                ? { pbnText: boards.pbnText }
                : {}),
              ...(boards.ddResults !== undefined
                ? { ddResults: boards.ddResults }
                : {}),
            }
          : null,
      });
    }

    return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }

  private async prepareRoundTables(
    tournamentId: string,
    movement: StoredMovement | null,
    pairSeating: PairSeatingEntry[],
    registrations: StoredPairRegistration[],
    round: number
  ): Promise<void> {
    if (!this.env.TABLE_OBJECT || !movement) return;
    const regById = new Map(registrations.map((r) => [r.pairId, r]));
    const pairIdByNumber = new Map<string, string>();
    for (const s of pairSeating) {
      if (s.pairId !== "BYE") pairIdByNumber.set(String(s.pairNumber), s.pairId);
    }
    const resolveReg = (ref: string): StoredPairRegistration | undefined => {
      if (!ref || ref === "BYE") return undefined;
      return regById.get(ref) ?? regById.get(pairIdByNumber.get(ref) ?? "");
    };

    const prefix = `${tournamentId}-`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Internal-Admin": "1",
      "X-Auth-Role": "superadmin",
    };
    if (this.env.ADMIN_KEY) {
      headers["X-Admin-Key"] = this.env.ADMIN_KEY;
    }

    const roundAssignments = movement.assignments.filter(
      (a) => a.round === round && a.nsPairId !== "BYE" && a.ewPairId !== "BYE"
    );

    await Promise.allSettled(
      roundAssignments.map(async (a) => {
        const nsReg = resolveReg(a.nsPairId);
        const ewReg = resolveReg(a.ewPairId);
        if (!nsReg?.isRobot && !ewReg?.isRobot) return;

        const tableDoName = a.tableId.startsWith(prefix)
          ? a.tableId
          : `${prefix}${a.tableId}`;
        const seats: Record<
          string,
          { name: string; isRobot: boolean; pairId: string }
        > = {};
        if (nsReg) {
          const isRobot = nsReg.isRobot === true;
          seats.N = {
            name: nsReg.player1Name,
            isRobot,
            pairId: nsReg.pairId,
          };
          seats.Z = {
            name: nsReg.player2Name || nsReg.player1Name,
            isRobot,
            pairId: nsReg.pairId,
          };
        }
        if (ewReg) {
          const isRobot = ewReg.isRobot === true;
          seats.O = {
            name: ewReg.player1Name,
            isRobot,
            pairId: ewReg.pairId,
          };
          seats.W = {
            name: ewReg.player2Name || ewReg.player1Name,
            isRobot,
            pairId: ewReg.pairId,
          };
        }

        const stub = this.env.TABLE_OBJECT!.get(
          this.env.TABLE_OBJECT!.idFromName(tableDoName)
        );
        await stub.fetch(
          new Request("https://internal/init", {
            method: "POST",
            headers,
            body: JSON.stringify({
              tableId: tableDoName,
              tournamentId,
              round,
              managedByTournament: true,
              seats,
            }),
          })
        );
      })
    );
  }

  private collectTournamentTableDoNames(
    tournamentId: string,
    movement: StoredMovement | null,
    runtime: StoredRuntime | null
  ): string[] {
    const names = new Set<string>();
    const prefix = `${tournamentId}-`;
    const addRaw = (rawId: unknown) => {
      if (typeof rawId !== "string") return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      names.add(trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`);
    };
    if (movement?.assignments) {
      for (const a of movement.assignments) addRaw(a.tableId);
    }
    if (runtime?.tables) {
      for (const tableId of Object.keys(runtime.tables)) addRaw(tableId);
    }
    return Array.from(names);
  }

  private collectCurrentRoundTableDoNames(
    tournamentId: string,
    movement: StoredMovement | null,
    runtime: StoredRuntime | null
  ): string[] {
    const names = new Set<string>();
    const prefix = `${tournamentId}-`;
    const currentRound = runtime?.currentRound ?? 1;
    const addRaw = (rawId: unknown) => {
      if (typeof rawId !== "string") return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      names.add(trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`);
    };
    if (movement?.assignments) {
      for (const a of movement.assignments) {
        if (a.round === currentRound) addRaw(a.tableId);
      }
    }
    if (runtime?.tables) {
      for (const tableId of Object.keys(runtime.tables)) addRaw(tableId);
    }
    return Array.from(names);
  }

  private async notifyTablePauseState(
    tableDoNames: string[],
    action: "pause" | "resume",
    reason?: string
  ): Promise<string[]> {
    if (!this.env.TABLE_OBJECT || tableDoNames.length === 0) return [];
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Internal-Admin": "1",
      "X-Auth-Role": "superadmin",
    };
    if (this.env.ADMIN_KEY) {
      headers["X-Admin-Key"] = this.env.ADMIN_KEY;
    }
    const payload = JSON.stringify(reason ? { reason } : {});
    const updated: string[] = [];
    const results = await Promise.allSettled(
      tableDoNames.map(async (tableDoName) => {
        const stub = this.env.TABLE_OBJECT!.get(
          this.env.TABLE_OBJECT!.idFromName(tableDoName)
        );
        const res = await stub.fetch(
          new Request(`https://internal/${action}`, {
            method: "POST",
            headers,
            body: payload,
          })
        );
        return { tableDoName, ok: res.ok };
      })
    );
    for (const r of results) {
      if (r.status === "fulfilled" && r.value.ok) {
        updated.push(r.value.tableDoName);
      }
    }
    return updated;
  }

  private async notifyTableAnnouncement(
    tableDoNames: string[],
    announcement: TdAnnouncement
  ): Promise<string[]> {
    if (!this.env.TABLE_OBJECT || tableDoNames.length === 0) return [];
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Internal-Admin": "1",
      "X-Auth-Role": "superadmin",
    };
    if (this.env.ADMIN_KEY) {
      headers["X-Admin-Key"] = this.env.ADMIN_KEY;
    }
    const payload = JSON.stringify({
      type: "td_announcement",
      id: announcement.id,
      text: announcement.text,
      announcementType: announcement.type,
      ts: announcement.ts,
    });
    const delivered: string[] = [];
    const results = await Promise.allSettled(
      tableDoNames.map(async (tableDoName) => {
        const stub = this.env.TABLE_OBJECT!.get(
          this.env.TABLE_OBJECT!.idFromName(tableDoName)
        );
        const res = await stub.fetch(
          new Request("https://internal/notify", {
            method: "POST",
            headers,
            body: payload,
          })
        );
        return { tableDoName, ok: res.ok };
      })
    );
    for (const r of results) {
      if (r.status === "fulfilled" && r.value.ok) {
        delivered.push(r.value.tableDoName);
      }
    }
    return delivered;
  }

  private async notifyTableAnnouncementClear(
    tableDoNames: string[]
  ): Promise<string[]> {
    if (!this.env.TABLE_OBJECT || tableDoNames.length === 0) return [];
    const headers: Record<string, string> = {
      "X-Internal-Admin": "1",
      "X-Auth-Role": "superadmin",
    };
    if (this.env.ADMIN_KEY) {
      headers["X-Admin-Key"] = this.env.ADMIN_KEY;
    }
    const cleared: string[] = [];
    const results = await Promise.allSettled(
      tableDoNames.map(async (tableDoName) => {
        const stub = this.env.TABLE_OBJECT!.get(
          this.env.TABLE_OBJECT!.idFromName(tableDoName)
        );
        const res = await stub.fetch(
          new Request("https://internal/td-announcement", {
            method: "DELETE",
            headers,
          })
        );
        return { tableDoName, ok: res.ok };
      })
    );
    for (const r of results) {
      if (r.status === "fulfilled" && r.value.ok) {
        cleared.push(r.value.tableDoName);
      }
    }
    return cleared;
  }

  private async countConnectedPlayers(tableDoNames: string[]): Promise<number> {
    if (!this.env.TABLE_OBJECT || tableDoNames.length === 0) return 0;
    const results = await Promise.allSettled(
      tableDoNames.map(async (tableDoName) => {
        const stub = this.env.TABLE_OBJECT!.get(
          this.env.TABLE_OBJECT!.idFromName(tableDoName)
        );
        const res = await stub.fetch(
          new Request("https://internal/connected-count", { method: "GET" })
        );
        if (!res.ok) return 0;
        const data = (await res.json().catch(() => null)) as {
          connectedPlayers?: unknown;
        } | null;
        return typeof data?.connectedPlayers === "number" &&
          Number.isFinite(data.connectedPlayers)
          ? Math.max(0, data.connectedPlayers)
          : 0;
      })
    );
    let total = 0;
    for (const r of results) {
      if (r.status === "fulfilled") total += r.value;
    }
    return total;
  }
}
