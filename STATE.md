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
  - **Live model discovery, blocklist filtering & `provider/<model-id>` API (2026-12-02):**
    - Enabled live `/models` discovery across all LLM providers (`groq`, `cohere`, `xkiro` switched to `discover: true`; skips tool-only providers; tries up to 15 active non-cooled keys per provider so Cohere skips trial-capped keys automatically).
    - `extractCatalogEntries` + `isBlockedModel` (`src/catalog/models.ts`) filter every fetched catalog by live metadata (`active: false`, xKiro `access.available: false`, Mistral `capabilities.completion_chat: false`, AnyAPI `mode != "chat"`, Agnes/UnoRouter non-chat `supported_endpoint_types`, Groq non-text `output_modalities`, OpenRouter `:batch` endpoints, Google non-`generateContent`) and expanded name blocklists (embeddings, rerankers, TTS/STT/audio/music, image/video generators, guards/moderators, Interactions-only/live/decision/parse endpoints) while preserving multimodal vision-chat models (`command-a-vision`, `aya-vision`) and extracting `contextTokens`.
    - `POST /api/admin/sync-models` defaults to `skipProprietary: true` and `freeOnlyProviders: ["openrouter"]`, accepts custom `blockPatterns`, skips no-op D1 writes, and daily cron (`17 3 * * *`) also refreshes live provider catalogs automatically.
    - `GET /v1/models` now returns provider-prefixed IDs (`formatProviderModelId`: e.g. `groq/openai/gpt-oss-20b`, `mistral/mistral-small-latest`, `openrouter/free`, plus `auto:free`). `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/models/:id`, and `/api/admin/simulate` resolve and pin `provider/<model-id>` natively alongside `provider::model` and canonical auto-routing.
- **Synced catalog:**
  - **12 active providers, 244 accounts, 245 encrypted credentials** in remote D1. Pending `wrangler login` re-auth to deploy the latest Worker build (`pnpm cf:deploy`) and run `POST /api/admin/sync-models` against live D1.

### Verification

- `pnpm cf:types`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`: clean across `src/`, `tests/`, and `worker/`.
- `pnpm test`: **14/14 test files, 139/139 tests passing** (all core/adapter/MCP/Worker suites).
