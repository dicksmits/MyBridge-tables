# my-bridge-tables

Cloudflare Worker + Durable Objects voor live bridge-tafels en online en offline toernooien. Zie [docs/BACKEND_CONTEXT.md](docs/BACKEND_CONTEXT.md).

Talen: **Nederlands** | [English](README.en.md) | [Français](README.fr.md)

- Live URL: `https://tables.my-bridge.workers.dev`
- WebSocket: `wss://tables.my-bridge.workers.dev/ws`
- Config: `wrangler.jsonc` (`name: "tables"`, migration tags `v1`–`v4`)
- Deploy: `npx wrangler deploy`
- Lokaal testen: `npx wrangler dev`
- Typecheck: `npx tsc --noEmit`
- Privacy unit-tests: `npm run test:unit`
