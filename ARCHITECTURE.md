# Architecture

API Router is a quota-aware **resource router + credential orchestrator** built for **Cloudflare Workers + Cloudflare D1**.

- **Worker Runtime (`worker/`)** — headless Web Standard `fetch`/`scheduled` Worker (`worker/src/handlers.ts`), request-scoped D1 store (`worker/src/d1-store.ts`), SSRF-validated catalog (`worker/src/catalog.ts`), and JSON key importer (`worker/src/importer.ts`).
- **Routing Core & Adapters (`src/`)** — provider-agnostic routing engine (`src/core/*`), generic OpenAI-compatible & web-tool adapters (`src/adapters/*`), provider SDK & rate-header parser (`src/provider-sdk/*`), model/tool catalogs (`src/catalog/*`), pure WebCrypto vault & Zod schemas (`src/shared/*`), and stdio MCP forwarder (`src/mcp.ts`).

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
| `credentials` | `secret_encrypted` (`wc1.` HKDF-SHA256 AES-256-GCM; decrypts legacy `gcm1.`); status `active`/`disabled`/`invalid` |
| `resources` | Canonical IDs (`kind`: `llm_model` or `capability`) |
| `provider_resources` | `UNIQUE(resource_id, provider_id, upstream_id)` mapping canonical ↔ upstream IDs |
| `quota_windows` | Generic metrics (`requests`, `*_tokens`, `credits`, `usd`, `searches`, `pages`, `crawl_units`), `window_kind`, `reset_at`, `hard`, `source` |
| `health_snapshots` | Keyed `(credential_id, provider_resource_id)`: counts, latency EMA, `last_error_class`, `cooldown_until`, `last_success_at` |
| `usage_events` | Per-request metric quantities driving live rolling/calendar rate limits |
| `request_logs` | Per-attempt observability: requested resource, pins, policy, actual route, reason, latency, usage, error |

### Scoped D1 Snapshot Store (`worker/src/d1-store.ts`)

`D1SnapshotStore` keeps `Router` synchronous and completely decoupled from D1 while minimizing D1 row reads and Worker CPU time:

1. **Scoped reads (`loadForExecution`)** — Batch 1 loads only the target resource, its `provider_resources` (+ `aliasOf` sources), and `providers`. Batch 2 loads `accounts`, `credentials`, `quota_windows`, and `health_snapshots` **only for candidate providers** (narrowed to the pinned provider when applicable). Batch 3 queries `usage_events` **only if** candidate credentials actually have live rolling/calendar rate windows or overdue renewable configured windows.
2. **Lazy WebCrypto decryption** — Credentials are **never** decrypted upfront during execution; a request-scoped `SecretVault` imports HKDF key material once and decrypts only the selected credential(s) on demand inside `Router.resolveRoute()`.
3. **Atomic write-batching (`flushQuietly`)** — Queued mutations flush in chunked `db.batch()` calls inside `ctx.waitUntil(...)` with structured error logging. `health_snapshots` and `quota_windows` use atomic SQL increments/merges so concurrent Worker isolates cannot clobber counters or overwrite a fresher 429 cooldown.
4. **Zero module-level mutable state** — Safe across Cloudflare isolate reuse. Smart Placement (`placement.mode = "smart"`) optimizes Worker-to-D1/upstream proximity.

---

## Routing Pipeline

1. **Candidate expansion** — canonical resource → `provider_resources` (resolving `aliasOf` for `auto:free`) → executable routes (`provider × account × credential × provider_resource`), carrying `isFree` and optional `costPer1M`.
2. **Hard eligibility** — eliminates ineligible routes before scoring:
   - pinned to another provider, account, or credential (unless `allowCrossProviderFallback: true`)
   - provider, account, or provider resource disabled; credential status !== `active`
   - capability unsupported by mapping or registered adapter; no adapter registered
   - `requestedTokens > contextTokens`
   - active whole-key cooldown (`rate_limit`, `quota_exhausted`, `auth`) or per-model cooldown
   - hard static / active `response_headers` quota exhausted (`remaining <= 0`) or live rate window exceeded (`usage_events`)
   - routes with **unknown quota** stay eligible; expired `response_headers` windows automatically stop constraining once `resetAt` passes.
3. **Policy scoring** (`src/core/policies.ts`):
   - `auto`: balanced quota headroom (with `estimatedCost` token fit) + reset urgency + Beta-smoothed reliability `(s + 4) / (n + 5)` + provider-baseline latency + priority
   - `burn`: `remaining_fraction × costFit × urgency(reset)` — consumes expiring quota first
   - `preserve`: favors long-lived remaining headroom
   - `fast`: lowest latency EMA (falling back to provider/model baseline for untouched keys)
   - `reliable`: highest Beta-smoothed success score
   - `cheap`: prefers free-tier routes first, then lowest `costPer1M`, then provider priority
   - `priority`: configured provider priority order
4. **Stateless LRU key rotation** — within equal/near-tied scores of the same `(provider, upstreamId)`, keys are ordered by persisted `lastSuccessAt` ascending (unused/oldest first), breaking ties with a crypto-random offset on stateless Workers so bursts distribute across the entire key pool without hammering key #1. Explicit provider pins always try first.
5. **Execution, timeout budgeting & streaming** — executes within a shared attempt (`maxAttempts: 64`) and time budget (`55s`), capping early attempts (`20s`) when fallback candidates remain so a hung provider cannot starve fallbacks. Streams commit on the first normalized chunk; client disconnects cancel upstream reads without penalizing upstream health, while empty or truncated streams are recorded as failures.
6. **Adaptive accounting & smart failover**:
   - Parses `Retry-After` and `x-ratelimit-*` headers (`src/provider-sdk/rate-headers.ts`) on both 200 and error responses, applying exact provider cooldowns and upserting `response_headers` quota snapshots.
   - `auth` (401 retires key), `rate_limit`, and `quota_exhausted` rotate to the next key on the same provider before crossing providers.
   - `provider_unavailable` (5xx), `timeout`, and `network` apply bounded exponential backoff (`30s → 60s → 120s → 240s → 480s`), immediately demote remaining keys of that failing `(provider, upstreamId)` behind alternate providers/models, and cap same-upstream outage retries at 2.
   - `unsupported` (404) and `context_limit` skip duplicate keys of the same `(provider, upstreamId)` and continue failing over to other providers or models (e.g. inside `auto:free`).
   - `bad_request` and non-retryable adapter errors stop immediately.

---

## Provider Adapters

Core never embeds provider-specific API details. Adapters (`src/provider-sdk/types.ts`, `src/provider-sdk/registry.ts`) own auth, URL building, request/response translation, rate-header parsing, validation probes, and error classification.

- **LLM (`src/adapters/openai-compatible.ts`)**: Single generic adapter serving all OpenAI-compatible providers (`agnes`, `anyapi`, `cerebras`, `cloudflare`, `cohere`, `deepseek`, `fireworks`, `google`, `groq`, `huggingface`, `mistral`, `nara`, `ollama`, `openai`, `opencode`, `openrouter`, `requesty`, `sealion`, `together`, `unorouter`, `xkiro`, custom HTTPS endpoints). Preserves `reasoning_content`, handles structured array content, extracts rate-limit headers, and automatically retries once without `stream_options` if an upstream rejects it.
- **Web Tools (`src/adapters/tool-base.ts`, `src/catalog/tools.ts`)**: `defineToolAdapter()` factory powering `exa.ts`, `tavily.ts`, `firecrawl.ts`, plus `zenrows.ts`. Supports `recencyDays`, `onlyMainContent`, `Retry-After`, and auth/quota/rate-limit failover during multi-URL extraction.

---

## Security & Secret Handling

- Pure WebCrypto HKDF-SHA256 → AES-256-GCM (`wc1.`) at rest via `MASTER_KEY` (≥ 32 chars); also decrypts legacy `gcm1.` ciphertexts.
- Upstream secrets are redacted from error messages (`src/shared/redact.ts`) and never returned by any API (`/api/admin/status` returns `••••abcd` hints only).
- Custom `baseUrl` inputs pass `validateWorkerBaseUrl()` (HTTPS-only, strips trailing dots, blocks RFC 6890 non-global IPv4, `localhost`/`*.localhost`/`*.local`/`*.internal`, IPv6 loopback/ULA/link-local/multicast, and IPv4-mapped IPv6 bypasses while permitting public domains starting with `fc`/`fd`).
- Stream-bounded request body reader rejects oversized payloads (`413`) incrementally even when `Content-Length` is absent.
- All `/v1/*`, `/v1`-less OpenAI aliases, and `/api/*` routes enforce constant-time SHA-256 `ROUTER_API_KEY` verification (`Authorization: Bearer` case-insensitive or `x-api-key`).
