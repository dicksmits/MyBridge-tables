# Management & Smoke-Test Scripts (`scripts/`)

Short bash scripts to manage TD accounts, test `403` ownership isolation, verify Double Dummy (DD) & PBN exports, and clean up inactive open tables on the Cloudflare Worker.

## Prerequisites

- `curl` and `jq` installed (`cleanup_tables.sh` uses `python3 -m json.tool`)
- Exported environment variables:

```bash
export WORKER="https://tables.my-bridge.workers.dev"
export ADMIN_KEY="your-admin-key"
```

Optional for TD-scoped scripts (`dd-check.sh` falls back to `ADMIN_KEY` if `TD_TOKEN` is not set):

```bash
eval "$(./td-login.sh your-email@domain.com | tail -n 1)"
```

Make the scripts executable once:

```bash
chmod +x td-list.sh td-add.sh td-del.sh td-login.sh td-check-403.sh dd-check.sh cleanup_tables.sh
```

## Available Scripts

| Script | Usage | Purpose |
| --- | --- | --- |
| `td-list.sh` | `./td-list.sh` | List all TD accounts (`GET /superadmin/tds`) |
| `td-add.sh` | `./td-add.sh <tdId> <email> <password> <name...>` | Create a new TD account (`POST /superadmin/tds`) |
| `td-del.sh` | `./td-del.sh <tdId>` | Delete a TD account and its sessions (`DELETE /superadmin/tds/:tdId`) |
| `td-login.sh` | `./td-login.sh <email> [password]` | Sign in as a TD (`POST /td/login`) and print `TD_TOKEN` |
| `td-check-403.sh` | `./td-check-403.sh <tournamentId> <tdId>` | Create a temp TD, verify `403` on another TD's tournament, and clean up |
| `dd-check.sh` | `./dd-check.sh <tournamentId> [boardNumbers...]` | Test PBN export (`K/Q/J/T`), `POST /boards/dd`, and persistence via `GET /boards` |
| `cleanup_tables.sh` | `./cleanup_tables.sh [now \| <emptyMin> <occupiedMin>]` | Dry-run and (after confirmation) clean up inactive open tables via `POST /tables/open/cleanup` (requires `ADMIN_KEY`) |

## Examples

```bash
# List TDs
./td-list.sh

# Create and delete a TD
./td-add.sh td-test-2 td2@example.com 'StrongPassword1!' Jane Doe
./td-del.sh td-test-2

# Sign in (omit password argument to prompt interactively)
eval "$(./td-login.sh td2@example.com | tail -n 1)"

# Test ownership isolation (403) against an existing tournament
./td-check-403.sh check-td-2 td-tmp-check

# Save and verify PBN export + DD data for boards 1, 2, and 3
./dd-check.sh test-2312-10 1 2 3

# Inspect / clean up open tables (default: 30 min empty, 120 min occupied)
./cleanup_tables.sh
./cleanup_tables.sh 15 60
./cleanup_tables.sh now
```

## Notes

- Deleting a TD account revokes that TD's sessions; existing tournaments with that `ownerTdId` remain intact.
- Prefer omitting the password argument for `td-login.sh` so it does not end up in shell history.
- `dd-check.sh` sends dummy data (`engine: "smoke-test"`, `optimumScore: "NS 420"`). Run it against a test tournament; boards must already exist via `POST /tournaments/:id/boards/generate`.
- `dd-check.sh` exits with code `1` if `dd` is missing on any requested board in `GET /boards`.
- `cleanup_tables.sh` sends `X-Admin-Key: $ADMIN_KEY` and always asks for confirmation after the dry-run.
- Automated Node.js tests live in `../tests/` (`test-privacy-unit.mjs`, `test-privacy-e2e.mjs`, `test-visibility.mjs`, `test-cors.mjs`, `test-table.mjs`, `test-edges.mjs`).
