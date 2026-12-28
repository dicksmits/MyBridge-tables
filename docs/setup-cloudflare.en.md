# Connecting MyBridge-tables to Your Own Cloudflare Environment

This guide walks through setting up an independent **MyBridge-tables** instance (Cloudflare Worker + Durable Objects) and connecting it to the frontend (Cloudflare Pages or GitHub Pages).

## Architecture Overview
- **Worker (`MyBridge-tables`)**: exposes the public HTTP/WebSocket API (`/tables/...`, `/tournaments/...`, `/challenges/...`, `/health`, `/ping`) and communicates internally with Durable Objects.
- **Durable Objects**: `TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, and `ADMIN_DIRECTORY` (configured in `wrangler.jsonc`).
- **Frontend**: connects directly to the Worker URL (via `VITE_TABLES_WORKER_URL` or user preferences). The same frontend codebase can run against multiple Cloudflare accounts.

## 1. Prerequisites
- A Cloudflare account (the free tier is usually sufficient for testing and casual tables).
- Node.js and `npm` installed locally.
- Wrangler CLI (`npx wrangler` is included via project dependencies).

## 2. Deploy the Worker to a New Cloudflare Account
1. Sign in to the target Cloudflare account:
   ```bash
   npx wrangler login
   ```
2. Review `wrangler.jsonc`:
   - Optionally set a custom `name` for the Worker.
   - Keep the Durable Object bindings (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`) and `migrations` intact.
3. Set **`ADMIN_KEY`** as a **Worker secret** (never commit it to Git or expose it in the frontend):
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
4. Review the allowed CORS origins in `src/index.ts` (`ALLOWED_ORIGINS`).
5. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
   Note the resulting URL, for example: `https://mybridge-tables.<subdomain>.workers.dev`.

## 3. Configure the Frontend
- **Cloudflare Pages**: go to **Pages → your project → Settings → Environment variables** and add (for *Production* and optionally *Preview*):
  - `VITE_TABLES_WORKER_URL` = `https://mybridge-tables.<subdomain>.workers.dev`
- **GitHub Pages / Actions**: set `VITE_TABLES_WORKER_URL` under **Settings → Secrets and variables → Actions → Variables**.
- **Local development**: use an uncommitted `.env.local` with `VITE_TABLES_WORKER_URL=...`. `.env.example` is not read during builds and serves only as a template.

Trigger a fresh frontend build/deploy afterwards, because `VITE_` variables are baked in at build time.

### Frontend Resolution Order (`resolveChallengeWorkerUrl()`)
For Daylong / Challenge mode, the frontend resolves the active Worker URL in this order (with no fallback to `localhost`):
1. Input in the **Daylong start modal** (saved to `playerPreferences.tdWorkerUrl`).
2. Saved value in **Preferences** (`playerPreferences.tdWorkerUrl`).
3. Build-time environment variable **`VITE_TABLES_WORKER_URL`**.

## 4. CORS & Security
- **Allowed origins**: includes `http://localhost:4173`, `http://127.0.0.1:4173`, `http://localhost:5173`, `http://127.0.0.1:5173`, `https://dicksmits.github.io`, and your own production domain (`https://your-app.pages.dev`).
- **Allowed headers**: `Content-Type`, `Authorization`, `X-Seat-Token`, `X-Admin-Key`, `X-Auth-Role`, `X-TD-Id`.
- **Allowed methods**: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`.
- **No `ADMIN_KEY` in the frontend**: challenge endpoints (`/challenges/:id/boards/:n`, `/submit`, `/standings`) are callable from the browser without `X-Admin-Key`. The Worker attaches `env.ADMIN_KEY` internally toward `REGISTRY_OBJECT`.
- **Player auth on casual tables**: `PATCH|POST /tables/:tableId/visibility` and `POST|DELETE /tables/:tableId/seats/:seat/robot` require a valid player `X-Seat-Token` (`N`/`O`/`Z`/`W`, not `spec`) or TD/admin auth.
