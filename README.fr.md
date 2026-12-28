# my-bridge-tables

Cloudflare Worker + Durable Objects pour des tables de bridge en direct et des tournois en ligne/hors ligne. Voir [docs/BACKEND_CONTEXT.fr.md](docs/BACKEND_CONTEXT.fr.md).

Langues : [Nederlands](README.md) | [English](README.en.md) | **Français**

- URL en ligne : `https://tables.my-bridge.workers.dev`
- WebSocket : `wss://tables.my-bridge.workers.dev/ws`
- Config : `wrangler.jsonc` (`name: "tables"`, migration tags `v1`–`v4`)
- Déploiement : `npx wrangler deploy`
- Développement local : `npx wrangler dev`
- Vérification TypeScript : `npx tsc --noEmit`
- Tests unitaires de confidentialité : `npm run test:unit`
