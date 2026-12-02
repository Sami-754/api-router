# API Reference

Cloudflare Worker base URL: `https://api-router.adnanahmedsami7.workers.dev` (local dev via `pnpm dev` at `http://127.0.0.1:8787`).

- **Auth:** `Authorization: Bearer <ROUTER_API_KEY>` (case-insensitive scheme) or `x-api-key: <ROUTER_API_KEY>` on all `/v1/*`, OpenAI aliases, and `/api/*` routes. `/healthz` is public.
- **Path normalization:** Duplicate/trailing slashes are collapsed and `/models`, `/models/:id`, `/chat/completions`, `/responses`, and `/messages` also work without the `/v1` prefix.
- **CORS:** Exposes `X-Router-Via`, `X-Router-Policy`, `X-Router-Attempts`, and `X-Router-Request-ID`.

---

## Health

- `GET /healthz` → `{"ok": true, "db": "connected"}` (`503` if D1 unreachable)

---

## OpenAI-Compatible & Protocol Endpoints

### `GET /v1/models` & `GET /v1/models/:id`

- `GET /v1/models` — Lists routable provider-scoped LLM models (with at least one enabled route on an enabled provider/account with an active credential) using `provider/<model-id>` IDs (e.g. `groq/openai/gpt-oss-20b`, `mistral/mistral-small-latest`, `openrouter/free`) plus `auto:free` (`owned_by: "router"`): `{ object: "list", data: [{ id, object: "model", created, owned_by, capabilities }] }`.
- `GET /v1/models/:id` — Resolves `provider/<model-id>` pins, `provider::model` pins, canonical IDs, or upstream model aliases (`404` `model_not_found` if unmapped on the requested provider).

### `POST /v1/chat/completions`

Standard OpenAI Chat Completions payload (supports `stream: true`, `stream_options.include_usage`, `tools`, `tool_choice`, `parallel_tool_calls`, `response_format`, `temperature`, `top_p`, `max_tokens`/`max_completion_tokens`, `frequency_penalty`, `presence_penalty`, `seed`, `reasoning_effort`, `reasoning_content` pass-through, nullable optional fields, `role: "developer"`, and text-part content arrays) plus optional `routing`:

```json
{
  "model": "groq::openai/gpt-oss-20b",
  "messages": [{ "role": "user", "content": "hello" }],
  "routing": {
    "provider": "groq",
    "account": "groq-main",
    "credential": "cred-groq-main",
    "policy": "burn",
    "allowCrossProviderFallback": false,
    "estimatedCost": 2000
  }
}
```

Model string forms:
- `"groq/openai/gpt-oss-20b"` — provider-prefixed model ID (as returned by `GET /v1/models`), pinned to `groq`.
- `"groq::openai/gpt-oss-20b"` — explicit `::` provider pin (preserves `/` in upstream model IDs).
- `"openai/gpt-oss-20b"` — auto-route canonical model across eligible providers/keys.
- `"auto:free"` — virtual alias fanning out across enabled free-tier mappings.

Routing headers (body `routing` takes precedence): `X-Router-Provider`, `X-Router-Account`, `X-Router-Credential`, `X-Router-Policy`.

Response headers: `X-Router-Via`, `X-Router-Policy`, `X-Router-Attempts`, `X-Router-Request-ID`.

### `POST /v1/responses`

OpenAI Responses API shim (n8n v2 default compatible): supports `instructions`, string or item-array `input` (`message`, `developer`, `function_call`, `function_call_output`), flat `tools`, `tool_choice`, `text.format`, `reasoning.effort`, `max_output_tokens`, and `stream: true` emitting full `event: response.*` SSE lifecycles including streamed `function_call` tool calls.

### `POST /v1/messages`

Anthropic Messages API shim: supports `system`, `messages` (text, `tool_use`, `tool_result` blocks), `tools`, `tool_choice`, `max_tokens`, `temperature`, `top_p`, `stop_sequences`, `stream: true`, accurate `stop_reason` (`end_turn`, `max_tokens`, `tool_use`), and Anthropic error envelopes.

---

## Web Tool Endpoints

Capability-addressed routing across configured providers (pin via `routing.provider` or `X-Router-Provider`):

| Capability | Exa | Tavily | Firecrawl | ZenRows |
|---|---|---|---|---|
| `web.search` | `/search` | `/search` | `/v2/search` | — |
| `web.scrape` | `/contents` | `/extract` | `/v2/scrape` | `/v1/` |
| `web.extract` | `/contents` | `/extract` | scrape fan-out | fetch fan-out |
| `web.crawl` | — | `/crawl` | `/v2/crawl` (polled) | `/v1/crawls` (polled) |
| `web.map` | — | `/map` | `/v2/map` | `/v1/crawls` |

- `POST /v1/tools/search` — `{ query, maxResults?, includeDomains?, excludeDomains?, recencyDays?, routing? }`
- `POST /v1/tools/scrape` — `{ url, maxChars?, onlyMainContent?, routing? }`
- `POST /v1/tools/extract` — `{ urls[1..20], query?, routing? }`
- `POST /v1/tools/crawl` — `{ url, limit?, includePaths?, excludePaths?, routing? }`
- `POST /v1/tools/map` — `{ url, limit?, routing? }`

Usage metrics recorded per capability: `searches`, `pages`, `crawl_units`.

---

## Admin API (`/api/admin/*`)

All admin routes require `ROUTER_API_KEY` and never return plaintext secrets.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/admin/status` | Providers, counts, credentials with redacted `hint` (`••••abcd`), active cooldowns, quotas, and last 25 request logs. |
| `GET` | `/api/admin/requests` | Query request history (`?limit=1..200&status=success|error&provider=<id>`). |
| `POST` | `/api/admin/simulate` | Dry-run candidate scoring & eligibility filter breakdown for `{ model?, resource?, capability?, policy?, provider?, account?, credential?, allowCrossProviderFallback?, requestedTokens?, estimatedCost? }`. |
| `POST` | `/api/admin/import-json` | Validate `{ keys: [{ platform, key, label?, baseUrl?, models?, priority? }], discover? }`, encrypt with `MASTER_KEY`, upsert providers/accounts/keys/routes, refresh `auto:free`; returns redacted summary. |
| `POST` | `/api/admin/sync-models` | Fetch live `/models` across every enabled LLM provider, filter out metadata-blocked (`active: false`, `access.available: false`, `completion_chat: false`, `mode != chat`, non-chat `supported_endpoint_types`, non-text `output_modalities`, `:batch` endpoints) and name-blocked/non-chat models, prune stale routes, and rebuild `auto:free`. Optional body `{ providers?: string[], skipProprietary?: boolean (default true), freeOnlyProviders?: string[] (default ["openrouter"]), blockPatterns?: string[] }`. |
| `PATCH` | `/api/admin/providers/:id` | Update `displayName`, `baseUrl` (SSRF-validated), `enabled`, or `priority`. |
| `PATCH` | `/api/admin/keys/:id` | Update credential `status` (`active`/`disabled`/`invalid`) or `label`. |
| `DELETE` | `/api/admin/keys/:id` | Delete a credential (cascades quotas/health). |
| `POST` | `/api/admin/keys/:id/clear-cooldown` | Clear cooldowns for a key; pass `{ "reactivate": true }` to also restore an `invalid` key to `active`. |
| `POST` | `/api/admin/cooldowns/clear` | Clear all active cooldowns across all credentials/models. |
| `PUT` | `/api/admin/quotas` | Upsert a quota window on a credential (`burn` / rate-limit routing). |
| `DELETE` | `/api/admin/quotas/:id` | Delete a quota window. |

---

## Stdio MCP Server

`pnpm mcp` ([src/mcp.ts](../src/mcp.ts)) exposes `web_search`, `web_scrape`, `web_extract`, `web_crawl`, `web_map`, and `chat` over stdio, forwarding every call to `ROUTER_URL` (falls back to `ROUTER_WORKER_URL`, `worker/.dev.vars`, or `http://127.0.0.1:8787`, with `ROUTER_TIMEOUT_MS` default `90000`). Automatically attaches `Authorization: Bearer <ROUTER_API_KEY>` from env or gitignored `worker/.dev.vars`.
