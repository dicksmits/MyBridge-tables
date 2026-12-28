# TD-beheer en rooktest-scripts

Korte bash-scripts om TD-accounts te beheren, de 403-eigenaarschap-isolatie te testen en de Double Dummy (DD) & PBN-exportflow te verifiëren op de Cloudflare Worker.

## Vereisten

* `curl` en `jq` geïnstalleerd
* Geëxporteerde omgevingsvariabelen:

```bash
export WORKER="https://tables.my-bridge.workers.dev"
export ADMIN_KEY="jouw-admin-key"
```

Optioneel voor TD-gebonden scripts (`dd-check.sh` valt terug op `ADMIN_KEY` als `TD_TOKEN` niet is gezet):

```bash
eval "$(./td-login.sh jouw-email@domein.nl | tail -n 1)"
```

Maak de scripts eenmalig uitvoerbaar:

```bash
chmod +x td-list.sh td-add.sh td-del.sh td-login.sh td-check-403.sh dd-check.sh
```

## Beschikbare scripts

| Script            | Gebruik                                           | Doel                                                                                      |
| ----------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `td-list.sh`      | `./td-list.sh`                                    | Alle TD-accounts opvragen (`GET /superadmin/tds`)                                         |
| `td-add.sh`       | `./td-add.sh <tdId> <email> <password> <name...>` | Nieuw TD-account aanmaken (`POST /superadmin/tds`)                                        |
| `td-del.sh`       | `./td-del.sh <tdId>`                              | TD-account en bijbehorende sessies verwijderen (`DELETE /superadmin/tds/:tdId`)           |
| `td-login.sh`     | `./td-login.sh <email> [password]`                | Inloggen als TD (`POST /td/login`) en `TD_TOKEN` tonen                                    |
| `td-check-403.sh` | `./td-check-403.sh <tournamentId> <tdId>`         | Tijdelijke TD aanmaken, `403` op andermans toernooi controleren en weer opruimen          |
| `dd-check.sh`     | `./dd-check.sh <tournamentId> [boardNumbers...]`  | PBN-export (`K/Q/J/T`), `POST /boards/dd` en persistentie via `GET /boards` testenscripye |

## Voorbeelden

```bash
# Lijst met TD's bekijken
./td-list.sh

# TD aanmaken en verwijderen
./td-add.sh td-test-2 td2@example.nl 'SterkWachtwoord1!' Jan de Vries
./td-del.sh td-test-2

# Inloggen (zonder wachtwoord op de command line -> vraagt interactief)
eval "$(./td-login.sh td2@example.nl | tail -n 1)"

# Eigenaarschap-isolatie (403) testen op een bestaand toernooi
./td-check-403.sh check-td-2 td-tmp-check

# PBN-export + DD-analyse opslaan en verifiëren op spellen 1, 2 en 3
./dd-check.sh test-2312-10 1 2 3
```

## Opmerkingen

* Het verwijderen van een TD-account ruimt de sessies van die TD op; bestaande toernooien met dat `ownerTdId` blijven intact.
* Gebruik bij `td-login.sh` bij voorkeur geen wachtwoord als argument om te voorkomen dat het in je shell-history belandt.
* `dd-check.sh` stuurt dummy-data (`engine: "smoke-test"`, `optimumScore: "NS 420"`) mee. Voer dit bij voorkeur uit op een testtoernooi; op een bestaand toernooi moeten eerst spellen bestaan via `POST /tournaments/:id/boards/generate`.
* `dd-check.sh` eindigt met exitcode `1` als op één van de gevraagde spellen `dd` ontbreekt in `GET /boards`.