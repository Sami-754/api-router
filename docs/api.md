# API Reference

Two runtimes expose the same OpenAI-compatible and web-tool API:

| Runtime | Default Base URL | Auth |
|---|---|---|
| **Local Node server** | `http://127.0.0.1:4500` | None (loopback-only local-first service) |
| **Cloudflare Worker** | `https://api-router.adnanahmedsami7.workers.dev` | `Authorization: Bearer <ROUTER_API_KEY>` or `x-api-key: <ROUTER_API_KEY>` on all `/v1/*` and `/api/*` routes (`/healthz` is public) |

---

## Health

- `GET /healthz` → `{"ok": true, "db": "connected"}` (Worker) or `{"ok": true}` (local)

---

## OpenAI-Compatible & Protocol Endpoints

On the Cloudflare Worker, duplicate/trailing slashes are normalized and `/models`, `/models/:id`, `/chat/completions`, `/responses`, and `/messages` also work without the `/v1` prefix.

### `GET /v1/models` & `GET /v1/models/:id`

- `GET /v1/models` — Returns OpenAI list `{ object: "list", data: [{ id, object: "model", created, owned_by, capabilities }] }`.
- `GET /v1/models/:id` (Worker) — Returns a single OpenAI `Model` object for canonical IDs or `provider::model` pins (`404` `model_not_found` if unknown).

### `POST /v1/chat/completions`

Standard OpenAI Chat Completions payload (supports `stream: true`, `stream_options.include_usage`, `tools`, `tool_choice`, `parallel_tool_calls`, `response_format`, `temperature`, `top_p`, `max_tokens`/`max_completion_tokens`, `frequency_penalty`, `presence_penalty`, `seed`, `reasoning_effort`, nullable optional fields, `role: "developer"`, and text-part content arrays) plus optional `routing`:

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
- `"openai/gpt-oss-20b"` — auto-route canonical model across eligible providers/keys.
- `"groq::openai/gpt-oss-20b"` — pin to provider `groq` (`::` separator preserves `/` in model IDs).
- `"auto:free"` — virtual alias fanning out across enabled free-tier mappings.

Routing headers (body `routing` takes precedence): `X-Router-Provider`, `X-Router-Account`, `X-Router-Credential`, `X-Router-Policy`.

Response headers: `X-Router-Via`, `X-Router-Policy`, `X-Router-Attempts`, `X-Router-Request-ID`.

### `POST /v1/responses`

OpenAI Responses API shim (supports `instructions`, string or item-array `input` including `message`/`developer`/`function_call`/`function_call_output`, flat `tools`, `tool_choice`, `text.format`, `reasoning.effort`, `max_output_tokens`, `stream: true` with `event: response.*` SSE events). Compatible with n8n's OpenAI Chat Model default `Use Responses API: true`.

### `POST /v1/messages`

Anthropic Messages API shim (`{ model, messages, system?, max_tokens, temperature?, stream? }`, Anthropic error envelope).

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

## Cloudflare Worker Admin API (`/api/admin/*`)

All admin routes require `ROUTER_API_KEY` and never return plaintext secrets.

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/admin/import-json` | Validate `{ keys: [{ platform, key, label?, baseUrl?, models?, priority? }], discover? }`, encrypt with `MASTER_KEY`, upsert providers/accounts/keys/routes, refresh `auto:free`; returns redacted summary (`••••abcd`). |
| `POST` | `/api/admin/sync-models` | Re-pull live `/models` across enabled providers and rebuild `auto:free`. |
| `GET` | `/api/admin/status` | Providers, counts, credentials with redacted `hint` (`••••abcd`), active cooldowns, quotas, and last 25 request logs. |
| `PATCH` | `/api/admin/keys/:id` | Update credential `status` (`active`/`disabled`/`invalid`) or `label`. |
| `DELETE` | `/api/admin/keys/:id` | Delete a credential (cascades quotas/health). |
| `PUT` | `/api/admin/quotas` | Upsert a quota window on a credential (`burn` / rate-limit routing). |
| `DELETE` | `/api/admin/quotas/:id` | Delete a quota window. |

---

## Local Server Management API (`/api/*`) & Dashboard

Served by the Node server (`src/server/app.ts`) alongside the React/Vite dashboard at `GET /dashboard`:

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/adapters` | Runtime + installable tool adapters |
| `GET/POST/PATCH/DELETE` | `/api/providers`, `/api/providers/:id` | Manage providers |
| `GET/POST/DELETE` | `/api/accounts`, `/api/accounts/:id` | Manage accounts (`409` on cross-provider move) |
| `POST` | `/api/keys` | Key-first provisioning (`{ providerId, secret, label?, accountId? }`); auto-registers Exa/Tavily/Firecrawl/ZenRows routes |
| `GET/POST/PATCH/DELETE` | `/api/credentials`, `/api/credentials/:id` | Manage encrypted credentials (redacted) |
| `POST` | `/api/credentials/:id/validate` | Live credential probe (`definitive: false` when inconclusive) |
| `GET/POST/DELETE` | `/api/resources`, `/api/resources/:id` | Manage canonical resources |
| `GET/POST/PATCH/DELETE` | `/api/provider-resources`, `/api/provider-resources/:id` | Manage canonical ↔ upstream mappings |
| `GET` | `/api/routes`, `/api/routes/counts` | Expanded routes with quotas/health; batched counts for list views |
| `POST` | `/api/routing/simulate` | Dry-run candidate ranking and eligibility filter reasons |
| `GET/POST/DELETE` | `/api/quotas`, `/api/quotas/:id` | Configure quota windows |
| `GET` | `/api/usage`, `/api/requests`, `/api/requests/:id`, `/api/overview` | Usage sums, per-attempt history, dashboard summary |
| `GET/PATCH` | `/api/settings` | Runtime default policy |
| `POST` | `/api/maintenance/validate`, `/api/maintenance/sync` | Batch credential validation / live catalog sync |

---

## Stdio MCP Server

`pnpm mcp` (`src/server/mcp.ts`) exposes `web_search`, `web_scrape`, `web_extract`, `web_crawl`, `web_map`, and `chat` over stdio, forwarding every call to `ROUTER_URL` (default `http://127.0.0.1:4500`, `ROUTER_TIMEOUT_MS` default `90000`). When targeting the Cloudflare Worker, pass `ROUTER_API_KEY` (or keep it in gitignored `worker/.dev.vars`, which `pnpm mcp` reads automatically).
