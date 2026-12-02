# STATE.md

## Current Status (2026-12-02)

### Cloudflare Worker + D1 (Live & Cloudflare-Only Repo)

- **Endpoint:** `https://api-router.adnanahmedsami7.workers.dev` (Version `ce0feb0d-a29c-4f2a-ae07-7bb1a429aed1`, 74.67 KiB gzip, 12 ms startup, Smart Placement enabled, cron `17 3 * * *` prunes `usage_events` >32d, `request_logs` >30d, and expired `response_headers` quota snapshots)
- **Remote D1:** `api-router` (`cf9e030b-784e-452e-831a-811bcfaadf0a`, APAC, migration `worker/migrations/0001_init.sql` applied)
- **Secrets:** `MASTER_KEY` and `ROUTER_API_KEY` declared via `secrets.required` in `worker/wrangler.jsonc` and uploaded via `wrangler secret bulk` (local copy in gitignored `worker/.dev.vars`)
- **Repository cleanup (2026-12-02):** Removed legacy PC-era Fastify server (`src/server/`), local SQLite store (`src/db/`), React/Vite local dashboard (`web/`), systemd unit (`deploy/`), `worker/scripts/sync-from-db.ts`, `tsconfig.build.json`, `.env.example`, and 19 unused PC packages. Relocated shared catalog modules to `src/catalog/` and stdio MCP forwarder to `src/mcp.ts` (`pnpm mcp`). Unified credential encryption on pure WebCrypto (`src/shared/crypto.ts`, zero `node:crypto`).
- **Router capability & audit upgrades (2026-12-02):**
  - **Scoped D1 reads + lazy decryption + atomic health upserts:** `D1SnapshotStore.loadForExecution()` fetches only candidate providers' rows, skips `usage_events` entirely when no active rate/renewable windows exist, decrypts only the selected key on demand via a request-scoped `SecretVault`, and uses atomic SQL health increments/merges across concurrent isolates.
  - **Live rate-header learning & Retry-After:** Parses `Retry-After` and `x-ratelimit-*` headers (including Groq Go-style durations) on both 200 and error responses, applies exact cooldowns, records `source: "response_headers"` windows that auto-expire after `resetAt`, and adds bounded exponential backoff on consecutive outages.
  - **Stateless LRU key rotation & provider diversity:** Persisted `lastSuccessAt` LRU rotation + crypto-random burst tie-breaking + Beta-smoothed reliability `(s+4)/(n+5)` + provider latency baseline. Outages (5xx/timeout/network) demote the failing upstream behind alternate providers (capped at 2 retries per upstream); 404 (`unsupported`) and `context_limit` skip duplicate keys of the same `(provider, upstreamId)` and fail over to other providers/models. Per-attempt timeout cap (20s when fallbacks remain) prevents one hung upstream from starving the 55s budget.
  - **Real `cheap` policy & cost-fit scoring:** `cheap` prefers free-tier routes first, then lower `costPer1M`; `burn`/`auto`/`preserve` weight `estimatedCost` token fit.
  - **Protocol & tool upgrades:** Streamed `function_call` tool calls on `POST /v1/responses`, `reasoning_content` pass-through (sync + SSE), `stream_options` 400 retry fallback, Anthropic `/v1/messages` tool calling (`tool_use`/`tool_result`, sync + SSE), `recencyDays`/`onlyMainContent` + extract auth/429 failover on tool adapters, and client-disconnect tracking that avoids penalizing healthy upstreams.
  - **Security & Admin API:** Fixed SSRF guard (`::ffff:` IPv4-mapped IPv6, `localhost.`, `*.localhost`, RFC 6890 ranges, removed `fc`/`fd` public-domain false positives), stream-bounded JSON body size limit (`413`), case-insensitive `Bearer` auth, routable-only `GET /v1/models`, and added `POST /api/admin/simulate`, `GET /api/admin/requests`, `PATCH /api/admin/providers/:id`, `POST /api/admin/keys/:id/clear-cooldown`, `POST /api/admin/cooldowns/clear`, and safe filter options on `POST /api/admin/sync-models`.
- **Synced catalog:**
  - **12 active providers, 244 accounts, 245 encrypted credentials**, **822 routable canonical models** (pruned proprietary Claude/OpenAI routes, kept open-weight `gpt-oss`, OpenRouter trimmed to `openrouter/free`). Tool adapters (`exa`, `tavily`, `firecrawl`, `zenrows`) deployed and ready via `pnpm cf:sync-keys`.

### Verification

- `pnpm cf:types`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`: clean across `src/`, `tests/`, and `worker/`.
- `pnpm test`: **14/14 test files, 134/134 tests passing** (all core/adapter/MCP suites migrated to run directly against the Cloudflare Worker handler + `D1SnapshotStore`).
- Live Worker verified (`2026-12-02`): `/healthz`, `/v1/models` (822 models), `/api/admin/simulate`, `/api/admin/requests`, `/v1/chat/completions` (`groq::openai/gpt-oss-20b` + `openrouter/free`), streaming `/v1/responses`, fast single-attempt 404 upstream skip, and live Groq `x-ratelimit-*` header learning surfaced immediately in `burn` simulation.
