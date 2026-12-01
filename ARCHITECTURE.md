# Architecture

API Router is a quota-aware **resource router + credential orchestrator** shared by two runtimes:

1. **Local Node server (`src/`)** — Fastify + SQLite (`better-sqlite3`) + React/Vite dashboard (`web/`) + stdio MCP server (`src/server/mcp.ts`).
2. **Cloudflare Worker (`worker/`)** — headless Web Standard `fetch`/`scheduled` Worker + Cloudflare D1 (`D1SnapshotStore`) + WebCrypto vault.

Both runtimes execute the exact same routing core (`src/core/*`), adapters (`src/adapters/*`), provider SDK (`src/provider-sdk/*`), and Zod schemas (`src/shared/*`).

---

## Domain & Data Model

```text
Resource (canonical: llm:model:<name>, web.search, web.scrape, ...)
  └─ ProviderResource (provider + upstream_id, e.g. groq -> openai/gpt-oss-20b)
       └─ Route (executable: provider × account × credential × provider_resource)

Provider ─< Account ─< Credential (AES-256-GCM encrypted at rest)
Credential ─< QuotaWindow (generic metric + window + reset_at)
(Credential, ProviderResource) ─< HealthSnapshot
UsageEvent / RequestLog (append-only observability)
```

| Table | Purpose |
|---|---|
| `providers` | `id`, `display_name`, `base_url`, `enabled`, `priority`, `metadata` |
| `accounts` | Groups credentials under a provider |
| `credentials` | `secret_encrypted` only (`gcm1.` on Node, `wc1.` HKDF-SHA256 on Worker); status `active`/`disabled`/`invalid` |
| `resources` | Canonical IDs (`kind`: `llm_model` or `capability`) |
| `provider_resources` | `UNIQUE(resource_id, provider_id, upstream_id)` mapping canonical ↔ upstream IDs |
| `quota_windows` | Generic metrics (`requests`, `*_tokens`, `credits`, `usd`, `searches`, `pages`, `crawl_units`), `window_kind`, `reset_at`, `hard`, `source` |
| `health_snapshots` | Keyed `(credential_id, provider_resource_id)`: counts, latency EMA, `last_error_class`, `cooldown_until` |
| `usage_events` | Per-request metric quantities driving live rolling/calendar rate limits |
| `request_logs` | Per-attempt observability: requested resource, pins, policy, actual route, reason, latency, usage, error |

### Storage Backends

- **Node (`src/db/sqlite-store.ts`)**: Synchronous `SqliteStore` implementing `Store` (`src/core/store.ts`) over SQLite (`src/db/schema.ts`, `pnpm db:migrate`).
- **Cloudflare Worker (`worker/src/d1-store.ts`)**: Request-scoped `D1SnapshotStore` implementing `Store` over Cloudflare D1 (`worker/migrations/0001_init.sql`). Loads required rows in 1–2 `db.batch()` calls, pre-decrypts candidate keys via WebCrypto (`worker/src/crypto.ts`), executes `Router` synchronously, and flushes queued mutations in chunked `db.batch()` calls inside `ctx.waitUntil(...)`. Zero module-level mutable state.

---

## Routing Pipeline

1. **Candidate expansion** — canonical resource → `provider_resources` (resolving `aliasOf` for `auto:free`) → executable routes (`provider × account × credential × provider_resource`).
2. **Hard eligibility** — eliminates routes that cannot serve the request (never mixed with preference scores):
   - pinned to another provider, account, or credential (unless `allowCrossProviderFallback: true`)
   - provider, account, or provider resource disabled; credential status !== `active`
   - capability unsupported by mapping or registered adapter; no adapter registered
   - `requestedTokens > contextTokens`
   - active whole-key cooldown (`rate_limit`, `quota_exhausted`, `auth`) or per-model cooldown
   - hard static quota exhausted (`remaining <= 0`) or live rate window exceeded (`usage_events`)
   - routes with **unknown quota** stay eligible.
3. **Policy scoring** (`src/core/policies.ts`):
   - `auto`: balanced quota headroom + reset urgency + reliability + latency + priority
   - `burn`: `remaining_fraction × urgency(reset)` — consumes expiring quota first
   - `preserve`: favors long-lived remaining headroom
   - `fast`: lowest latency EMA
   - `reliable`: highest recent success score
   - `cheap` / `priority`: configured provider priority order
4. **Key rotation & ordering** — preserves score order; rotates equal-scored keys within a provider. Explicit provider pins are tried first even when cross-provider fallback is enabled.
5. **Execution & streaming** — executes selected adapter within the shared attempt (`maxAttempts: 64`) and time budget. Streams commit on the first normalized chunk (no cross-provider retry after headers are sent); empty streams may fall back, truncated streams are recorded as failures.
6. **Accounting & fallback** — records health, usage events, quota increments, and per-attempt request logs. Retryable failures (`rate_limit`, `quota_exhausted`, `provider_unavailable`, `timeout`, `network`, or `auth` across keys) advance to the next eligible route. `bad_request`, `unsupported`, and `context_limit` stop immediately.
   - Cooldowns: `rate_limit` 60s (whole key), `quota_exhausted` 5m (whole key), `auth` 10m (whole key; HTTP 401 also marks credential `invalid`), `provider_unavailable`/`timeout`/`network` 30s (per model).
   - Configured recurring `calendar_*` quota windows renew automatically once `resetAt` passes; provider credit/fixed windows stay conservative until a fresh observation.

---

## Provider Adapters

The core never embeds provider-specific API details. Adapters (`src/provider-sdk/types.ts`, `src/provider-sdk/registry.ts`) own auth, URL building, request/response translation, validation probes, and error classification (`src/provider-sdk/error-classify.ts`).

- **LLM (`src/adapters/openai-compatible.ts`)**: Single generic adapter serving all OpenAI-compatible providers (`groq`, `openrouter`, `cohere`, `google`, `mistral`, `ollama`, `requesty`, `sealion`, `unorouter`, `xkiro`, `agnes`, `anyapi`, custom HTTPS endpoints). Supports `response_format`, penalties, `seed`, `reasoning_effort`, tool calls, and SSE streaming.
- **Web Tools (`src/adapters/tool-base.ts`, `src/server/tool-catalog.ts`)**: `defineToolAdapter()` factory powering `exa.ts`, `tavily.ts`, `firecrawl.ts`, and `zenrows.ts`. Unsupported capabilities remain unmapped and ineligible.

Adding a new provider requires one adapter (or an OpenAI-compatible provider entry), capability mappings, and mocked-fetch tests — no edits to `src/core/router.ts`.

---

## Security & Secret Handling

- Upstream API keys are encrypted at rest with AES-256-GCM (`MASTER_KEY` ≥ 32 chars): Node uses SHA-256 (`gcm1.`), Workers use HKDF-SHA256 (`wc1.`) and can also decrypt `gcm1.`.
- Upstream secrets are redacted from error messages (`src/shared/redact.ts`) and never returned by any API (Worker admin status returns `••••abcd` hints only).
- Custom `baseUrl` inputs are SSRF-validated (Worker enforces HTTPS-only, non-private IPs via `validateWorkerBaseUrl`).
- **Auth boundaries**: Local Node server is loopback-only and unauthenticated by design; the public Cloudflare Worker protects all `/v1/*`, OpenAI aliases, and `/api/*` routes with constant-time `ROUTER_API_KEY` verification (`Authorization: Bearer` or `x-api-key`).
