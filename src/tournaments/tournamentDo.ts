import { DurableObject } from "cloudflare:workers";
import {
  FINISHED_TTL_MS,
  countByStatus,
  generateReadableCode,
  generateToken,
  hashCode,
  serializeTournamentDetail,
  sha256Hex,
  timingSafeEqualHex,
  toPublicRegistration,
  toTournamentSummary,
} from "./crypto";
import type {
  AdmissionMode,
  CreateTournamentInput,
  RegistrationStatus,
  ScoringFormat,
  StoredPairRegistration,
  StoredTournament,
  TournamentStatus,
  UpdateTournamentInput,
} from "./types";

const STATE_KEY = "tournament:state";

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

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function parsePositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

export class TournamentDO extends DurableObject {
  private async loadState(): Promise<StoredTournament | null> {
    return (await this.ctx.storage.get<StoredTournament>(STATE_KEY)) ?? null;
  }

  private async saveState(state: StoredTournament): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
  }

  private async isValidTdToken(
    state: StoredTournament,
    request: Request
  ): Promise<boolean> {
    const token = request.headers.get("X-TD-Token")?.trim();
    if (!token) return false;
    const hash = await sha256Hex(token);
    return timingSafeEqualHex(hash, state.tdTokenHash);
  }

  private async isValidParticipantToken(
    reg: StoredPairRegistration,
    request: Request
  ): Promise<boolean> {
    const token = request.headers.get("X-Participant-Token")?.trim();
    if (!token) return false;
    const hash = await sha256Hex(token);
    return timingSafeEqualHex(hash, reg.participantTokenHash);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/create" && request.method === "POST") {
      const existing = await this.loadState();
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
      const tdDisplayName = cleanString(body.tdDisplayName, 60);
      const scoringFormat = body.scoringFormat;
      const rounds = parsePositiveInt(body.rounds);
      const boardsPerRound = parsePositiveInt(body.boardsPerRound);
      const admissionMode: AdmissionMode = body.admissionMode ?? "OPEN";

      if (
        !title ||
        !dateIso ||
        !tdDisplayName ||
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
      const joinCodeHash = rawJoinCode ? await hashCode(rawJoinCode) : undefined;

      const tdToken = generateToken("tdk_", 32);
      const tdRecoveryCode = generateReadableCode(10);

      const state: StoredTournament = {
        id,
        title,
        dateIso,
        scoringFormat: scoringFormat as ScoringFormat,
        rounds,
        boardsPerRound,
        ...(maxPairs !== undefined ? { maxPairs } : {}),
        tdDisplayName,
        admissionMode,
        status: "OPEN",
        tdTokenHash: await sha256Hex(tdToken),
        tdRecoveryCodeHash: await hashCode(tdRecoveryCode),
        ...(joinCodeHash ? { joinCodeHash } : {}),
        registrations: [],
        createdAt: now,
        updatedAt: now,
      };

      await this.saveState(state);

      return Response.json(
        {
          ok: true,
          tournament: toTournamentSummary(state),
          tdToken,
          tdRecoveryCode,
        },
        { status: 201 }
      );
    }

    const state = await this.loadState();
    if (!state) {
      return Response.json(
        { ok: false, error: "TOURNAMENT_NOT_FOUND" },
        { status: 404 }
      );
    }

    if (url.pathname === "/detail" && request.method === "GET") {
      const isTd = await this.isValidTdToken(state, request);
      const detail = serializeTournamentDetail(state, isTd);
      return Response.json({
        ok: true,
        ...detail,
      });
    }

    if (url.pathname === "/update" && request.method === "PATCH") {
      if (!(await this.isValidTdToken(state, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      const body = (await request.json().catch(() => null)) as UpdateTournamentInput | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_BODY" },
          { status: 400 }
        );
      }

      if (body.title !== undefined) {
        const title = cleanString(body.title, 100);
        if (!title) {
          return Response.json({ ok: false, error: "INVALID_TITLE" }, { status: 400 });
        }
        state.title = title;
      }
      if (body.dateIso !== undefined) {
        const dateIso = cleanString(body.dateIso, 40);
        if (!dateIso) {
          return Response.json({ ok: false, error: "INVALID_DATE" }, { status: 400 });
        }
        state.dateIso = dateIso;
      }
      if (body.scoringFormat !== undefined) {
        if (!VALID_SCORING.has(body.scoringFormat)) {
          return Response.json(
            { ok: false, error: "INVALID_SCORING_FORMAT" },
            { status: 400 }
          );
        }
        state.scoringFormat = body.scoringFormat;
      }
      if (body.rounds !== undefined) {
        const rounds = parsePositiveInt(body.rounds);
        if (rounds === null) {
          return Response.json({ ok: false, error: "INVALID_ROUNDS" }, { status: 400 });
        }
        state.rounds = rounds;
      }
      if (body.boardsPerRound !== undefined) {
        const boards = parsePositiveInt(body.boardsPerRound);
        if (boards === null) {
          return Response.json(
            { ok: false, error: "INVALID_BOARDS_PER_ROUND" },
            { status: 400 }
          );
        }
        state.boardsPerRound = boards;
      }
      if (body.maxPairs !== undefined) {
        if (body.maxPairs === null) {
          delete state.maxPairs;
        } else {
          const maxPairs = parsePositiveInt(body.maxPairs);
          if (maxPairs === null) {
            return Response.json(
              { ok: false, error: "INVALID_MAX_PAIRS" },
              { status: 400 }
            );
          }
          state.maxPairs = maxPairs;
        }
      }
      if (body.admissionMode !== undefined) {
        if (!VALID_ADMISSION.has(body.admissionMode)) {
          return Response.json(
            { ok: false, error: "INVALID_ADMISSION_MODE" },
            { status: 400 }
          );
        }
        state.admissionMode = body.admissionMode;
      }
      if (body.joinCode !== undefined) {
        const cleaned =
          typeof body.joinCode === "string" ? body.joinCode.trim() : "";
        if (!cleaned) {
          delete state.joinCodeHash;
        } else {
          state.joinCodeHash = await hashCode(cleaned);
        }
      }
      if (body.status !== undefined) {
        if (!VALID_STATUS.has(body.status)) {
          return Response.json({ ok: false, error: "INVALID_STATUS" }, { status: 400 });
        }
        state.status = body.status as TournamentStatus;
        if (state.status === "FINISHED") {
          state.expiresAt = now + FINISHED_TTL_MS;
        } else {
          delete state.expiresAt;
        }
      }

      state.updatedAt = now;
      await this.saveState(state);

      return Response.json({
        ok: true,
        tournament: toTournamentSummary(state, { includePendingCount: true }),
        expiresAt: state.expiresAt ?? null,
      });
    }

    if (url.pathname === "/register" && request.method === "POST") {
      if (state.status !== "OPEN") {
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

      if (state.joinCodeHash) {
        const providedJoinCode =
          typeof body.joinCode === "string" ? body.joinCode.trim() : "";
        if (!providedJoinCode) {
          return Response.json(
            { ok: false, error: "INVALID_JOIN_CODE" },
            { status: 403 }
          );
        }
        const providedHash = await hashCode(providedJoinCode);
        if (!timingSafeEqualHex(providedHash, state.joinCodeHash)) {
          return Response.json(
            { ok: false, error: "INVALID_JOIN_CODE" },
            { status: 403 }
          );
        }
      }

      const counts = countByStatus(state.registrations);
      if (
        state.admissionMode === "OPEN" &&
        typeof state.maxPairs === "number" &&
        counts.approved >= state.maxPairs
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
        state.admissionMode === "OPEN" ? "APPROVED" : "PENDING";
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

      state.registrations.push(reg);
      state.updatedAt = now;
      await this.saveState(state);

      return Response.json({
        ok: true,
        registration: toPublicRegistration(reg),
        participantToken,
        recoveryCode,
        summary: toTournamentSummary(state),
        expiresAt: state.expiresAt ?? null,
      });
    }

    const regMatch = url.pathname.match(/^\/registrations\/([^/]+)$/);
    if (regMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      const pairId = decodeURIComponent(regMatch[1]);
      const regIndex = state.registrations.findIndex((r) => r.pairId === pairId);
      if (regIndex === -1) {
        return Response.json(
          { ok: false, error: "REGISTRATION_NOT_FOUND" },
          { status: 404 }
        );
      }
      const reg = state.registrations[regIndex];

      const isTd = await this.isValidTdToken(state, request);
      const isParticipant = isTd
        ? false
        : await this.isValidParticipantToken(reg, request);

      if (!isTd && !isParticipant) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }

      if (!isTd && state.status !== "OPEN") {
        return Response.json(
          { ok: false, error: "REGISTRATION_CLOSED" },
          { status: 409 }
        );
      }

      if (request.method === "DELETE") {
        state.registrations.splice(regIndex, 1);
        state.updatedAt = now;
        await this.saveState(state);
        return Response.json({
          ok: true,
          deletedPairId: pairId,
          summary: toTournamentSummary(state),
          expiresAt: state.expiresAt ?? null,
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
      state.updatedAt = now;
      await this.saveState(state);

      return Response.json({
        ok: true,
        registration: toPublicRegistration(reg),
        summary: toTournamentSummary(state),
        expiresAt: state.expiresAt ?? null,
      });
    }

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

      if (body.role === "td") {
        if (!timingSafeEqualHex(providedHash, state.tdRecoveryCodeHash)) {
          return Response.json(
            { ok: false, error: "INVALID_RECOVERY_CODE" },
            { status: 401 }
          );
        }
        const newTdToken = generateToken("tdk_", 32);
        state.tdTokenHash = await sha256Hex(newTdToken);
        state.updatedAt = now;
        await this.saveState(state);

        return Response.json({
          ok: true,
          role: "td",
          tdToken: newTdToken,
          tournament: toTournamentSummary(state, { includePendingCount: true }),
        });
      }

      const reg = state.registrations.find((r) =>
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
      state.updatedAt = now;
      await this.saveState(state);

      return Response.json({
        ok: true,
        role: "participant",
        pairId: reg.pairId,
        participantToken: newParticipantToken,
        registration: toPublicRegistration(reg),
      });
    }

    return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }
}
