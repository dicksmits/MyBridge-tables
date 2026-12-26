# MyBridge-tables koppelen aan een eigen Cloudflare-omgeving

Met deze handleiding zet je een zelfstandige instantie van **MyBridge-tables** (Cloudflare Worker + Durable Objects) op en koppel je die aan de bijbehorende frontend (Cloudflare Pages).

## Overzicht architectuur
- **Worker (`MyBridge-tables`)**: bevat de publieke API (`/challenges/...`, tafels, enz.) en communiceert intern met Durable Objects (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`).
- **Frontend (Cloudflare Pages)**: praat direct met de Worker-URL via `resolveChallengeWorkerUrl()`.
- **Geen hardcoded URL**: dezelfde frontend-code kan tegen meerdere Cloudflare-accounts draaien.

## 1. Worker deployen op een nieuw Cloudflare-account
1. Log in op het juiste Cloudflare-account:
   ```bash
   npx wrangler login
   ```
2. Stel de **`ADMIN_KEY`** in als **Worker-secret** (nooit in Git of in de frontend):
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
3. Controleer de Durable Object-bindings (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`) en de toegestane CORS-origins in de Worker-configuratie.
4. Deploy de Worker:
   ```bash
   npx wrangler deploy
   ```
   Noteer de resulterende URL, bijvoorbeeld: `https://mybridge-tables.<subdomein>.workers.dev`.

## 2. Frontend configureren (Cloudflare Pages)
1. Ga in het Cloudflare-dashboard naar **Pages → jouw project → Settings → Environment variables**.
2. Voeg de volgende variabele toe (voor *Production* en eventueel *Preview*):
   - **`VITE_TABLES_WORKER_URL`** = `https://mybridge-tables.<subdomein>.workers.dev`
3. Voer een nieuwe build/deploy uit op Pages. Omdat het een `VITE_`-variabele is, wordt de waarde tijdens de build ingebakken.

> **Lokaal ontwikkelen?** Gebruik een niet-gecommit `.env.local` met `VITE_TABLES_WORKER_URL=...`. Het bestand `.env.example` wordt niet gelezen tijdens een Pages-build; dat dient alleen als sjabloon in Git.

## 3. Resolutievolgorde in de frontend (`resolveChallengeWorkerUrl()`)
De Daylong / Challenge-modus bepaalt de actieve Worker-URL in deze volgorde (er is geen fallback naar `localhost`):
1. Invoer in het **Daylong-startvenster** (wordt opgeslagen in `playerPreferences.tdWorkerUrl`).
2. Opgeslagen waarde in **Voorkeuren** (`playerPreferences.tdWorkerUrl`).
3. Build-tijd omgevingsvariabele **`VITE_TABLES_WORKER_URL`**.

## 4. CORS & beveiliging
- **CORS**: elke Worker-kopie moet de exacte frontend-origin(s) (bijv. `[https://jouw-app.pages.dev](https://jouw-app.pages.dev)`) toestaan.
- **Geen `ADMIN_KEY` in de frontend**: de challenge-endpoints (`/challenges/:id/boards/:n`, `/submit`, `/standings`) zijn vanuit de browser aanroepbaar zonder `X-Admin-Key`. De Worker voegt `env.ADMIN_KEY` zelf intern toe richting `REGISTRY_OBJECT`.