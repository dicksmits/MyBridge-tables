# Connecter MyBridge-tables à votre propre environnement Cloudflare

Ce guide explique comment déployer une instance autonome de **MyBridge-tables** (Cloudflare Worker + Durable Objects) et la connecter au frontend (Cloudflare Pages ou GitHub Pages).

## Aperçu de l'architecture
- **Worker (`MyBridge-tables`)** : expose l'API HTTP/WebSocket publique (`/tables/...`, `/tournaments/...`, `/challenges/...`, `/health`, `/ping`) et communique en interne avec les Durable Objects.
- **Durable Objects** : `TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT` et `ADMIN_DIRECTORY` (configurés dans `wrangler.jsonc`).
- **Frontend** : appelle directement l'URL du Worker (via `VITE_TABLES_WORKER_URL` ou les préférences). Le même code frontend peut fonctionner avec plusieurs comptes Cloudflare.

## 1. Prérequis
- Un compte Cloudflare (l'offre gratuite suffit généralement pour les tests et les tables casual).
- Node.js et `npm` installés localement.
- Wrangler CLI (`npx wrangler` est inclus dans les dépendances du projet).

## 2. Déployer le Worker sur un nouveau compte Cloudflare
1. Connectez-vous au compte Cloudflare cible :
   ```bash
   npx wrangler login
   ```
2. Vérifiez `wrangler.jsonc` :
   - Donnez éventuellement un `name` personnalisé au Worker.
   - Conservez les bindings Durable Object (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`) et les `migrations`.
3. Définissez **`ADMIN_KEY`** comme **secret Worker** (ne jamais le commiter ni l'exposer dans le frontend) :
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
4. Vérifiez les origines CORS autorisées dans `src/index.ts` (`ALLOWED_ORIGINS`).
5. Déployez le Worker :
   ```bash
   npx wrangler deploy
   ```
   Notez l'URL obtenue, par exemple : `https://mybridge-tables.<sous-domaine>.workers.dev`.

## 3. Configurer le frontend
- **Cloudflare Pages** : allez dans **Pages → votre projet → Settings → Environment variables** et ajoutez (pour *Production* et éventuellement *Preview*) :
  - `VITE_TABLES_WORKER_URL` = `https://mybridge-tables.<sous-domaine>.workers.dev`
- **GitHub Pages / Actions** : définissez `VITE_TABLES_WORKER_URL` dans **Settings → Secrets and variables → Actions → Variables**.
- **Développement local** : utilisez un fichier `.env.local` non commité avec `VITE_TABLES_WORKER_URL=...`. `.env.example` n'est pas lu lors du build et sert uniquement de modèle.

Relancez ensuite un build/déploiement du frontend, car les variables `VITE_` sont intégrées à la compilation.

### Ordre de résolution dans le frontend (`resolveChallengeWorkerUrl()`)
Pour le mode Daylong / Challenge, le frontend détermine l'URL active du Worker dans cet ordre (sans fallback vers `localhost`) :
1. Saisie dans la **fenêtre de démarrage Daylong** (enregistrée dans `playerPreferences.tdWorkerUrl`).
2. Valeur enregistrée dans **Préférences** (`playerPreferences.tdWorkerUrl`).
3. Variable d'environnement de build **`VITE_TABLES_WORKER_URL`**.

## 4. CORS et sécurité
- **Origines autorisées** : notamment `http://localhost:4173`, `http://127.0.0.1:4173`, `http://localhost:5173`, `http://127.0.0.1:5173`, `https://dicksmits.github.io` et votre propre domaine de production (`https://votre-app.pages.dev`).
- **En-têtes autorisés** : `Content-Type`, `Authorization`, `X-Seat-Token`, `X-Admin-Key`, `X-Auth-Role`, `X-TD-Id`.
- **Méthodes autorisées** : `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`.
- **Pas de `ADMIN_KEY` dans le frontend** : les endpoints challenge (`/challenges/:id/boards/:n`, `/submit`, `/standings`) sont accessibles depuis le navigateur sans `X-Admin-Key`. Le Worker ajoute `env.ADMIN_KEY` en interne vers `REGISTRY_OBJECT`.
- **Authentification joueur sur les tables casual** : `PATCH|POST /tables/:tableId/visibility` et `POST|DELETE /tables/:tableId/seats/:seat/robot` exigent un `X-Seat-Token` joueur valide (`N`/`O`/`Z`/`W`, pas `spec`) ou une auth TD/admin.
