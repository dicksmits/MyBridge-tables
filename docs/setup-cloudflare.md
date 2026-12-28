# MyBridge-tables koppelen aan een eigen Cloudflare-omgeving

Met deze handleiding zet je een zelfstandige instantie van **MyBridge-tables** (Cloudflare Worker + Durable Objects) op en koppel je die aan de bijbehorende frontend (Cloudflare Pages of GitHub Pages).

## Overzicht architectuur
- **Worker (`MyBridge-tables`)**: bevat de publieke HTTP-/WebSocket-API (`/tables/...`, `/tournaments/...`, `/challenges/...`, `/health`, `/ping`) en communiceert intern met Durable Objects.
- **Durable Objects**: `TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT` en `ADMIN_DIRECTORY` (geconfigureerd in `wrangler.jsonc`).
- **Frontend**: praat direct met de Worker-URL (via `VITE_TABLES_WORKER_URL` of voorkeuren). Dezelfde frontend-code kan tegen meerdere Cloudflare-accounts draaien.

## 1. Benodigdheden
- Een Cloudflare-account (gratis tier is meestal voldoende voor testen en casual tafels).
- Node.js en `npm` lokaal geïnstalleerd.
- Wrangler CLI (`npx wrangler` wordt meegeleverd via de project-dependencies).

## 2. Worker deployen op een nieuw Cloudflare-account
1. Log in op het juiste Cloudflare-account:
   ```bash
   npx wrangler login
   ```
2. Controleer `wrangler.jsonc`:
   - Geef de Worker eventueel een eigen `name`.
   - Controleer dat de Durable Object-bindings (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`) en `migrations` intact blijven.
3. Stel **`ADMIN_KEY`** in als **Worker-secret** (nooit in Git of in de frontend):
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
4. Controleer de toegestane CORS-origins in `src/index.ts` (`ALLOWED_ORIGINS`).
5. Deploy de Worker:
   ```bash
   npx wrangler deploy
   ```
   Noteer de resulterende URL, bijvoorbeeld: `https://mybridge-tables.<subdomein>.workers.dev`.

## 3. Frontend configureren
- **Cloudflare Pages**: ga naar **Pages → jouw project → Settings → Environment variables** en voeg toe (voor *Production* en eventueel *Preview*):
  - `VITE_TABLES_WORKER_URL` = `https://mybridge-tables.<subdomein>.workers.dev`
- **GitHub Pages / Actions**: stel `VITE_TABLES_WORKER_URL` in onder **Settings → Secrets and variables → Actions → Variables**.
- **Lokaal ontwikkelen**: gebruik een niet-gecommit `.env.local` met `VITE_TABLES_WORKER_URL=...`. `.env.example` wordt niet gelezen tijdens een build en dient alleen als sjabloon.

Voer daarna een nieuwe build/deploy van de frontend uit, omdat `VITE_`-variabelen tijdens de build worden ingebakken.

### Resolutievolgorde in de frontend (`resolveChallengeWorkerUrl()`)
Voor Daylong / Challenge bepaalt de frontend de actieve Worker-URL in deze volgorde (zonder fallback naar `localhost`):
1. Invoer in het **Daylong-startvenster** (opgeslagen in `playerPreferences.tdWorkerUrl`).
2. Opgeslagen waarde in **Voorkeuren** (`playerPreferences.tdWorkerUrl`).
3. Build-tijd omgevingsvariabele **`VITE_TABLES_WORKER_URL`**.

## 4. CORS & beveiliging
- **Toegestane origins**: o.a. `http://localhost:4173`, `http://127.0.0.1:4173`, `http://localhost:5173`, `http://127.0.0.1:5173`, `https://dicksmits.github.io` en je eigen productie-domein (`https://jouw-app.pages.dev`).
- **Toegestane headers**: `Content-Type`, `Authorization`, `X-Seat-Token`, `X-Admin-Key`, `X-Auth-Role`, `X-TD-Id`.
- **Toegestane methodes**: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`.
- **Geen `ADMIN_KEY` in de frontend**: de challenge-endpoints (`/challenges/:id/boards/:n`, `/submit`, `/standings`) zijn vanuit de browser aanroepbaar zonder `X-Admin-Key`. De Worker voegt `env.ADMIN_KEY` zelf intern toe richting `REGISTRY_OBJECT`.
- **Speler-autorisatie op casual tafels**: `PATCH|POST /tables/:tableId/visibility` en `POST|DELETE /tables/:tableId/seats/:seat/robot` vereisen een geldig speler-`X-Seat-Token` (`N`/`O`/`Z`/`W`, géén `spec`) of TD/admin-auth.
