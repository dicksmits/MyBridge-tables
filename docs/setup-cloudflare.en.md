# Connecting MyBridge-tables to Your Own Cloudflare Environment

This guide walks through setting up an independent instance of **MyBridge-tables** (Cloudflare Worker + Durable Objects) and connecting it to your frontend (Cloudflare Pages).

## Architecture Overview
- **Worker (`MyBridge-tables`)**: exposes the public API (`/challenges/...`, tables, etc.) and talks internally to Durable Objects (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`).
- **Frontend (Cloudflare Pages)**: connects to the Worker URL resolved by `resolveChallengeWorkerUrl()`.
- **No hardcoded URL**: the same frontend codebase can run against multiple Cloudflare accounts without code changes.

## 1. Deploy the Worker on a New Cloudflare Account
1. Log in to the target Cloudflare account:
   ```bash
   npx wrangler login
   ```
2. Set **`ADMIN_KEY`** as a **Worker secret** (never in Git or in the frontend):
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
3. Verify the Durable Object bindings (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`) and the allowed CORS origins in your Worker configuration.
4. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
   Copy the resulting URL, e.g. `https://mybridge-tables.<subdomain>.workers.dev`.

## 2. Configure the Frontend (Cloudflare Pages)
1. In the Cloudflare dashboard, open **Pages → your project → Settings → Environment variables**.
2. Add the following variable (for *Production* and optionally *Preview*):
   - **`VITE_TABLES_WORKER_URL`** = `https://mybridge-tables.<subdomain>.workers.dev`
3. Trigger a new Pages build/deploy. Because it is a `VITE_` variable, it is baked in at build time.

> **Local development?** Use a git-ignored `.env.local` with `VITE_TABLES_WORKER_URL=...`. `.env.example` is not read during a Pages build; it only serves as a template in Git.

## 3. URL Resolution Order in the Frontend (`resolveChallengeWorkerUrl()`)
The Daylong / Challenge mode resolves the active Worker URL in this order (there is no automatic `localhost` fallback):
1. URL entered in the **Daylong start dialog** (saved to `playerPreferences.tdWorkerUrl`).
2. Saved value in **Preferences** (`playerPreferences.tdWorkerUrl`).
3. Build-time environment variable **`VITE_TABLES_WORKER_URL`**.

## 4. CORS & Security
- **CORS**: each Worker instance must allow the exact frontend origin(s) (e.g. `[https://your-app.pages.dev](https://your-app.pages.dev)`).
- **Never put `ADMIN_KEY` in the frontend**: the challenge endpoints (`/challenges/:id/boards/:n`, `/submit`, `/standings`) are callable from the browser without `X-Admin-Key`. The Worker attaches `env.ADMIN_KEY` internally when talking to `REGISTRY_OBJECT`.