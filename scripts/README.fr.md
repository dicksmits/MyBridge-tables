# Scripts d'administration et de smoke-test (`scripts/`)

Courts scripts bash pour gérer les comptes TD, tester l'isolation de propriété (`403`), vérifier les exports Double Dummy (DD) et PBN, et nettoyer les tables ouvertes inactives sur le Cloudflare Worker.

## Prérequis

- `curl` et `jq` installés (`cleanup_tables.sh` utilise `python3 -m json.tool`)
- Variables d'environnement exportées :

```bash
export WORKER="https://tables.my-bridge.workers.dev"
export ADMIN_KEY="votre-admin-key"
```

Optionnel pour les scripts TD (`dd-check.sh` utilise `ADMIN_KEY` si `TD_TOKEN` n'est pas défini) :

```bash
eval "$(./td-login.sh votre-email@domaine.fr | tail -n 1)"
```

Rendez les scripts exécutables une seule fois :

```bash
chmod +x td-list.sh td-add.sh td-del.sh td-login.sh td-check-403.sh dd-check.sh cleanup_tables.sh
```

## Scripts disponibles

| Script | Utilisation | Objectif |
| --- | --- | --- |
| `td-list.sh` | `./td-list.sh` | Lister tous les comptes TD (`GET /superadmin/tds`) |
| `td-add.sh` | `./td-add.sh <tdId> <email> <password> <name...>` | Créer un nouveau compte TD (`POST /superadmin/tds`) |
| `td-del.sh` | `./td-del.sh <tdId>` | Supprimer un compte TD et ses sessions (`DELETE /superadmin/tds/:tdId`) |
| `td-login.sh` | `./td-login.sh <email> [password]` | Se connecter comme TD (`POST /td/login`) et afficher `TD_TOKEN` |
| `td-check-403.sh` | `./td-check-403.sh <tournamentId> <tdId>` | Créer un TD temporaire, vérifier le `403` sur le tournoi d'un autre TD et nettoyer |
| `dd-check.sh` | `./dd-check.sh <tournamentId> [boardNumbers...]` | Tester l'export PBN (`K/Q/J/T`), `POST /boards/dd` et la persistance via `GET /boards` |
| `cleanup_tables.sh` | `./cleanup_tables.sh [now \| <emptyMin> <occupiedMin>]` | Dry-run et (après confirmation) suppression des tables ouvertes inactives via `POST /tables/open/cleanup` (nécessite `ADMIN_KEY`) |

## Exemples

```bash
# Lister les TD
./td-list.sh

# Créer et supprimer un TD
./td-add.sh td-test-2 td2@example.fr 'MotDePasseFort1!' Jean Dupont
./td-del.sh td-test-2

# Se connecter (sans mot de passe en argument -> saisie interactive)
eval "$(./td-login.sh td2@example.fr | tail -n 1)"

# Tester l'isolation de propriété (403) sur un tournoi existant
./td-check-403.sh check-td-2 td-tmp-check

# Enregistrer et vérifier l'export PBN + DD sur les donnes 1, 2 et 3
./dd-check.sh test-2312-10 1 2 3

# Inspecter / nettoyer les tables ouvertes (par défaut : 30 min vide, 120 min occupée)
./cleanup_tables.sh
./cleanup_tables.sh 15 60
./cleanup_tables.sh now
```

## Remarques

- La suppression d'un compte TD révoque ses sessions ; les tournois existants avec cet `ownerTdId` restent intacts.
- Évitez de passer le mot de passe en argument à `td-login.sh` pour ne pas le laisser dans l'historique du shell.
- `dd-check.sh` envoie des données fictives (`engine: "smoke-test"`, `optimumScore: "NS 420"`). Lancez-le de préférence sur un tournoi de test ; les donnes doivent d'abord exister via `POST /tournaments/:id/boards/generate`.
- `dd-check.sh` renvoie le code `1` si `dd` est absent sur l'une des donnes demandées dans `GET /boards`.
- `cleanup_tables.sh` envoie `X-Admin-Key: $ADMIN_KEY` et demande toujours une confirmation après le dry-run.
- Les tests automatisés Node.js se trouvent dans `../tests/` (`test-privacy-unit.mjs`, `test-privacy-e2e.mjs`, `test-visibility.mjs`, `test-cors.mjs`, `test-table.mjs`, `test-edges.mjs`).
