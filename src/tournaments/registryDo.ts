import { DurableObject } from "cloudflare:workers";
import {
  generateToken,
  sanitizeTournamentSummary,
  sha256Hex,
  timingSafeEqualHex,
  toPublicCompetition,
} from "./crypto";
import type {
  CompetitionTeam,
  ScoringFormat,
  StoredCompetition,
  TournamentSummary,
} from "./types";

interface StoredRegistryEntry {
  summary: TournamentSummary;
  tdId?: string;
  expiresAt?: number;
  updatedAt: number;
}

const REGISTRY_INDEX_KEY = "tournaments:index";
const COMPETITIONS_INDEX_KEY = "competitions:index";
const VALID_SCORING: ReadonlySet<string> = new Set(["MP", "IMP"]);

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

type ParseResult<T> =
  | { ok: true; value: T | undefined; clear?: boolean }
  | { ok: false };

function parseMinSessionsForRanking(value: unknown): ParseResult<number> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: undefined, clear: true };
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
    return { ok: true, value };
  }
  return { ok: false };
}

function parseMissedSessionPercentage(value: unknown): ParseResult<number> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: undefined, clear: true };
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  ) {
    return { ok: true, value };
  }
  return { ok: false };
}

function parseCompetitionTeams(value: unknown): ParseResult<CompetitionTeam[]> {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: undefined, clear: true };
  if (!Array.isArray(value)) return { ok: false };
  const teams: CompetitionTeam[] = [];
  const seenIds = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return { ok: false };
    const entry = raw as { id?: unknown; label?: unknown; members?: unknown };
    const id = cleanString(entry.id, 100);
    const label = cleanString(entry.label, 120);
    if (!id || !label || seenIds.has(id)) return { ok: false };
    if (!Array.isArray(entry.members)) return { ok: false };
    const members = entry.members
      .map((m) => cleanString(m, 100))
      .filter(Boolean);
    if (members.length < 2) return { ok: false };
    seenIds.add(id);
    teams.push({ id, label, members });
  }
  return { ok: true, value: teams };
}

export class TournamentRegistryDO extends DurableObject {
  private async loadIndex(): Promise<Record<string, StoredRegistryEntry>> {
    return (
      (await this.ctx.storage.get<Record<string, StoredRegistryEntry>>(
        REGISTRY_INDEX_KEY
      )) ?? {}
    );
  }

  private async saveIndex(
    index: Record<string, StoredRegistryEntry>
  ): Promise<void> {
    await this.ctx.storage.put(REGISTRY_INDEX_KEY, index);
  }

  private async loadCompetitions(): Promise<Record<string, StoredCompetition>> {
    return (
      (await this.ctx.storage.get<Record<string, StoredCompetition>>(
        COMPETITIONS_INDEX_KEY
      )) ?? {}
    );
  }

  private async saveCompetitions(
    competitions: Record<string, StoredCompetition>
  ): Promise<void> {
    await this.ctx.storage.put(COMPETITIONS_INDEX_KEY, competitions);
  }

  private async isAuthorizedForCompetition(
    comp: StoredCompetition,
    request: Request
  ): Promise<boolean> {
    if (request.headers.get("X-Internal-Admin") === "1") return true;
    const token = request.headers.get("X-TD-Token")?.trim();
    if (!token) return false;
    const hash = await sha256Hex(token);
    return timingSafeEqualHex(hash, comp.tdTokenHash);
  }

  private pruneExpired(
    index: Record<string, StoredRegistryEntry>,
    now: number
  ): boolean {
    let changed = false;
    for (const [id, entry] of Object.entries(index)) {
      if (typeof entry.expiresAt === "number" && entry.expiresAt <= now) {
        delete index[id];
        changed = true;
      }
    }
    return changed;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/tournaments" && request.method === "GET") {
      const index = await this.loadIndex();
      if (this.pruneExpired(index, now)) {
        await this.saveIndex(index);
      }
      const tournaments = Object.values(index)
        .sort((a, b) => a.summary.dateIso.localeCompare(b.summary.dateIso))
        .map((entry) => sanitizeTournamentSummary(entry.summary));
      return Response.json({ ok: true, tournaments });
    }

    if (url.pathname === "/superadmin/tournaments" && request.method === "GET") {
      if (request.headers.get("X-Internal-Admin") !== "1") {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const index = await this.loadIndex();
      if (this.pruneExpired(index, now)) {
        await this.saveIndex(index);
      }
      const tournaments = Object.values(index)
        .sort((a, b) => a.summary.dateIso.localeCompare(b.summary.dateIso))
        .map((entry) => ({
          id: entry.summary.id,
          title: entry.summary.title,
          dateIso: entry.summary.dateIso,
          status: entry.summary.status,
          tdId: entry.tdId ?? null,
        }));
      return Response.json({ ok: true, tournaments });
    }

    const itemMatch = url.pathname.match(/^\/tournaments\/([^/]+)$/);
    if (itemMatch && request.method === "PUT") {
      const id = decodeURIComponent(itemMatch[1]);
      const body = (await request.json().catch(() => null)) as {
        summary?: TournamentSummary;
        tdId?: string | null;
        expiresAt?: number | null;
      } | null;
      if (!body?.summary || body.summary.id !== id) {
        return Response.json(
          { ok: false, error: "INVALID_SUMMARY" },
          { status: 400 }
        );
      }
      const index = await this.loadIndex();
      this.pruneExpired(index, now);
      const existing = index[id];
      const nextTdId =
        body.tdId !== undefined
          ? cleanString(body.tdId, 100).toLowerCase() || undefined
          : existing?.tdId;
      index[id] = {
        summary: sanitizeTournamentSummary(body.summary),
        ...(nextTdId ? { tdId: nextTdId } : {}),
        ...(typeof body.expiresAt === "number"
          ? { expiresAt: body.expiresAt }
          : {}),
        updatedAt: now,
      };
      await this.saveIndex(index);
      return Response.json({ ok: true });
    }

    if (itemMatch && request.method === "DELETE") {
      const id = decodeURIComponent(itemMatch[1]);
      const index = await this.loadIndex();
      if (id in index) {
        delete index[id];
        await this.saveIndex(index);
      }
      return Response.json({ ok: true });
    }

    // Competities
    if (url.pathname === "/competitions" && request.method === "POST") {
      if (request.headers.get("X-Internal-Admin") !== "1") {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        id?: string;
        name?: string;
        scoringFormat?: string;
        minSessionsForRanking?: unknown;
        missedSessionPercentage?: unknown;
        teams?: unknown;
      } | null;
      const name = cleanString(body?.name, 100);
      const scoringFormat = body?.scoringFormat;
      if (!name || !scoringFormat || !VALID_SCORING.has(scoringFormat)) {
        return Response.json(
          { ok: false, error: "INVALID_COMPETITION_FIELDS" },
          { status: 400 }
        );
      }
      const minSessionsParsed = parseMinSessionsForRanking(
        body?.minSessionsForRanking
      );
      const missedPctParsed = parseMissedSessionPercentage(
        body?.missedSessionPercentage
      );
      const teamsParsed = parseCompetitionTeams(body?.teams);
      if (
        !minSessionsParsed.ok ||
        minSessionsParsed.clear ||
        !missedPctParsed.ok ||
        missedPctParsed.clear ||
        !teamsParsed.ok ||
        teamsParsed.clear
      ) {
        return Response.json(
          { ok: false, error: "INVALID_COMPETITION_FIELDS" },
          { status: 400 }
        );
      }
      const id = cleanString(body?.id, 100) || crypto.randomUUID();
      const competitions = await this.loadCompetitions();
      if (id in competitions) {
        return Response.json(
          { ok: false, error: "ALREADY_EXISTS" },
          { status: 409 }
        );
      }
      const tdToken = generateToken("ctk_", 32);
      const comp: StoredCompetition = {
        id,
        name,
        scoringFormat: scoringFormat as ScoringFormat,
        tdTokenHash: await sha256Hex(tdToken),
        tournamentIds: [],
        ...(minSessionsParsed.value !== undefined
          ? { minSessionsForRanking: minSessionsParsed.value }
          : {}),
        ...(missedPctParsed.value !== undefined
          ? { missedSessionPercentage: missedPctParsed.value }
          : {}),
        ...(teamsParsed.value !== undefined ? { teams: teamsParsed.value } : {}),
        createdAt: now,
        updatedAt: now,
      };
      competitions[id] = comp;
      await this.saveCompetitions(competitions);
      return Response.json({
        ok: true,
        competition: toPublicCompetition(comp),
        tdToken,
      });
    }

    const compMatch = url.pathname.match(/^\/competitions\/([^/]+)$/);
    if (compMatch && request.method === "GET") {
      const id = decodeURIComponent(compMatch[1]);
      const competitions = await this.loadCompetitions();
      const comp = competitions[id];
      if (!comp) {
        return Response.json(
          { ok: false, error: "COMPETITION_NOT_FOUND" },
          { status: 404 }
        );
      }
      if (!(await this.isAuthorizedForCompetition(comp, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      return Response.json({
        ok: true,
        competition: toPublicCompetition(comp),
      });
    }

    if (compMatch && request.method === "PATCH") {
      const id = decodeURIComponent(compMatch[1]);
      const competitions = await this.loadCompetitions();
      const comp = competitions[id];
      if (!comp) {
        return Response.json(
          { ok: false, error: "COMPETITION_NOT_FOUND" },
          { status: 404 }
        );
      }
      if (!(await this.isAuthorizedForCompetition(comp, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        name?: unknown;
        minSessionsForRanking?: unknown;
        missedSessionPercentage?: unknown;
        teams?: unknown;
      } | null;
      if (!body || typeof body !== "object") {
        return Response.json(
          { ok: false, error: "INVALID_COMPETITION_FIELDS" },
          { status: 400 }
        );
      }
      if (body.name !== undefined) {
        const nextName = cleanString(body.name, 100);
        if (!nextName) {
          return Response.json(
            { ok: false, error: "INVALID_COMPETITION_FIELDS" },
            { status: 400 }
          );
        }
        comp.name = nextName;
      }
      const minSessionsParsed = parseMinSessionsForRanking(
        body.minSessionsForRanking
      );
      const missedPctParsed = parseMissedSessionPercentage(
        body.missedSessionPercentage
      );
      const teamsParsed = parseCompetitionTeams(body.teams);
      if (
        !minSessionsParsed.ok ||
        !missedPctParsed.ok ||
        !teamsParsed.ok
      ) {
        return Response.json(
          { ok: false, error: "INVALID_COMPETITION_FIELDS" },
          { status: 400 }
        );
      }
      if (minSessionsParsed.clear) {
        delete comp.minSessionsForRanking;
      } else if (minSessionsParsed.value !== undefined) {
        comp.minSessionsForRanking = minSessionsParsed.value;
      }
      if (missedPctParsed.clear) {
        delete comp.missedSessionPercentage;
      } else if (missedPctParsed.value !== undefined) {
        comp.missedSessionPercentage = missedPctParsed.value;
      }
      if (teamsParsed.clear) {
        delete comp.teams;
      } else if (teamsParsed.value !== undefined) {
        comp.teams = teamsParsed.value;
      }
      comp.updatedAt = now;
      await this.saveCompetitions(competitions);
      return Response.json({
        ok: true,
        competition: toPublicCompetition(comp),
      });
    }

    const compLinkMatch = url.pathname.match(
      /^\/competitions\/([^/]+)\/tournaments$/
    );
    if (compLinkMatch && request.method === "POST") {
      const id = decodeURIComponent(compLinkMatch[1]);
      const competitions = await this.loadCompetitions();
      const comp = competitions[id];
      if (!comp) {
        return Response.json(
          { ok: false, error: "COMPETITION_NOT_FOUND" },
          { status: 404 }
        );
      }
      if (!(await this.isAuthorizedForCompetition(comp, request))) {
        return Response.json(
          { ok: false, error: "UNAUTHORIZED" },
          { status: 401 }
        );
      }
      const body = (await request.json().catch(() => null)) as {
        tournamentId?: string;
      } | null;
      const tournamentId = cleanString(body?.tournamentId, 100);
      if (!tournamentId) {
        return Response.json(
          { ok: false, error: "INVALID_TOURNAMENT_ID" },
          { status: 400 }
        );
      }
      if (!comp.tournamentIds.includes(tournamentId)) {
        comp.tournamentIds.push(tournamentId);
        comp.updatedAt = now;
        await this.saveCompetitions(competitions);
      }
      return Response.json({
        ok: true,
        competition: toPublicCompetition(comp),
      });
    }

    return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }
}
