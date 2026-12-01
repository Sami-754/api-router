# STATE.md

## Current Status (2026-12-01)

### Cloudflare Worker + D1 (Live)

- **Endpoint:** `https://api-router.adnanahmedsami7.workers.dev` (cron `17 3 * * *` prunes `usage_events` >32d and `request_logs` >30d)
- **Remote D1:** `api-router` (`cf9e030b-784e-452e-831a-811bcfaadf0a`, APAC, migration `worker/migrations/0001_init.sql` applied)
- **Secrets:** `MASTER_KEY` and `ROUTER_API_KEY` uploaded via `wrangler secret bulk` (local copy in gitignored `worker/.dev.vars`)
- **OpenAI / n8n compatibility:** `GET /v1/models` (with `created`), `GET /v1/models/:id`, path normalization (duplicate/trailing slashes and `/v1`-less OpenAI aliases), permissive nullable `POST /v1/chat/completions` (`response_format`, penalties, `seed`, `reasoning_effort`, `stream_options.include_usage`, `developer` role, text-part array flattening), and full `POST /v1/responses` (`instructions`, item arrays, tool translation, `event: response.*` SSE).
- **Synced catalog:**
  - **12 active providers, 244 accounts, 245 encrypted credentials** (`agnes`, `anyapi`, `cohere`, `google`, `groq`, `mistral`, `ollama`, `openrouter`, `requesty`, `sealion`, `unorouter`, `xkiro`; `lan-ollama` skipped as LAN-only, `nara` skipped with 0 creds)
  - **822 canonical models (`850` non-alias routes)** after pruning 476 proprietary Claude/Anthropic & OpenAI routes (kept open-weight `gpt-oss`) and trimming `openrouter` to `openrouter/free` only.
  - Note: do not run `POST /api/admin/sync-models` on the Worker if you want to preserve the curated/trimmed model list.
  - Tool adapters (`exa`, `tavily`, `firecrawl`, `zenrows`) are deployed and ready for keys via `pnpm cf:sync-keys`.

### Local Node Server + Dashboard

- **Service:** `api-router.service` (systemd user unit `deploy/api-router.service`, loopback `http://127.0.0.1:4500`, `./data/router.db`, no auth by design). Rebuild/restart with `pnpm build && systemctl --user restart api-router.service`.
- **Dashboard:** React 19 + Vite + TypeScript in `web/` served at `/dashboard` (`pnpm web:build`). Key-first `/add` page auto-provisions Exa, Tavily, Firecrawl, and ZenRows adapters/mappings.
- **MCP server:** stdio wrapper via `pnpm mcp` (`src/server/mcp.ts`).
- **Shell note:** if `NODE_ENV=production` is set in the environment, use `pnpm install --prod=false` to install devDependencies.

### Verification

- `pnpm typecheck`, `pnpm lint`, `pnpm format:check`: clean across `src/`, `web/`, and `worker/`.
- `vitest run`: **17/17 test files, 137/137 tests passing** (including `worker/test/worker.test.ts`).
- Live Worker verified: `/healthz`, `/v1/models`, `/v1/models/:id`, `/v1/chat/completions` (sync + SSE), `/v1/responses` (sync + SSE), `openrouter/free`, and automatic multi-key failover.

### Documentation Layout

Consolidated from 15 markdown files down to 5 current docs: `README.md`, `ARCHITECTURE.md`, `docs/api.md`, `STATE.md`, and `AGENTS.md`.
