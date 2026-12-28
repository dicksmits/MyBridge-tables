# Guide d'administration — MyBridge-tables

Liste de contrôle concise pour les administrateurs qui gèrent et vérifient leur propre instance Worker **MyBridge-tables**.

## 1. Santé et tests rapides (smoke tests)
Remplacez `<WORKER_URL>` par l'URL de votre instance :

```bash
WORKER="<WORKER_URL>"

# 0. Health / ping
curl -s "$WORKER/health" && echo
curl -s "$WORKER/ping" && echo

# 1. Récupérer la donne deux fois -> H1 et H2 doivent être identiques
H1=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
H2=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
echo "H1=$H1"
echo "H2=$H2"

# 2. Premier envoi -> duplicate: false
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 3. Deuxième envoi identique -> duplicate: true
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 4. Classement -> HTTP 200 avec ok: true
curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1/standings"
echo
```

## 2. Nettoyage des tables ouvertes (dry-run / manuel)
Le cron (`*/15 * * * *`) supprime automatiquement les tables ouvertes inactives. Pour un contrôle manuel, utilisez `scripts/cleanup_tables.sh` (nécessite `ADMIN_KEY` ou une session TD `Bearer`) :

```bash
export WORKER="<WORKER_URL>"
export ADMIN_KEY="<ADMIN_KEY>"
./scripts/cleanup_tables.sh
```

## 3. Rotation de `ADMIN_KEY`
1. Définissez une nouvelle valeur secrète sur le Worker :
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
2. Le frontend n'a **pas** besoin d'être recompilé ni modifié.
3. Lancez le test rapide ci-dessus pour confirmer que les appels DO internes renvoient `200 OK`.

## 4. Dépannage (Troubleshooting)
| Symptôme | Cause probable | Solution |
| --- | --- | --- |
| `401` sur `/standings` ou `H1 !== H2` | L'appel interne vers `REGISTRY_OBJECT` n'a pas `X-Admin-Key` ou `ADMIN_KEY` n'est pas défini | Définissez `ADMIN_KEY` via `wrangler secret put ADMIN_KEY` et vérifiez les appels `regStub.fetch(...)` |
| `401 UNAUTHORIZED` sur `/visibility` ou `/seats/:seat/robot` | `X-Seat-Token` absent, invalide ou `spec`, ou absence d'auth TD/admin sur une table de tournoi | Envoyez un `X-Seat-Token` joueur valide (`N`/`O`/`Z`/`W`) en casual ou `X-Admin-Key`/`Bearer` en tournoi |
| `403 TOURNAMENT_TABLE_FORBIDDEN` sur `/visibility` | Tentative de modifier `isOpen` sur une table de tournoi | Le bouton Ouverte/Privée est réservé aux tables casual (`managedByTournament: false`) |
| `INVALID_BOARD_HASH` sur `/submit` | Donne régénérée au lieu d'être lue depuis le cache, ou hash obsolète envoyé par le frontend | Vérifiez que `H1 === H2` et rechargez la donne dans l'UI |
| Erreur CORS (`Missing Allow Header`) | Origine absente de `ALLOWED_ORIGINS` ou Worker non redéployé avec `X-Seat-Token` dans `CORS_ALLOW_HEADERS` | Vérifiez `src/index.ts` et redéployez avec `npx wrangler deploy` |
| Le frontend appelle la mauvaise instance | Ancien `tdWorkerUrl` enregistré dans `playerPreferences` | Remplacez ou effacez l'URL enregistrée dans la fenêtre Daylong ou dans Préférences |
