## Eigen Cloudflare-omgeving opzetten

Met onderstaande stappen draai je je eigen instantie van `MyBridge-tables` op een eigen Cloudflare-account.

### Benodigdheden
* Een Cloudflare-account (gratis tier is meestal voldoende voor testen en casual tafels).
* Node.js en `npm` lokaal geïnstalleerd.
* Wrangler CLI (`npx wrangler` wordt meegeleverd via de project-dependencies).

### Stappenplan
1. **Inloggen bij Cloudflare:**
   ```bash
   npx wrangler login
   ```
2. **Controleer `wrangler.toml`:**
   * Geef de Worker eventueel een eigen `name`.
   * Controleer dat de Durable Object-binding voor `TableObject` en de `migrations` intact blijven.
3. **Geheime sleutel instellen (`ADMIN_KEY`):**
   Stel een sterke `ADMIN_KEY` in voor beheer- en TD-acties. Zet deze nooit in je git-repo of frontend:
   ```bash
   npx wrangler secret put ADMIN_KEY
   ```
4. **Deployen:**
   ```bash
   npx wrangler deploy
   ```
   Noteer de publieke URL die Cloudflare teruggeeft (bijv. `https://mybridge-tables.<jouw-naam>.workers.dev`).
5. **CORS controleren:**
   Zorg dat het domein waarop je frontend draait (bijv. `https://<gebruiker>.github.io`) is toegestaan op de HTTP-endpoints zoals `/tables/:tableId/info`.

### Koppelen aan de frontend (`MyBridge`)
Vul de publieke Worker-URL uit stap 4 in als `VITE_TABLES_WORKER_URL` in je frontend-project (lokaal in `.env.local` of in GitHub onder **Settings → Secrets and variables → Actions → Variables**).  
Zie de `README.md` van `MyBridge` voor de exacte voorrangsorde in `src/config/network.ts`.