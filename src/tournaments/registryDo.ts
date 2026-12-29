import { DurableObject } from "cloudflare:workers";
import { sanitizeTournamentSummary } from "./crypto";
import type { TournamentSummary } from "./types";

interface StoredRegistryEntry {
  summary: TournamentSummary;
  expiresAt?: number;
  updatedAt: number;
}

const REGISTRY_INDEX_KEY = "tournaments:index";

export class TournamentRegistryDO extends DurableObject {
  private async loadIndex(): Promise<Record<string, StoredRegistryEntry>> {
    return (
      (await this.ctx.storage.get<Record<string, StoredRegistryEntry>>(
        REGISTRY_INDEX_KEY
      )) ?? {}
    );
  }

  private async saveIndex(index: Record<string, StoredRegistryEntry>): Promise<void> {
    await this.ctx.storage.put(REGISTRY_INDEX_KEY, index);
  }

  private pruneExpired(index: Record<string, StoredRegistryEntry>, now: number): boolean {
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

    const itemMatch = url.pathname.match(/^\/tournaments\/([^/]+)$/);
    if (itemMatch && request.method === "PUT") {
      const id = decodeURIComponent(itemMatch[1]);
      const body = (await request.json().catch(() => null)) as {
        summary?: TournamentSummary;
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
      index[id] = {
        summary: sanitizeTournamentSummary(body.summary),
        ...(typeof body.expiresAt === "number" ? { expiresAt: body.expiresAt } : {}),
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

    return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  }
}
