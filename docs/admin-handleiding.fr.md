# Guide admin — MyBridge-tables

Checklist compacte pour les administrateurs qui exploitent et vérifient une instance du Worker **MyBridge-tables**.

## 1. Test de fumée rapide (routes Challenge / Daylong)
Remplacez `<WORKER_URL>` par l'URL de votre instance :

```bash
WORKER="<WORKER_URL>"

# 1. Récupérer deux fois la donne -> H1 et H2 doivent être identiques
H1=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
H2=$(curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1" | python3 -c "import sys,json; print(json.load(sys.stdin)['board']['verificationHash'])")
echo "H1=$H1"
echo "H2=$H2"

# 2. Première soumission -> duplicate: false
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 3. Deuxième soumission identique -> duplicate: true
curl -s -X POST "$WORKER/challenges/daylong-2026-12-26/boards/1/submit" \
  -H "Content-Type: application/json" \
  -d "{\"playerId\":\"smoke-test\",\"verificationHash\":\"$H1\",\"contract\":\"3NT\",\"declarer\":\"Z\",\"tricksWon\":{\"NS\":9,\"EW\":4},\"source\":\"tricks\"}"
echo

# 4. Classement -> HTTP 200 avec ok: true
curl -s "$WORKER/challenges/daylong-2026-12-26/boards/1/standings"
echo
```

## 2. Rotation de `ADMIN_KEY`
1. Mettez à jour le secret du Worker :
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
2. Le frontend n'a **pas** besoin d'être reconstruit ni modifié.
3. Relancez le test de fumée ci-dessus pour confirmer que les appels internes aux Durable Objects renvoient `200 OK`.

## 3. Dépannage
| Symptôme | Cause probable | Correctif |
| --- | --- | --- |
| `401 Unauthorized` sur `/standings` ou `H1 !== H2` | L'appel interne vers `REGISTRY_OBJECT` n'envoie pas `X-Admin-Key`, ou `ADMIN_KEY` est absent sur le Worker | Définissez `ADMIN_KEY` via `wrangler secret put ADMIN_KEY` et vérifiez que les appels `regStub.fetch(...)` ajoutent l'en-tête |
| `INVALID_BOARD_HASH` sur `/submit` | La donne a été régénérée au lieu d'être lue depuis le cache, ou le client envoie un ancien hash | Vérifiez que `H1 === H2` et rechargez la donne dans l'interface |
| Erreur CORS dans le navigateur | L'origine du frontend n'est pas autorisée sur cette copie du Worker | Ajoutez l'origine exacte Pages/domaine dans la configuration du Worker puis redéployez |
| Le frontend appelle la mauvaise instance | Ancienne `tdWorkerUrl` enregistrée dans `playerPreferences` | Remplacez ou effacez l'URL dans la fenêtre Daylong ou dans les Préférences |