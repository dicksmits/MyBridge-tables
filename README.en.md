# my-bridge-tables

Cloudflare Worker + Durable Objects for live bridge tables and online/offline tournaments. See [docs/BACKEND_CONTEXT.en.md](docs/BACKEND_CONTEXT.en.md).

Languages: [Nederlands](README.md) | **English** | [Français](README.fr.md)

- Live URL: `https://tables.my-bridge.workers.dev`
- WebSocket: `wss://tables.my-bridge.workers.dev/ws`
- Config: `wrangler.jsonc` (`name: "tables"`, migration tags `v1`–`v4`)
- Deploy: `npx wrangler deploy`
- Local development: `npx wrangler dev`
- Typecheck: `npx tsc --noEmit`
- Privacy unit tests: `npm run test:unit`
