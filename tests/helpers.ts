import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OpenAICompatibleAdapter } from "../src/adapters/openai-compatible.js";
import { Router } from "../src/core/router.js";
import { ProviderRegistry } from "../src/provider-sdk/registry.js";
import { encryptSecretAsync } from "../src/shared/crypto.js";
import { D1SnapshotStore } from "../worker/src/d1-store.js";
import type { WorkerEnv } from "../worker/src/env.js";
import { createWorkerHandler } from "../worker/src/handlers.js";

export const TEST_MASTER_KEY = "test-master-key-0123456789abcdef0123456789";
export const TEST_API_KEY = "rk-test-worker-secret-token";
process.env.MASTER_KEY ??= TEST_MASTER_KEY;

export const CANONICAL = "llm:model:nemotron-3-super-120b";

const MIGRATION_SQL = readFileSync(
  resolve(process.cwd(), "worker/migrations/0001_init.sql"),
  "utf8",
);

export interface MockCall {
  url: string;
  init: RequestInit;
}

export async function testEncrypt(plaintext: string): Promise<string> {
  return encryptSecretAsync(plaintext, TEST_MASTER_KEY);
}

/** Minimal D1Database shim backed by in-memory better-sqlite3 for Worker tests. */
export function createMockD1() {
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

export function chatJson(content = "hello", model = "upstream-model") {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_700_000_000,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  };
}

export interface InjectResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
  json<T = any>(): T;
}

export interface TestApp {
  inject(opts: {
    method: string;
    url: string;
    payload?: unknown;
    headers?: Record<string, string>;
  }): Promise<InjectResponse>;
  close(): Promise<void>;
}

/** Create a lightweight inject() wrapper around the real Cloudflare Worker handler. */
export function createWorkerApp(opts: {
  db: D1Database;
  sqlite: Database.Database;
  store?: D1SnapshotStore;
  fetchImpl?: typeof fetch;
  defaultPolicy?: string;
  statelessRotation?: boolean;
  timeoutMs?: number;
  onAfterRequest?: () => Promise<void>;
}) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;

  const env: WorkerEnv = {
    DB: opts.db,
    MASTER_KEY: TEST_MASTER_KEY,
    ROUTER_API_KEY: TEST_API_KEY,
    ...(opts.defaultPolicy ? { DEFAULT_POLICY: opts.defaultPolicy } : {}),
  };

  const handler = createWorkerHandler({
    fetchImpl: opts.fetchImpl,
    statelessRotation: opts.statelessRotation ?? false,
    timeoutMs: opts.timeoutMs ?? 5_000,
  });

  const app: TestApp = {
    async inject(reqOpts) {
      if (opts.store) {
        await opts.store.flush(opts.db);
      }
      const headers = new Headers(reqOpts.headers);
      if (!headers.has("authorization") && !headers.has("x-api-key")) {
        headers.set("authorization", `Bearer ${TEST_API_KEY}`);
      }
      let body: string | undefined;
      if (reqOpts.payload !== undefined) {
        body =
          typeof reqOpts.payload === "string"
            ? reqOpts.payload
            : JSON.stringify(reqOpts.payload);
        if (!headers.has("content-type")) {
          headers.set("content-type", "application/json");
        }
      }
      const req = new Request(`https://worker.test${reqOpts.url}`, {
        method: reqOpts.method,
        headers,
        body,
      });
      const res = await handler.fetch(req, env, ctx);
      const text = await res.text();
      await Promise.all(pending.splice(0, pending.length));
      await opts.onAfterRequest?.();
      const outHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        outHeaders[k.toLowerCase()] = v;
      });
      return {
        statusCode: res.status,
        body: text,
        headers: outHeaders,
        json<T = any>(): T {
          return JSON.parse(text) as T;
        },
      };
    },
    async close() {
      /* no-op for Worker handler */
    },
  };

  return { app, env, ctx, handler };
}

/** Reload a fresh D1SnapshotStore including 32 days of usage_events and request_logs. */
export async function reloadTestStore(
  db: D1Database,
): Promise<D1SnapshotStore> {
  return D1SnapshotStore.loadAll(db, {
    masterKey: TEST_MASTER_KEY,
    includeUsageSinceIso: new Date(Date.now() - 32 * 86_400_000).toISOString(),
    requestLogLimit: 200,
  });
}

export async function createTestSetup(
  opts: {
    fetchImpl?: typeof fetch;
    statelessRotation?: boolean;
    timeoutMs?: number;
  } = {},
) {
  const { db, sqlite } = createMockD1();
  const store = new D1SnapshotStore({ masterKey: TEST_MASTER_KEY });

  const registry = new ProviderRegistry();
  registry.register(
    new OpenAICompatibleAdapter({
      providerId: "groq",
      displayName: "Groq",
      defaultBaseUrl: "https://api.groq.test/openai/v1",
    }),
  );
  registry.register(
    new OpenAICompatibleAdapter({
      providerId: "openrouter",
      displayName: "OpenRouter",
      defaultBaseUrl: "https://openrouter.test/api/v1",
    }),
  );

  const calls: MockCall[] = [];
  const defaultFetch: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    return new Response(JSON.stringify(chatJson()), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const fetchForApp = opts.fetchImpl ?? defaultFetch;
  const router = new Router({
    store,
    registry,
    defaultPolicy: "auto",
    maxAttempts: 64,
    timeoutMs: opts.timeoutMs ?? 5_000,
    statelessRotation: opts.statelessRotation ?? false,
    fetchImpl: fetchForApp,
    defaultBaseUrls: {
      groq: "https://api.groq.test/openai/v1",
      openrouter: "https://openrouter.test/api/v1",
    },
    decryptSecret: store.decryptSecret,
  });

  // Seed: two providers expose the same canonical model.
  store.upsertProvider({
    id: "groq",
    displayName: "Groq",
    baseUrl: "https://api.groq.test/openai/v1",
    enabled: true,
    priority: 10,
  });
  store.upsertProvider({
    id: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.test/api/v1",
    enabled: true,
    priority: 20,
  });
  store.upsertResource({
    id: CANONICAL,
    kind: "llm_model",
    displayName: "Nemotron 3 Super 120B",
    capabilities: ["llm.chat"],
  });
  store.upsertProviderResource({
    resourceId: CANONICAL,
    providerId: "groq",
    upstreamId: "nvidia/nemotron-3-super-120b",
    capabilities: ["llm.chat"],
    enabled: true,
  });
  store.upsertProviderResource({
    resourceId: CANONICAL,
    providerId: "openrouter",
    upstreamId: "nvidia/nemotron-3-super-120b",
    capabilities: ["llm.chat"],
    enabled: true,
  });
  store.upsertAccount({
    id: "groq-main",
    providerId: "groq",
    displayName: "groq main",
    enabled: true,
  });
  store.upsertAccount({
    id: "openrouter-main",
    providerId: "openrouter",
    displayName: "or main",
    enabled: true,
  });
  store.createCredential({
    id: "cred-groq-1",
    accountId: "groq-main",
    label: "g1",
    secretEncrypted: await testEncrypt("groq-secret-1"),
    status: "active",
  });
  store.createCredential({
    id: "cred-or-1",
    accountId: "openrouter-main",
    label: "o1",
    secretEncrypted: await testEncrypt("or-secret-1"),
    status: "active",
  });
  await store.flush(db);

  // Sync fresh D1 rows back into the test `store` instance after each Worker request.
  const syncStoreFromDb = async () => {
    const fresh = await reloadTestStore(db);
    (store as unknown as Record<string, unknown>).providers = (
      fresh as unknown as Record<string, unknown>
    ).providers;
    (store as unknown as Record<string, unknown>).accounts = (
      fresh as unknown as Record<string, unknown>
    ).accounts;
    (store as unknown as Record<string, unknown>).credentials = (
      fresh as unknown as Record<string, unknown>
    ).credentials;
    (store as unknown as Record<string, unknown>).resources = (
      fresh as unknown as Record<string, unknown>
    ).resources;
    (store as unknown as Record<string, unknown>).providerResources = (
      fresh as unknown as Record<string, unknown>
    ).providerResources;
    (store as unknown as Record<string, unknown>).quotaWindows = (
      fresh as unknown as Record<string, unknown>
    ).quotaWindows;
    (store as unknown as Record<string, unknown>).health = (
      fresh as unknown as Record<string, unknown>
    ).health;
    (store as unknown as Record<string, unknown>).usageEvents = (
      fresh as unknown as Record<string, unknown>
    ).usageEvents;
    (store as unknown as Record<string, unknown>).requestLogs = (
      fresh as unknown as Record<string, unknown>
    ).requestLogs;
  };

  const { app, env, ctx, handler } = createWorkerApp({
    db,
    sqlite,
    store,
    fetchImpl: fetchForApp,
    statelessRotation: opts.statelessRotation ?? false,
    timeoutMs: opts.timeoutMs ?? 5_000,
    onAfterRequest: syncStoreFromDb,
  });

  return {
    db: sqlite,
    d1: db,
    store,
    registry,
    router,
    app,
    env,
    ctx,
    handler,
    calls,
  };
}
