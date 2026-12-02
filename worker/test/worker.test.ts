import { createCipheriv, createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decryptSecretAsync, encryptSecretAsync } from "../src/crypto.js";
import type { WorkerEnv } from "../src/env.js";
import { createWorkerHandler } from "../src/handlers.js";

/** Helper to produce a legacy `gcm1.` ciphertext for backward-compat decrypt testing. */
function legacyGcm1Encrypt(plaintext: string, masterKey: string): string {
  const key = createHash("sha256").update(masterKey, "utf8").digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `gcm1.${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}`;
}

const MIGRATION_SQL = readFileSync(
  resolve(process.cwd(), "worker/migrations/0001_init.sql"),
  "utf8",
);

const MASTER_KEY = "test-master-key-must-be-at-least-32-chars-long";
const ROUTER_API_KEY = "rk-test-worker-secret-token";

/** Minimal D1Database shim backed by in-memory better-sqlite3 for Worker tests. */
function createMockD1() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(MIGRATION_SQL);

  class MockStatement {
    constructor(
      private sql: string,
      private params: unknown[] = [],
    ) {}
    bind(...params: unknown[]) {
      return new MockStatement(this.sql, params);
    }
    async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
      const row = sqlite.prepare(this.sql).get(...this.params) as
        Record<string, unknown> | undefined;
      if (!row) return null;
      if (col) return (row[col] as T) ?? null;
      return row as T;
    }
    async all<T = Record<string, unknown>>() {
      const results = sqlite.prepare(this.sql).all(...this.params) as T[];
      return {
        results,
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      };
    }
    async run() {
      const info = sqlite.prepare(this.sql).run(...this.params);
      return {
        results: [],
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: info.changes,
          last_row_id: Number(info.lastInsertRowid),
          changed_db: info.changes > 0,
          changes: info.changes,
        },
      };
    }
    async raw() {
      return sqlite
        .prepare(this.sql)
        .raw(true)
        .all(...this.params);
    }
  }

  const db = {
    prepare(sql: string) {
      return new MockStatement(sql);
    },
    async batch(stmts: MockStatement[]) {
      const tx = sqlite.transaction(() =>
        stmts.map((s) => {
          const trimmed = s["sql"].trim().toUpperCase();
          if (trimmed.startsWith("SELECT")) {
            const results = sqlite
              .prepare(s["sql"])
              .all(...s["params"]) as Record<string, unknown>[];
            return { results, success: true, meta: {} };
          }
          const info = sqlite.prepare(s["sql"]).run(...s["params"]);
          return {
            results: [],
            success: true,
            meta: { changes: info.changes },
          };
        }),
      );
      return tx();
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, sqlite };
}

function createHarness(fetchImpl?: typeof fetch) {
  const { db, sqlite } = createMockD1();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  const env: WorkerEnv = {
    DB: db,
    MASTER_KEY,
    ROUTER_API_KEY,
  };
  const handler = createWorkerHandler({ fetchImpl });

  async function call(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (!headers.has("authorization") && !headers.has("x-api-key")) {
      headers.set("authorization", `Bearer ${ROUTER_API_KEY}`);
    }
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const req = new Request(`https://worker.test${path}`, { ...init, headers });
    const res = await handler.fetch(req, env, ctx);
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("text/event-stream")) {
      await Promise.all(pending.splice(0, pending.length));
    }
    return res;
  }

  return {
    db,
    sqlite,
    env,
    ctx,
    handler,
    call,
    flush: () => Promise.all(pending.splice(0)),
  };
}

describe("Cloudflare Worker vault & auth", () => {
  it("encrypts/decrypts via WebCrypto HKDF+AES-GCM and supports legacy gcm1", async () => {
    const enc = await encryptSecretAsync("sk-secret-1234", MASTER_KEY);
    expect(enc.startsWith("wc1.")).toBe(true);
    expect(await decryptSecretAsync(enc, MASTER_KEY)).toBe("sk-secret-1234");

    const legacy = legacyGcm1Encrypt("sk-legacy-5678", MASTER_KEY);
    expect(legacy.startsWith("gcm1.")).toBe(true);
    expect(await decryptSecretAsync(legacy, MASTER_KEY)).toBe("sk-legacy-5678");
  });

  it("checks healthz publicly and enforces bearer auth on /v1 and /api", async () => {
    const h = createHarness();
    const health = await h.handler.fetch(
      new Request("https://worker.test/healthz"),
      h.env,
      h.ctx,
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, db: "connected" });

    const unauth = await h.handler.fetch(
      new Request("https://worker.test/v1/models"),
      h.env,
      h.ctx,
    );
    expect(unauth.status).toBe(401);

    const wrong = await h.handler.fetch(
      new Request("https://worker.test/api/admin/status", {
        headers: { "x-api-key": "wrong-key" },
      }),
      h.env,
      h.ctx,
    );
    expect(wrong.status).toBe(401);

    const ok = await h.call("/v1/models");
    expect(ok.status).toBe(200);
    expect((await h.call("/v1//models")).status).toBe(200);
    expect((await h.call("/v1/models/")).status).toBe(200);
    expect((await h.call("/models")).status).toBe(200);
    const unauthAlias = await h.handler.fetch(
      new Request("https://worker.test/models"),
      h.env,
      h.ctx,
    );
    expect(unauthAlias.status).toBe(401);
  });
});

describe("Cloudflare Worker key import, routing, failover & streaming", () => {
  it("imports JSON keys idempotently, redacts hints, and blocks SSRF base URLs", async () => {
    const h = createHarness();
    const res1 = await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "groq",
            key: "gsk_alpha_9999",
            label: "main",
            models: ["llama-3.3-70b-versatile", "qwen-free"],
          },
          {
            platform: "openrouter",
            key: "sk-or-beta-8888",
            label: "personal",
            models: ["llama-3.3-70b-versatile"],
          },
          {
            platform: "tavily",
            key: "tvly-gamma-7777",
            label: "search",
          },
        ],
      }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      credentialsAdded: number;
      credentialsSkipped: number;
      autoFreeModels: number;
    };
    expect(body1.credentialsAdded).toBe(3);
    expect(body1.credentialsSkipped).toBe(0);
    expect(body1.autoFreeModels).toBeGreaterThanOrEqual(1);

    // Re-importing the exact same keys must skip duplicates.
    const res2 = await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          { platform: "groq", key: "gsk_alpha_9999", label: "main" },
          { platform: "tavily", key: "tvly-gamma-7777", label: "search" },
        ],
      }),
    });
    const body2 = (await res2.json()) as {
      credentialsAdded: number;
      credentialsSkipped: number;
    };
    expect(body2.credentialsAdded).toBe(0);
    expect(body2.credentialsSkipped).toBe(2);

    // Status exposes redacted hints, never raw secrets.
    const statusRes = await h.call("/api/admin/status");
    const statusText = await statusRes.text();
    expect(statusText).not.toContain("gsk_alpha_9999");
    expect(statusText).not.toContain("sk-or-beta-8888");
    expect(statusText).toContain("••••9999");
    expect(statusText).toContain("••••8888");

    // SSRF guard rejects loopback / metadata / http custom URLs.
    const badUrl = await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "custom",
            key: "sk-local",
            baseUrl: "http://169.254.169.254/latest",
          },
        ],
      }),
    });
    expect(badUrl.status).toBe(400);
  });

  it("routes /v1/chat/completions with provider::model pinning, fallback, and burn quotas", async () => {
    const calls: Array<{ url: string; auth: string; model: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, auth, model: body.model });

      // Groq returns 429 rate limit so unpinned requests fail over to OpenRouter.
      if (url.includes("api.groq.com")) {
        return new Response(
          JSON.stringify({ error: { message: "rate limited" } }),
          { status: 429 },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-up",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `ok from ${body.model}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const h = createHarness(mockFetch);
    await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "groq",
            key: "gsk_fail_1111",
            label: "groq-main",
            priority: 10,
            models: ["llama-3.3-70b-versatile"],
          },
          {
            platform: "openrouter",
            key: "sk-or-ok_2222",
            label: "or-main",
            priority: 20,
            models: ["llama-3.3-70b-versatile"],
          },
        ],
      }),
    });

    // 1. Pinned groq:: request must NOT cross to openrouter.
    const pinnedRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "groq::llama-3.3-70b-versatile",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(pinnedRes.status).toBe(429);
    expect(calls.every((c) => c.url.includes("api.groq.com"))).toBe(true);

    // Clear cooldown on groq and test automatic cross-provider failover.
    h.sqlite.exec("DELETE FROM health_snapshots");
    calls.length = 0;

    const autoRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(autoRes.status).toBe(200);
    expect(autoRes.headers.get("X-Router-Via")).toBe(
      "openrouter/llama-3.3-70b-versatile",
    );
    expect(autoRes.headers.get("X-Router-Attempts")).toBe("2");
    const autoJson = (await autoRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(autoJson.choices[0]?.message.content).toBe(
      "ok from llama-3.3-70b-versatile",
    );

    // 2. Burn routing selects route expiring sooner when configured via PUT /api/admin/quotas.
    h.sqlite.exec("DELETE FROM health_snapshots");
    await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "openrouter",
            key: "sk-or-later_3333",
            label: "later-reset",
            models: ["llama-3.3-70b-versatile"],
          },
        ],
      }),
    });
    const statusJson = (await (await h.call("/api/admin/status")).json()) as {
      credentials: Array<{ id: string; providerId: string; hint: string }>;
    };
    const credSoon = statusJson.credentials.find((c) => c.hint === "••••2222")!;
    const credLater = statusJson.credentials.find(
      (c) => c.hint === "••••3333",
    )!;
    const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const inTwentyDays = new Date(Date.now() + 20 * 86_400_000).toISOString();

    await h.call("/api/admin/quotas", {
      method: "PUT",
      body: JSON.stringify({
        credentialId: credSoon.id,
        metric: "requests",
        limitValue: 1000,
        usedValue: 50,
        remainingValue: 950,
        windowKind: "calendar_month",
        resetAt: inTwoDays,
      }),
    });
    await h.call("/api/admin/quotas", {
      method: "PUT",
      body: JSON.stringify({
        credentialId: credLater.id,
        metric: "requests",
        limitValue: 1000,
        usedValue: 50,
        remainingValue: 950,
        windowKind: "calendar_month",
        resetAt: inTwentyDays,
      }),
    });

    calls.length = 0;
    const burnRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "openrouter::llama-3.3-70b-versatile",
        routing: { policy: "burn" },
        messages: [{ role: "user", content: "burn test" }],
      }),
    });
    expect(burnRes.status).toBe(200);
    expect(calls[0]?.auth).toBe("Bearer sk-or-ok_2222");
  });

  it("streams SSE responses, routes tools/protocols, manages keys, and runs cron prune", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.tavily.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "CF Docs",
                url: "https://developers.cloudflare.com",
                content: "Workers",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/chat/completions")) {
        const sse = [
          'data: {"choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const h = createHarness(mockFetch);
    await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "openai",
            key: "sk-openai-5555",
            label: "oai",
            models: ["gpt-4o-mini"],
          },
          {
            platform: "tavily",
            key: "tvly-search-6666",
            label: "tv",
          },
        ],
      }),
    });

    // Streaming chat
    const streamRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [{ role: "user", content: "say hello" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain(
      "text/event-stream",
    );
    const sseText = await streamRes.text();
    await h.flush();
    expect(sseText).toContain('"content":"hel"');
    expect(sseText).toContain('"content":"lo"');
    expect(sseText).toContain("data: [DONE]");

    // Tool search
    const searchRes = await h.call("/v1/tools/search", {
      method: "POST",
      body: JSON.stringify({ query: "cloudflare workers" }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      results: Array<{ title: string }>;
    };
    expect(searchJson.results[0]?.title).toBe("CF Docs");

    // Key PATCH + DELETE
    const statusJson = (await (await h.call("/api/admin/status")).json()) as {
      credentials: Array<{ id: string }>;
    };
    const keyId = statusJson.credentials[0]!.id;
    const patchRes = await h.call(`/api/admin/keys/${keyId}`, {
      method: "PATCH",
      body: JSON.stringify({ label: "renamed", status: "disabled" }),
    });
    expect(patchRes.status).toBe(200);
    const delRes = await h.call(`/api/admin/keys/${keyId}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    // Scheduled cron prune deletes old usage_events & request_logs
    h.sqlite
      .prepare(
        "INSERT INTO request_logs (id, requested_resource_id, policy, attempts, status, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "old_log",
        "llm:model:gpt-4o-mini",
        "auto",
        1,
        "success",
        10,
        "2020-01-01T00:00:00.000Z",
      );
    await h.handler.scheduled({} as ScheduledController, h.env, h.ctx);
    await h.flush();
    const remainingOld = h.sqlite
      .prepare("SELECT id FROM request_logs WHERE id = 'old_log'")
      .get();
    expect(remainingOld).toBeUndefined();
  });

  it("matches OpenAI & n8n Chat Completions, Models, and Responses API specs", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      receivedBodies.push(body);
      if (body.stream) {
        const sse = [
          'data: {"choices":[{"index":0,"delta":{"content":"pong"}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":2,"total_tokens":8}}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: '{"ok":true}',
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const h = createHarness(mockFetch);
    await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "openai",
            key: "sk-oai-compat-4242",
            label: "compat",
            models: ["gpt-4o-mini"],
          },
        ],
      }),
    });

    // 1. GET /v1/models includes `created` timestamp & GET /v1/models/:id works
    const listRes = await h.call("/v1/models");
    const listJson = (await listRes.json()) as {
      object: string;
      data: Array<{
        id: string;
        object: string;
        created: number;
        owned_by: string;
      }>;
    };
    expect(listJson.object).toBe("list");
    expect(typeof listJson.data[0]?.created).toBe("number");

    const oneRes = await h.call("/v1/models/openai::gpt-4o-mini");
    expect(oneRes.status).toBe(200);
    const oneJson = (await oneRes.json()) as { id: string; owned_by: string };
    expect(oneJson.id).toBe("openai::gpt-4o-mini");
    expect(oneJson.owned_by).toBe("openai");

    const missingRes = await h.call("/v1/models/does-not-exist");
    expect(missingRes.status).toBe(404);

    // 2. Chat Completions accepts null optional params, array text content, developer role & response_format
    const chatRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          { role: "developer", content: "Return json" },
          { role: "user", content: [{ type: "text", text: "ping" }] },
        ],
        temperature: null,
        max_tokens: null,
        top_p: null,
        stop: null,
        response_format: { type: "json_object" },
        frequency_penalty: 0.2,
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      system_fingerprint: string;
      choices: Array<{
        logprobs: null;
        message: { refusal: null; content: string };
      }>;
    };
    expect(chatJson.system_fingerprint).toBe("fp_router");
    expect(chatJson.choices[0]?.logprobs).toBeNull();
    expect(chatJson.choices[0]?.message.refusal).toBeNull();
    expect(receivedBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(receivedBodies[0]?.frequency_penalty).toBe(0.2);
    expect(receivedBodies[0]?.messages).toEqual([
      { role: "system", content: "Return json" },
      { role: "user", content: "ping" },
    ]);

    // 3. Streaming Chat Completions sends role: "assistant" + stream_options.include_usage chunk
    const chatStreamRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    const chatSse = await chatStreamRes.text();
    await h.flush();
    expect(chatSse).toContain('"role":"assistant"');
    expect(chatSse).toContain('"total_tokens":8');

    // 4. n8n default Responses API (non-stream + SSE with event: headers + instructions + tools)
    const respRes = await h.call("/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        instructions: "Be concise",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        ],
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Lookup value",
            parameters: { type: "object", properties: {} },
          },
        ],
        max_output_tokens: null,
        temperature: null,
      }),
    });
    expect(respRes.status).toBe(200);
    const respJson = (await respRes.json()) as {
      object: string;
      status: string;
      output_text: string;
      output: Array<{ type: string; status: string }>;
    };
    expect(respJson.object).toBe("response");
    expect(respJson.status).toBe("completed");
    expect(respJson.output_text).toBe('{"ok":true}');
    expect(respJson.output[0]?.status).toBe("completed");

    const respStreamRes = await h.call("/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-4o-mini",
        input: "ping",
        stream: true,
      }),
    });
    const respSse = await respStreamRes.text();
    await h.flush();
    expect(respSse).toContain("event: response.created");
    expect(respSse).toContain("event: response.output_text.delta");
    expect(respSse).toContain("event: response.completed");
  });

  it("exposes provider/<model-id> in /v1/models, routes slash-prefixed pins, and filters blocked live models on sync", async () => {
    const upstreamCalls: Array<{ url: string; model?: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://api.groq.com/openai/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "openai/gpt-oss-20b",
                active: true,
                output_modalities: ["text"],
                context_window: 131072,
              },
              {
                id: "allam-2-7b",
                active: true,
                output_modalities: ["text"],
                context_window: 4096,
              },
              {
                id: "canopylabs/orpheus-v1-english",
                active: true,
                output_modalities: ["speech"],
              },
              {
                id: "meta-llama/llama-prompt-guard-2-86m",
                active: true,
                output_modalities: ["text"],
              },
              {
                id: "custom-blocked-beta",
                active: true,
                output_modalities: ["text"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://openrouter.ai/api/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "openrouter/free", context_length: 200000 },
              { id: "google/gemma-4-26b-a4b-it:free", context_length: 262144 },
              { id: "anthropic/claude-sonnet-5" },
              { id: "openai/gpt-4o" },
              { id: "qwen/qwen3.8-27b:batch", endpoints: ["/api/v1/batches"] },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
      upstreamCalls.push({ url, model: parsedBody.model });
      return new Response(
        JSON.stringify({
          id: "cmpl-prefixed",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: `from ${parsedBody.model}`,
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const h = createHarness(fetchMock);
    await h.call("/api/admin/import-json", {
      method: "POST",
      body: JSON.stringify({
        discover: false,
        keys: [
          {
            platform: "groq",
            key: "gsk-live-prefix-1",
            label: "g1",
            models: ["llama-3.1-8b-instant", "openai/gpt-oss-20b"],
          },
          {
            platform: "openrouter",
            key: "sk-or-live-prefix-1",
            label: "or1",
            models: ["openrouter/free"],
          },
        ],
      }),
    });

    // Live sync fetches from each provider, removes blocked/non-chat/outdated/custom-matched models
    const syncRes = await h.call("/api/admin/sync-models", {
      method: "POST",
      body: JSON.stringify({ blockPatterns: ["custom-blocked"] }),
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      ok: boolean;
      mapped: number;
      pruned: number;
      filtered: number;
    };
    expect(syncJson.ok).toBe(true);
    expect(syncJson.mapped).toBe(4); // groq: 2, openrouter: 2 free
    expect(syncJson.pruned).toBe(1); // groq: retired llama-3.1-8b-instant pruned
    expect(syncJson.filtered).toBe(6); // groq: 3 blocked + openrouter: 3 blocked/paid

    // GET /v1/models returns provider/<model-id> entries (+ auto:free)
    const modelsRes = await h.call("/v1/models");
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string; owned_by: string }>;
    };
    expect(modelsJson.data.map((m) => [m.id, m.owned_by])).toEqual([
      ["auto:free", "router"],
      ["groq/allam-2-7b", "groq"],
      ["groq/openai/gpt-oss-20b", "groq"],
      ["openrouter/google/gemma-4-26b-a4b-it:free", "openrouter"],
      ["openrouter/free", "openrouter"],
    ]);

    // GET /v1/models/:id works with provider/<model-id>
    const lookupGroq = await h.call("/v1/models/groq/openai/gpt-oss-20b");
    expect(lookupGroq.status).toBe(200);
    expect((await lookupGroq.json()) as { owned_by: string }).toMatchObject({
      id: "groq/openai/gpt-oss-20b",
      owned_by: "groq",
    });

    // POST /v1/chat/completions routes `groq/openai/gpt-oss-20b` directly to Groq
    const chatRes = await h.call("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "groq/openai/gpt-oss-20b",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get("x-router-via")).toBe("groq/openai/gpt-oss-20b");
    expect(upstreamCalls[0]).toEqual({
      url: "https://api.groq.com/openai/v1/chat/completions",
      model: "openai/gpt-oss-20b",
    });

    // POST /v1/responses routes `openrouter/free` directly to OpenRouter without doubling prefix
    const respRes = await h.call("/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "openrouter/free",
        input: "hello",
      }),
    });
    expect(respRes.status).toBe(200);
    expect(respRes.headers.get("x-router-via")).toBe("openrouter/free");
    expect(upstreamCalls[1]).toEqual({
      url: "https://openrouter.ai/api/v1/chat/completions",
      model: "openrouter/free",
    });

    // POST /api/admin/simulate resolves `groq/allam-2-7b` and pins Groq
    const simRes = await h.call("/api/admin/simulate", {
      method: "POST",
      body: JSON.stringify({ model: "groq/allam-2-7b" }),
    });
    expect(simRes.status).toBe(200);
    const simJson = (await simRes.json()) as {
      eligible: Array<{ provider: string; upstreamId: string }>;
    };
    expect(simJson.eligible[0]).toMatchObject({
      provider: "groq",
      upstreamId: "allam-2-7b",
    });
  });
});
