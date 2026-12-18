# my-bridge-tables

Cloudflare Worker + Durable Object (`TableObject` met SQLite) voor live bridge-tafels.

- Live URL: `https://tables.my-bridge.workers.dev`
- WebSocket: `wss://tables.my-bridge.workers.dev/ws`
- Config: `wrangler.jsonc` (`name: "tables"`, migration tag `v1`)
- Deploy: `npx wrangler deploy`
- Lokaal testen: `npx wrangler dev`
