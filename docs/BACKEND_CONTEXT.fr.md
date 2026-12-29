# MyBridge-tables — Contexte Backend et Aperçu

*Dernière mise à jour : 29 décembre 2026*  
*Statut : Phase 1 (calcul de score côté serveur et enregistrement idempotent), Phase 2 (tables casual, lobby ouvert, visibilité, join, bots hybrides et rotation du donneur), module Tournois en ligne stateless (`src/tournaments/` — registre, inscriptions et codes de récupération sans base utilisateurs), durcissement anti-triche/confidentialité (`src/privacy.ts`), durcissement CORS (`X-Seat-Token`, `X-TD-Token`, `X-Participant-Token`), export PBN Double-Dummy et Daily Challenge (MP%/IMP et rétention UTC) implémentés et vérifiés.*

---

## 1. Architecture (Cloudflare Workers & Durable Objects)

```text
Frontend (UI Joueur / Tableau TD / Daily Challenge)
          │  HTTP & WebSocket v1
          ▼
Cloudflare Worker (src/index.ts — Routeur, CORS, Auth)
  ├── /tables, /tables/open, /tables/casual, /tables/:id/*, /ws ──► TableObject (DO, 1 par tableId)
  ├── /tournaments (GET/POST), /tournaments/:id, /register,
  │   /registrations/:pairId, /recover ───────────────────────────► TournamentDO & TournamentRegistryDO (stateless)
  ├── /tournaments (legacy auth), /tournaments/:id/* ─────────────► TournamentObject (DO, 1 par tournamentId)
  ├── /tables/open, /challenges/* ────────────────────────────────► RegistryObject (DO, "global")
  └── /td/login, /td/logout, /superadmin/tds* ────────────────────► AdminDirectoryObject (DO, "global-admin")
```

### Fichiers principaux
| Fichier | Rôle |
| --- | --- |
| `src/index.ts` | Routeur principal, CORS (`ALLOWED_ORIGINS`, `PUT/PATCH`, `X-Seat-Token`), `resolveAuth`, `/health`, `/ping`, nettoyage cron et `TableObject` (tables en direct, WebSockets, claims, répartition des executors, lifecycle/alarms). |
| `src/privacy.ts` | Module central anti-triche/confidentialité : `serializeSnapshotForClient`, `sanitizeEventPayload`, `serializeTableInfo` (`isOpen`, `managedByTournament`, sans tokens/mains) et `timingSafeEqual`. |
| `src/tournaments/types.ts`, `crypto.ts`, `registryDo.ts`, `tournamentDo.ts` | Module Tournois en ligne stateless (RGPD minimal, sans base utilisateurs) : `TournamentRegistryDO` (index public) et `TournamentDO` (par tournoi), stockant uniquement les hash SHA-256 de `tdToken`, `tdRecoveryCode`, `joinCode`, `participantToken` et `recoveryCode`, ainsi que `expiresAt` (30 jours après `FINISHED`). |
| `src/tournamentObject.ts` | DO tournoi historique/authentifié : paires, tokens joueurs fixes `ptk_`, schémas, donnes (PBN), données DD, exports PBN, `board_results` et isolation `ownerTdId` sur toutes les routes TD (sauf `GET /player-seat` publique). |
| `src/registryObject.ts` | DO global : liste des tournois, lobby casual ouvert (`open_tables` avec `isOpen`/`managedByTournament`, sans tokens) et Daily Challenge (`MP%`/`IMP`, rétention UTC lazy). |
| `src/adminDirectory.ts` | Comptes et sessions superadmin/TD (`PBKDF2`, `timingSafeEqualHex`). |
| `src/protocol.ts` | Contrat WebSocket v1 (`welcome`, `snapshot`, `event`, `error`, `pong`, `robotMeta`, `executorHands`). |
| `src/tableEngine.ts` | Règles du bridge (enchères, jeu, fournir à la couleur, levées, phases). |
| `src/scoring.ts` & `src/deals.ts` | Moteur de score pur et génération de donnes/PBN (basé sur `src/shuffle.ts`). |
| `wrangler.jsonc` | Bindings (`TABLE_OBJECT`, `TOURNAMENT_OBJECT`, `REGISTRY_OBJECT`, `ADMIN_DIRECTORY`, `TOURNAMENT_REGISTRY_DO`, `TOURNAMENT_DO`), variables (`TABLE_IDLE_MINUTES: "30"`, `TABLE_PURGE_HOURS: "8"`, `CHALLENGE_RETENTION_HOURS: "72"`) et cron (`*/15 * * * *`). |

---

## 2. Confidentialité, Anti-triche et Autorisation

- **`serializeSnapshotForClient(state, viewer)` (`src/privacy.ts`)** :
  - `hand` : uniquement le siège du joueur ; jamais pour `spec` ou `null`.
  - `dummy` : uniquement lorsque le mort est exposé (`dummyRevealed && dummySeat` hors phases pré-jeu) et non dupliqué pour le mort lui-même.
  - `declarerHand` : uniquement pour `dummySeat` une fois le mort exposé ; jamais pour `spec` ou les adversaires.
  - `executorHands` : uniquement pour les joueurs humains en phase active et exclusivement pour les bots où `robotMeta.executors[seat] === viewerSeat`. Quand `epoch > 0` sans bots assignés, `{}` est renvoyé pour vider immédiatement le cache local.
  - Ne contient jamais `tokens`, la map `hands` complète ni `alertText`.
- **Assainissement des événements (`sanitizeEventPayload`)** : allowlist par `eventType` et suppression récursive des clés interdites (`hands`, `hand`, `executorHands`, `declarerHand`, `token(s)`, `alertText`, etc.) sur les diffusions en direct et les replays `lastSeq`.
- **Révocation immédiate des executors** : `rebalanceRobotExecutors` + `broadcastSnapshots` s'exécute lors de `webSocketClose`, `webSocketError`, `hello`, `seat_claim`, `POST /join` (reprise d'un robot), `POST /replace-seat`, `start_mock_board`, et incrémente `robotMeta.epoch` lors de `POST /reset`.
- **CORS (`src/index.ts`)** :
  - `OPTIONS` renvoie `204` avec `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS` et `Access-Control-Allow-Headers: Content-Type, Authorization, X-Seat-Token, X-Admin-Key, X-Auth-Role, X-TD-Id`.
  - Toutes les réponses d'erreur (`400`, `401`, `403`, `404`) passent par `withCors`.
- **Autorisation sur les routes table et admin** :
  - `POST /tables/open/cleanup`, `/tables/:id/{init,reset,pause,resume,replace-seat,notify}` : `X-Admin-Key` ou session TD `Bearer` vérifiée (les en-têtes entrants `X-Auth-Role`/`X-TD-Id` sont supprimés).
  - `PATCH|POST /tables/:id/visibility` : `X-Seat-Token` joueur (`N`/`O`/`Z`/`W`, pas `spec`) ou auth TD/admin ; `403 TOURNAMENT_TABLE_FORBIDDEN` sur les tables de tournoi.
  - `POST|DELETE /tables/:id/seats/:seat/robot` : en casual `X-Seat-Token` joueur (`N`/`O`/`Z`/`W`, pas `spec`) ou auth TD/admin ; en tournoi auth TD/admin uniquement (`401 UNAUTHORIZED`).
  - `POST /tables/:id/join` : `403` sur les tables de tournoi.

---

## 3. Résumé des Endpoints

### Système et Lobby
- `GET /health` / `GET /ping` *(public)* — Vérification simple (`{ ok: true, status: "ok" }`).
- `GET /tables/open` *(public)* — Tables casual ouvertes avec `isOpen: true` et `managedByTournament: false` (sans tokens/mains).
- `POST /tables/open/cleanup` *(admin/TD)* — Dry-run (`?dryRun=1`) ou nettoyage des tables ouvertes inactives.

### Tables Casual (`TableObject`)
- `POST /tables/casual` *(public)* — Création libre-service d'une table casual (4 joueurs humains, sans bots).
- `POST /tables` *(admin/TD)* — Créer une table (`{ title?, isOpen?, startBoardNo?, seats? }`).
- `GET /tables/:tableId` / `GET /tables/:tableId/info` *(public)* — `{ ok, tableId, title, isOpen, managedByTournament, boardNo, phase, seats }` (sans tokens/mains).
- `POST /tables/:tableId/join` *(public en casual, `403` en tournoi)* — Réclamer un siège libre ou bot et recevoir uniquement le token de ce siège.
- `PATCH|POST /tables/:tableId/visibility` *(`X-Seat-Token` joueur ou admin/TD, `403` en tournoi)* — Basculer `{ isOpen: boolean }` avec synchronisation immédiate du registre.
- `POST|DELETE /tables/:tableId/seats/:seat/robot` *(casual : `X-Seat-Token` joueur ou admin/TD ; tournoi : admin/TD)* — Ajouter ou retirer un bot.
- `POST /tables/:tableId/{init,reset,pause,resume,replace-seat,notify}` *(admin/TD)* — Gestion de table.
- `GET /tables/:tableId/ws` — Endpoint WebSocket v1.

### Daily Challenge et Tournois
- `GET /challenges/:challengeId/boards/:boardNo`, `POST .../submit`, `GET .../standings` *(public)* — Donnes déterministes, soumission idempotente et classements `MP%`/`IMP`.
- **Tournois en ligne stateless (`TournamentRegistryDO` & `TournamentDO`, sans base utilisateurs / auth admin)** :
  - `GET /tournaments` *(public)* — Liste publique (`TournamentSummary[]`), sans tokens, hash, codes de récupération ni `joinCode`.
  - `POST /tournaments` *(admin/TD : `X-Admin-Key` ou session TD `Bearer` vérifiée)* — Créer un tournoi ; renvoie une seule fois `tdToken` et `tdRecoveryCode` (10 caractères, seuls les hash SHA-256 sont stockés).
  - `GET /tournaments/:id` *(public ou `X-TD-Token`)* — Public : `TournamentSummary` + paires `APPROVED` ; avec `X-TD-Token` valide : aussi `pendingCount` et paires `PENDING`/`REJECTED`.
  - `PATCH /tournaments/:id` *(`X-TD-Token`)* — Modifier métadonnées, `admissionMode`, `joinCode` (vide = public) ou `status` (`OPEN`/`CLOSED`/`RUNNING`/`FINISHED`) ; synchronise le registre et fixe `expiresAt` (30 jours) à `FINISHED`.
  - `POST /tournaments/:id/register` *(public, vérifie `joinCode` & `maxPairs`)* — Inscrire une paire ; renvoie une seule fois `participantToken` et `recoveryCode` (6 caractères).
  - `PATCH|DELETE /tournaments/:id/registrations/:pairId` *(`X-Participant-Token` si `OPEN`, ou `X-TD-Token` toujours)* — Modifier les noms ou supprimer ; seul le TD peut changer `status`.
  - `POST /tournaments/:id/recover` *(public)* — Fait tourner `participantToken` ou `tdToken` via le hash de `recoveryCode` (insensible à la casse, trim).
- **Tournois historiques/authentifiés (`TournamentObject`)** :
  - `POST /tournaments` *(admin/TD avec payload legacy)* — Créer un tournoi.
  - `GET /tournaments/:id/player-seat?token=<ptk_...>` *(public)* — Table, siège et `tableToken` courants.
  - `/tournaments/:id/{status,init,pairs,movement,boards,boards/generate,boards/import,boards/dd,rounds/:n/generate,tables/assign,pause-all,resume-all,finish,flags,board-results,record-board-result,exports/session.pbn,exports/pairs/:pairKey.pbn}` *(admin/TD avec isolation `ownerTdId`)*.

---

## 4. Vérification et Tests

- Vérification de types : `npm run typecheck` (`npx tsc --noEmit`)
- Tests unitaires : `npm run test:unit` (`node tests/test-privacy-unit.mjs`) et `node tests/test-tournaments-unit.mjs`
- Tests E2E (contre un `npx wrangler dev` local avec `BASE_URL` et `ADMIN_KEY`) :
  - `tests/test-tournaments.mjs`
  - `tests/test-privacy-e2e.mjs`
  - `tests/test-visibility.mjs`
  - `tests/test-cors.mjs`
  - `tests/test-table.mjs`
  - `tests/test-edges.mjs`

Voir aussi [setup-cloudflare.fr.md](./setup-cloudflare.fr.md), [admin-handleiding.fr.md](./admin-handleiding.fr.md) et [../scripts/README.fr.md](../scripts/README.fr.md).
