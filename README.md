# API Router

Self-hosted, quota-aware API router across multiple LLM and web-tool providers, accounts, credentials, and endpoints.

Runs both as a **local Node + SQLite + React dashboard** service and as a **Cloudflare Worker + Cloudflare D1** edge endpoint sharing the exact same routing core.

---

## Features

- **OpenAI-compatible API**: `GET /v1/models`, `GET /v1/models/:id`, `POST /v1/chat/completions` (sync + SSE streaming, tool calls, `response_format`), `POST /v1/responses` (n8n v2 default compatible), and `POST /v1/messages` (Anthropic shim).
- **Exact provider control & auto-routing**:
  - `"openai/gpt-oss-20b"` — auto-route across eligible providers/keys
  - `"groq::openai/gpt-oss-20b"` — pin to a specific provider (`::` preserves `/` in model IDs)
  - `"auto:free"` — route across enabled free-tier models
- **Quota & health orchestration**: per-key cooldowns, automatic failover across keys/providers, live rolling/calendar rate limits, and pluggable policies (`auto`, `burn`, `preserve`, `fast`, `reliable`, `cheap`, `priority`).
- **Web tools**: `POST /v1/tools/{search,scrape,extract,crawl,map}` across Exa, Tavily, Firecrawl, and ZenRows, plus a stdio MCP wrapper (`pnpm mcp`).
- **Encrypted credential vault**: AES-256-GCM at rest (`MASTER_KEY`), secret redaction in logs/errors, SSRF-validated custom base URLs.

---

## Cloudflare Worker (Edge + D1)

```sh
# 1. Generate local dev secrets (never commit worker/.dev.vars)
cp worker/.dev.vars.example worker/.dev.vars

# 2. Apply D1 migrations
pnpm cf:migrate:local      # local Miniflare D1
pnpm cf:migrate:remote     # remote Cloudflare D1

# 3. Upload secrets and deploy
npx wrangler secret bulk worker/.dev.vars -c worker/wrangler.jsonc
pnpm cf:deploy

# 4. Sync keys from local JSON or local router.db
ROUTER_WORKER_URL=https://api-router.<subdomain>.workers.dev pnpm cf:sync-keys -- ./keys.local.json
ROUTER_WORKER_URL=https://api-router.<subdomain>.workers.dev pnpm cf:sync-db
```

### Using with OpenAI SDKs / n8n

- **Base URL:** `https://api-router.<subdomain>.workers.dev/v1` *(do not include `/models`)*
- **API Key:** `ROUTER_API_KEY` from `worker/.dev.vars`

---

## Local Server & Dashboard

```sh
cp .env.example .env       # set MASTER_KEY (>= 32 chars)
pnpm install --prod=false  # if NODE_ENV=production is exported
pnpm db:migrate
pnpm dev                   # API on http://127.0.0.1:4500
pnpm dev:web               # React dashboard dev server on :5173
```

Production build (single process serving API + dashboard at `/dashboard`):

```sh
pnpm build
pnpm start
```

---

## Documentation

| Doc | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Domain model, SQLite & D1 storage, routing/quota/cooldown pipeline, provider adapter contract |
| [docs/api.md](docs/api.md) | Full HTTP API reference (local server, Cloudflare Worker, admin endpoints, MCP) |
| [STATE.md](STATE.md) | Current live deployment status, synced counts, and verification state |
| [AGENTS.md](AGENTS.md) | Project invariants, security rules, and coding-agent guidelines |
