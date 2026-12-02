# API Router

Self-hosted, quota-aware API router running on **Cloudflare Workers + Cloudflare D1** across multiple LLM and web-tool providers, accounts, credentials, and endpoints.

---

## Features

- **OpenAI-compatible & multi-protocol LLM API**:
  - `GET /v1/models` (routable provider-prefixed `provider/<model-id>` entries + `auto:free`) & `GET /v1/models/:id`
  - `POST /v1/chat/completions` (sync + SSE streaming, tool calls, `reasoning_content`, `response_format`, `stream_options.include_usage`)
  - `POST /v1/responses` (OpenAI Responses API + n8n v2 compatible, sync + SSE streaming including streamed `function_call` tool calls)
  - `POST /v1/messages` (Anthropic Messages API shim with `tool_use`/`tool_result` support, sync + SSE streaming)
- **Exact provider control & smart auto-routing**:
  - `"groq/openai/gpt-oss-20b"` — provider-prefixed model ID (matches `GET /v1/models`), pinned to `groq`
  - `"groq::openai/gpt-oss-20b"` — explicit `::` provider pin (backwards-compatible)
  - `"openai/gpt-oss-20b"` — auto-route across eligible providers and keys
  - `"auto:free"` — virtual alias fanning out across enabled free-tier models
- **Live catalog sync & blocklist filtering**:
  - Fetches live `/models` from every enabled LLM provider (`POST /api/admin/sync-models` + daily cron), strips metadata-blocked/non-chat/paid-gated/outdated models and custom `blockPatterns`, populates `contextTokens`, and prunes retired models automatically.
- **Adaptive quota, health & failover engine**:
  - Parses live `Retry-After` and `x-ratelimit-*` headers automatically (`source: "response_headers"`)
  - Persisted LRU key rotation across stateless Worker isolates (plus crypto-random burst tie-breaking)
  - Provider-diversity outage failover (immediately jumps to alternate providers on 5xx/timeout/404/context overflow instead of walking every key of a dead upstream)
  - Bounded exponential backoff on repeated outages and per-attempt timeout budgeting
  - Pluggable policies: `auto`, `burn`, `preserve`, `fast`, `reliable`, `cheap` (free-tier + cost-aware), `priority`
- **Web tools & MCP**: `POST /v1/tools/{search,scrape,extract,crawl,map}` across Exa, Tavily, Firecrawl, and ZenRows, plus a thin stdio MCP wrapper (`pnpm mcp`).
- **Hardened security**: Pure WebCrypto HKDF-SHA256 → AES-256-GCM vault (`wc1.` + legacy `gcm1.` decrypt), constant-time bearer auth, strict HTTPS SSRF guard, streaming request size limits, and automatic secret redaction in logs/errors.

---

## Quick Start (Cloudflare Workers + D1)

```sh
# 1. Install dependencies
pnpm install --prod=false

# 2. Configure local dev secrets (never commit worker/.dev.vars)
cp worker/.dev.vars.example worker/.dev.vars

# 3. Apply D1 migrations
pnpm cf:migrate:local      # local Miniflare D1
pnpm cf:migrate:remote     # remote Cloudflare D1

# 4. Run locally or deploy
pnpm dev                   # wrangler dev on http://127.0.0.1:8787
npx wrangler secret bulk worker/.dev.vars -c worker/wrangler.jsonc
pnpm cf:deploy             # deploy Worker to Cloudflare

# 5. Import provider keys (encrypted at rest in D1)
ROUTER_WORKER_URL=https://api-router.<subdomain>.workers.dev pnpm cf:sync-keys -- ./keys.local.json
```

### Using with OpenAI SDKs / n8n

- **Base URL:** `https://api-router.<subdomain>.workers.dev/v1` *(do not include `/models`)*
- **API Key:** `ROUTER_API_KEY` from `worker/.dev.vars`

---

## Development Checks

```sh
pnpm cf:types      # regenerate worker/worker-configuration.d.ts from wrangler.jsonc
pnpm typecheck     # tsc check across src/, tests/, and worker/
pnpm lint          # eslint
pnpm format:check  # prettier check
pnpm test          # vitest suite against Worker + D1SnapshotStore
```

---

## Documentation

| Doc | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Domain model, scoped D1 snapshot storage, adaptive routing/quota/failover pipeline, provider adapter contract |
| [docs/api.md](docs/api.md) | Full HTTP API reference (`/v1/*`, web tools, `/api/admin/*`, stdio MCP) |
| [STATE.md](STATE.md) | Live Cloudflare deployment status, synced counts, and verification state |
| [AGENTS.md](AGENTS.md) | Project invariants, security rules, and coding-agent guidelines |
