# Connecter MyBridge-tables à votre propre environnement Cloudflare

Ce guide explique comment déployer une instance autonome de **MyBridge-tables** (Cloudflare Worker + Durable Objects) et la relier au frontend (Cloudflare Pages).

## Aperçu de l'architecture
- **Worker (`MyBridge-tables`)** : expose l'API publique (`/challenges/...`, tables, etc.) et communique en interne avec les Durable Objects (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`).
- **Frontend (Cloudflare Pages)** : contacte l'URL du Worker résolue par `resolveChallengeWorkerUrl()`.
- **Aucune URL codée en dur** : le même code frontend peut fonctionner avec plusieurs comptes Cloudflare sans modification.

## 1. Déployer le Worker sur un nouveau compte Cloudflare
1. Connectez-vous au compte Cloudflare cible :
   ```bash
   npx wrangler login
   ```
2. Définissez **`ADMIN_KEY`** comme **secret du Worker** (jamais dans Git ni dans le frontend) :
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
3. Vérifiez les liaisons Durable Objects (`REGISTRY_OBJECT`, `TABLE_OBJECT`, `ADMIN_DIRECTORY`) ainsi que les origines CORS autorisées dans la configuration du Worker.
4. Déployez le Worker :
   ```bash
   npx wrangler deploy
   ```
   Notez l'URL obtenue, par exemple : `https://mybridge-tables.<sous-domaine>.workers.dev`.

## 2. Configurer le frontend (Cloudflare Pages)
1. Dans le tableau de bord Cloudflare, ouvrez **Pages → votre projet → Settings → Environment variables**.
2. Ajoutez la variable suivante (pour *Production* et éventuellement *Preview*) :
   - **`VITE_TABLES_WORKER_URL`** = `https://mybridge-tables.<sous-domaine>.workers.dev`
3. Lancez un nouveau build / déploiement sur Pages. Comme il s'agit d'une variable `VITE_`, sa valeur est intégrée au moment du build.

> **Développement local ?** Utilisez un fichier `.env.local` non suivi par Git avec `VITE_TABLES_WORKER_URL=...`. Le fichier `.env.example` n'est pas lu lors d'un build Pages ; il sert uniquement de modèle dans Git.

## 3. Ordre de résolution de l'URL dans le frontend (`resolveChallengeWorkerUrl()`)
Le mode Daylong / Challenge détermine l'URL active du Worker dans cet ordre (sans repli automatique vers `localhost`) :
1. URL saisie dans la **fenêtre de démarrage Daylong** (enregistrée dans `playerPreferences.tdWorkerUrl`).
2. Valeur enregistrée dans les **Préférences** (`playerPreferences.tdWorkerUrl`).
3. Variable d'environnement de build **`VITE_TABLES_WORKER_URL`**.

## 4. CORS et sécurité
- **CORS** : chaque instance du Worker doit autoriser la ou les origines exactes du frontend (par ex. `https://votre-app.pages.dev`).
- **Pas de `ADMIN_KEY` dans le frontend** : les routes challenge (`/challenges/:id/boards/:n`, `/submit`, `/standings`) sont accessibles depuis le navigateur sans `X-Admin-Key`. Le Worker ajoute `env.ADMIN_KEY` en interne vers `REGISTRY_OBJECT`.