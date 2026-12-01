import { describe, expect, it } from "vitest";
import { openTestDb } from "./helpers.js";
import { SqliteStore } from "../src/db/sqlite-store.js";
import { ProviderRegistry } from "../src/provider-sdk/registry.js";
import { ExaAdapter } from "../src/adapters/exa.js";
import { TavilyAdapter } from "../src/adapters/tavily.js";
import { FirecrawlAdapter } from "../src/adapters/firecrawl.js";
import { ZenRowsAdapter } from "../src/adapters/zenrows.js";
import { defineToolAdapter } from "../src/adapters/tool-base.js";
import { Router } from "../src/core/router.js";
import { buildApp } from "../src/server/app.js";
import { encryptSecret } from "../src/shared/crypto.js";

process.env.MASTER_KEY ??= "test-master-key-0123456789abcdef0123456789";

const CAPS = [
  "web.search",
  "web.scrape",
  "web.extract",
  "web.crawl",
  "web.map",
] as const;

function toolFetch(): typeof fetch {
  return (async (url, init) => {
    const u = String(url);
    const method = (init as RequestInit)?.method ?? "GET";
    const hit = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status });

    // ---- exa ----
    if (u.includes("exa")) {
      if (u.endsWith("/search")) {
        return hit({
          results: [
            {
              title: "Exa hit",
              url: "https://exa.example/a",
              text: "exa snippet",
              score: 0.9,
            },
          ],
        });
      }
      if (u.endsWith("/contents")) {
        return hit({
          results: [
            {
              url: "https://exa.example/a",
              title: "Exa page",
              text: "# hello exa",
            },
          ],
        });
      }
    }
    // ---- tavily ----
    if (u.includes("tavily")) {
      if (u.endsWith("/search")) {
        return hit({
          results: [
            {
              title: "Tavily hit",
              url: "https://tavily.example/b",
              content: "tavily snippet",
              score: 0.8,
            },
          ],
        });
      }
      if (u.endsWith("/extract")) {
        return hit({
          results: [
            {
              url: "https://tavily.example/b",
              title: "T page",
              raw_content: "# tavily content",
            },
          ],
          failed_results: [],
        });
      }
      if (u.endsWith("/crawl")) {
        return hit({
          base_url: "tavily.example",
          results: [
            { url: "https://tavily.example/b", raw_content: "crawled" },
          ],
        });
      }
      if (u.endsWith("/map")) {
        return hit({
          base_url: "tavily.example",
          results: ["https://tavily.example/b", "https://tavily.example/c"],
        });
      }
    }
    // ---- firecrawl ----
    if (u.includes("firecrawl")) {
      if (u.endsWith("/v2/search")) {
        return hit({
          success: true,
          data: [
            {
              url: "https://fc.example/a",
              title: "FC hit",
              description: "fc desc",
            },
          ],
        });
      }
      if (u.endsWith("/v2/scrape")) {
        return hit({
          success: true,
          data: {
            markdown: "# fc markdown",
            metadata: { title: "FC page", sourceURL: "https://fc.example/a" },
          },
        });
      }
      if (u.endsWith("/v2/crawl") && method === "POST") {
        return hit({ success: true, id: "crawl-1", url: "https://fc.example" });
      }
      if (u.includes("/v2/crawl/crawl-1")) {
        return hit({
          status: "completed",
          data: [
            {
              url: "https://fc.example/a",
              markdown: "# crawled",
              metadata: { title: "C" },
            },
          ],
        });
      }
      if (u.endsWith("/v2/map")) {
        return hit({
          success: true,
          links: [
            { url: "https://fc.example/a" },
            { url: "https://fc.example/b" },
          ],
        });
      }
    }
    return hit({ error: "not found" }, 404);
  }) as typeof fetch;
}

async function setupTools() {
  const db = openTestDb();
  const store = new SqliteStore(db);
  const registry = new ProviderRegistry();
  registry.register(new ExaAdapter());
  registry.register(new TavilyAdapter());
  registry.register(new FirecrawlAdapter());
  const fetchImpl = toolFetch();
  const router = new Router({
    store,
    registry,
    defaultPolicy: "auto",
    maxAttempts: 8,
    timeoutMs: 5000,
    fetchImpl,
    defaultBaseUrls: {
      exa: "https://api.exa.ai",
      tavily: "https://api.tavily.com",
      firecrawl: "https://api.firecrawl.dev",
    },
  });
  for (const p of [
    { id: "exa", name: "Exa", base: "https://api.exa.ai" },
    { id: "tavily", name: "Tavily", base: "https://api.tavily.com" },
    { id: "firecrawl", name: "Firecrawl", base: "https://api.firecrawl.dev" },
  ]) {
    store.upsertProvider({
      id: p.id,
      displayName: p.name,
      baseUrl: p.base,
      enabled: true,
      priority: 10,
    });
    store.upsertAccount({
      id: `${p.id}-main`,
      providerId: p.id,
      enabled: true,
    });
    store.createCredential({
      id: `cred-${p.id}-1`,
      accountId: `${p.id}-main`,
      secretEncrypted: encryptSecret(`${p.id}-k`),
      status: "active",
    });
  }
  for (const cap of CAPS) {
    store.upsertResource({
      id: cap,
      kind: "capability",
      displayName: cap,
      capabilities: [cap],
    });
  }
  // Overlapping but NOT identical capabilities — the point of the model.
  const mappings: Array<[string, string, string[]]> = [
    ["exa", "search", ["web.search"]],
    ["exa", "contents", ["web.scrape", "web.extract"]],
    ["tavily", "search", ["web.search"]],
    ["tavily", "extract", ["web.scrape", "web.extract"]],
    ["tavily", "crawl", ["web.crawl"]],
    ["tavily", "map", ["web.map"]],
    ["firecrawl", "search", ["web.search"]],
    ["firecrawl", "scrape", ["web.scrape", "web.extract"]],
    ["firecrawl", "crawl", ["web.crawl"]],
    ["firecrawl", "map", ["web.map"]],
  ];
  for (const [provider, upstream, caps] of mappings) {
    for (const cap of caps) {
      store.upsertProviderResource({
        resourceId: cap,
        providerId: provider,
        upstreamId: upstream,
        capabilities: [cap as (typeof CAPS)[number]],
        enabled: true,
      });
    }
  }
  const app = await buildApp({
    store,
    registry,
    router,
    settings: { defaultPolicy: "auto" },
    fetchImpl: undefined,
  });
  return { app, store };
}

describe("generic tool capabilities", () => {
  it("scrapes via firecrawl when pinned", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: {
        url: "https://fc.example/a",
        routing: { provider: "firecrawl" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().object).toBe("scrape.result");
    expect(res.json().markdown).toContain("fc markdown");
    expect(res.headers["x-router-via"]).toBe("firecrawl/web.scrape");
  });

  it("scrapes via exa contents endpoint", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: { url: "https://exa.example/a", routing: { provider: "exa" } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().markdown).toContain("hello exa");
  });

  it("extracts multiple URLs via tavily", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/extract",
      payload: {
        urls: ["https://tavily.example/b"],
        routing: { provider: "tavily" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().object).toBe("extract.results");
    expect(res.json().results[0].content).toContain("tavily content");
  });

  it("crawls via firecrawl (async job + poll)", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/crawl",
      payload: {
        url: "https://fc.example",
        limit: 5,
        routing: { provider: "firecrawl" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().object).toBe("crawl.results");
    expect(res.json().pages.length).toBe(1);
  });

  it("maps via tavily", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/map",
      payload: {
        url: "https://tavily.example",
        routing: { provider: "tavily" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().object).toBe("map.results");
    expect(res.json().links.length).toBe(2);
  });

  it("falls back across providers for the same capability", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: { url: "https://fc.example/a", routing: { policy: "priority" } },
    });
    expect(res.statusCode).toBe(200);
    expect(Number(res.headers["x-router-attempts"])).toBeGreaterThanOrEqual(1);
  });

  it("rejects invalid tool input with 400", async () => {
    const { app } = await setupTools();
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: { url: "not-a-url" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404/503 when no provider supports the capability", async () => {
    const { app, store } = await setupTools();
    // Remove every web.map mapping → no routes at all.
    for (const pr of store.listProviderResources("web.map"))
      store.deleteProviderResource(pr.id);
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/map",
      payload: { url: "https://example.com" },
    });
    expect([404, 503]).toContain(res.statusCode);
  });

  it("records pages/crawl_units usage per capability", async () => {
    const { app, store } = await setupTools();
    await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: {
        url: "https://fc.example/a",
        routing: { provider: "firecrawl" },
      },
    });
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(store.sumUsage("cred-firecrawl-1", "pages", since)).toBe(1);
    expect(store.sumUsage("cred-firecrawl-1", "requests", since)).toBe(1);
  });
});

describe("plug-and-play provider contract", () => {
  it("a new tool provider needs only defineToolAdapter + registration", async () => {
    const db = openTestDb();
    const store = new SqliteStore(db);
    const registry = new ProviderRegistry();
    // A brand-new provider in ~20 lines, no core/route/quota edits.
    registry.register(
      defineToolAdapter({
        providerId: "acme",
        displayName: "Acme Search",
        defaultBaseUrl: "https://api.acme.test",
        auth: { kind: "bearer" },
        handlers: [
          {
            capability: "web.search",
            description: "Acme search",
            probe: { path: "/search", body: () => ({ q: "x" }) },
            quotaMetric: "searches",
            run: async (call) => {
              if (call.normalized.kind !== "web.search")
                throw new Error("wrong kind");
              await call.post("/search", { q: call.normalized.body.query });
              return {
                kind: "web.search",
                body: {
                  results: [
                    { title: "acme", url: "https://acme.test", snippet: "s" },
                  ],
                },
              };
            },
          },
        ],
      }),
    );
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
      })) as typeof fetch;
    const router = new Router({
      store,
      registry,
      fetchImpl,
      defaultBaseUrls: { acme: "https://api.acme.test" },
    });
    store.upsertProvider({
      id: "acme",
      displayName: "Acme",
      baseUrl: "https://api.acme.test",
      enabled: true,
      priority: 10,
    });
    store.upsertAccount({ id: "acme-main", providerId: "acme", enabled: true });
    store.createCredential({
      id: "cred-acme-1",
      accountId: "acme-main",
      secretEncrypted: encryptSecret("k"),
      status: "active",
    });
    store.upsertResource({
      id: "web.search",
      kind: "capability",
      displayName: "Web search",
      capabilities: ["web.search"],
    });
    store.upsertProviderResource({
      resourceId: "web.search",
      providerId: "acme",
      upstreamId: "search",
      capabilities: ["web.search"],
      enabled: true,
    });
    const app = await buildApp({
      store,
      registry,
      router,
      settings: { defaultPolicy: "auto" },
      fetchImpl: undefined,
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/search",
      payload: { query: "hi" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0].title).toBe("acme");
  });
});

describe("zenrows adapter", () => {
  function setupZenRows(fetchImpl: typeof fetch) {
    const db = openTestDb();
    const store = new SqliteStore(db);
    const registry = new ProviderRegistry();
    const adapter = new ZenRowsAdapter({ pollMs: 5 });
    registry.register(adapter);
    const router = new Router({
      store,
      registry,
      defaultPolicy: "auto",
      maxAttempts: 4,
      timeoutMs: 5000,
      fetchImpl,
      defaultBaseUrls: { zenrows: "https://api.zenrows.com" },
    });
    store.upsertProvider({
      id: "zenrows",
      displayName: "ZenRows",
      baseUrl: "https://api.zenrows.com",
      enabled: true,
      priority: 10,
    });
    store.upsertAccount({
      id: "zenrows-main",
      providerId: "zenrows",
      enabled: true,
    });
    store.createCredential({
      id: "cred-zenrows-1",
      accountId: "zenrows-main",
      secretEncrypted: encryptSecret("zr-secret-token-xyz"),
      status: "active",
    });
    for (const cap of [
      "web.scrape",
      "web.extract",
      "web.crawl",
      "web.map",
    ] as const) {
      store.upsertResource({
        id: cap,
        kind: "capability",
        displayName: cap,
        capabilities: [cap],
      });
      store.upsertProviderResource({
        resourceId: cap,
        providerId: "zenrows",
        upstreamId:
          cap === "web.scrape" || cap === "web.extract" ? "fetch" : "crawls",
        capabilities: [cap],
        enabled: true,
      });
    }
    return { db, store, registry, router, adapter };
  }

  it("scrapes and extracts markdown via /v1/ with mode=auto and response_type=markdown", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = (async (url) => {
      const u = String(url);
      seenUrls.push(u);
      const parsed = new URL(u);
      const target = parsed.searchParams.get("url");
      expect(parsed.pathname).toBe("/v1/");
      expect(parsed.searchParams.get("apikey")).toBe("zr-secret-token-xyz");
      expect(parsed.searchParams.get("mode")).toBe("auto");
      expect(parsed.searchParams.get("response_type")).toBe("markdown");
      if (target?.includes("fail")) {
        return new Response(
          JSON.stringify({
            code: "REQS001",
            status: 400,
            title: "Requests To This Domain Are Forbidden",
            detail: "Domain forbidden",
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/problem+json" },
          },
        );
      }
      return new Response(
        `# ZenRows Page\n\nBody text here ${"x".repeat(120)}`,
        {
          status: 200,
          headers: { "Content-Type": "text/markdown" },
        },
      );
    }) as typeof fetch;

    const { store, registry, router } = setupZenRows(fetchImpl);
    const app = await buildApp({
      store,
      registry,
      router,
      settings: { defaultPolicy: "auto" },
    });

    const scrape = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: {
        url: "https://example.com/article",
        maxChars: 100,
        routing: { provider: "zenrows" },
      },
    });
    expect(scrape.statusCode).toBe(200);
    expect(scrape.headers["x-router-via"]).toBe("zenrows/web.scrape");
    expect(scrape.json()).toMatchObject({
      object: "scrape.result",
      url: "https://example.com/article",
      title: "ZenRows Page",
    });
    expect(scrape.json().markdown).toHaveLength(100);

    const extract = await app.inject({
      method: "POST",
      url: "/v1/tools/extract",
      payload: {
        urls: ["https://example.com/ok", "https://example.com/fail"],
        routing: { provider: "zenrows" },
      },
    });
    expect(extract.statusCode).toBe(200);
    const results = extract.json().results as Array<{
      url: string;
      content: string;
      error?: string;
    }>;
    expect(results[0].content).toContain("Body text here");
    expect(results[1].error).toContain("REQS001");
    expect(results[1].error).toContain("Domain forbidden");
    expect(seenUrls).toHaveLength(3);
  });

  it("maps and crawls via /v1/crawls with X-API-Key header and cursor pagination", async () => {
    let pollStep = 0;
    const fetchImpl = (async (url, init) => {
      const u = String(url);
      const method = (init as RequestInit)?.method ?? "GET";
      const headers = new Headers((init as RequestInit)?.headers);
      expect(headers.get("x-api-key")).toBe("zr-secret-token-xyz");
      expect(u).not.toContain("zr-secret-token-xyz");

      if (u.endsWith("/v1/crawls") && method === "POST") {
        const body = JSON.parse(String((init as RequestInit).body)) as {
          output_format?: string;
        };
        if (body.output_format === "html") {
          return new Response(
            JSON.stringify({
              crawl_id: "c_crawl_1",
              status: "running",
              results: [],
              next_cursor: "cur_1",
            }),
            { status: 202 },
          );
        }
        return new Response(
          JSON.stringify({
            crawl_id: "c_map_1",
            status: "completed",
            results: [{ url: "https://site.test/a" }],
            next_cursor: "cur_map_2",
          }),
          { status: 202 },
        );
      }

      if (u.includes("/v1/crawls/c_map_1")) {
        return new Response(
          JSON.stringify({
            crawl_id: "c_map_1",
            status: "completed",
            results: [{ url: "https://site.test/b" }],
            next_cursor: null,
          }),
          { status: 200 },
        );
      }

      if (u.endsWith("/v1/crawls/c_crawl_1?cursor=cur_1")) {
        pollStep += 1;
        return new Response(
          JSON.stringify({
            crawl_id: "c_crawl_1",
            status: pollStep >= 2 ? "completed" : "running",
            results:
              pollStep >= 2
                ? [
                    {
                      url: "https://site.test/p1",
                      content_status: "fetched",
                      content_url: "/v1/crawls/c_crawl_1/contents/cnt_1",
                    },
                  ]
                : [],
            next_cursor: pollStep >= 2 ? null : "cur_1",
          }),
          { status: 200 },
        );
      }

      if (u.endsWith("/v1/crawls/c_crawl_1/contents/cnt_1")) {
        return new Response(
          "<html><head><title>Page One</title><script>bad()</script></head><body><h1>Heading</h1><p>Hello world</p></body></html>",
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { store, registry, router } = setupZenRows(fetchImpl);
    const app = await buildApp({
      store,
      registry,
      router,
      settings: { defaultPolicy: "auto" },
    });

    const mapped = await app.inject({
      method: "POST",
      url: "/v1/tools/map",
      payload: { url: "https://site.test", limit: 10 },
    });
    expect(mapped.statusCode).toBe(200);
    expect(mapped.json().links).toEqual([
      { url: "https://site.test/a" },
      { url: "https://site.test/b" },
    ]);

    const crawled = await app.inject({
      method: "POST",
      url: "/v1/tools/crawl",
      payload: { url: "https://site.test", limit: 5 },
    });
    expect(crawled.statusCode).toBe(200);
    expect(crawled.json().pages).toEqual([
      {
        url: "https://site.test/p1",
        title: "Page One",
        markdown: "# Heading\nHello world",
      },
    ]);
  });

  it("validates keys and reads quota via /v1/subscriptions/self/details without leaking secrets", async () => {
    const fetchImpl = (async (url, init) => {
      const u = String(url);
      const headers = new Headers((init as RequestInit)?.headers);
      const key = headers.get("x-api-key");
      if (u.endsWith("/v1/subscriptions/self/details")) {
        if (key === "bad-key") {
          return new Response(
            JSON.stringify({
              code: "AUTH002",
              status: 401,
              title: "Invalid apikey provided (AUTH002)",
              detail: "Invalid API key.",
            }),
            { status: 401 },
          );
        }
        if (key === "rate-key") {
          return new Response(
            JSON.stringify({ code: "AUTH008", detail: "Busy" }),
            { status: 429 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "ACTIVE",
            period_ends_at: "2026-12-01T00:00:00Z",
            usage_credits: 1200,
            credit_limit: 5000,
            usage_percent: 24,
            plan: { name: "Free" },
          }),
          { status: 200 },
        );
      }
      // Simulate upstream echoing secret in a 402 error on /v1/
      return new Response(
        JSON.stringify({
          code: "AUTH004",
          status: 402,
          detail: "Usage exceeded for zr-secret-token-xyz",
        }),
        { status: 402 },
      );
    }) as typeof fetch;

    const { adapter, store, registry, router } = setupZenRows(fetchImpl);
    const ctx = { requestId: "req-1", timeoutMs: 2000, fetchImpl };

    const okRes = await adapter.validateCredential(
      { id: "c1", accountId: "a1", providerId: "zenrows", secret: "good-key" },
      ctx,
    );
    expect(okRes).toEqual({ ok: true, message: "plan: Free · 24% used" });

    const badRes = await adapter.validateCredential(
      { id: "c2", accountId: "a1", providerId: "zenrows", secret: "bad-key" },
      ctx,
    );
    expect(badRes).toEqual({ ok: false, message: "Invalid API key." });

    const incRes = await adapter.validateCredential(
      { id: "c3", accountId: "a1", providerId: "zenrows", secret: "rate-key" },
      ctx,
    );
    expect(incRes.ok).toBe(false);
    expect(incRes.definitive).toBe(false);

    const quotas = await adapter.getQuota(
      { id: "c1", accountId: "a1", providerId: "zenrows", secret: "good-key" },
      ctx,
    );
    expect(quotas).toEqual([
      {
        metric: "credits",
        limitValue: 5000,
        usedValue: 1200,
        remainingValue: 3800,
        windowKind: "calendar_month",
        resetAt: "2026-12-01T00:00:00Z",
        source: "provider_api",
      },
    ]);

    const app = await buildApp({
      store,
      registry,
      router,
      settings: { defaultPolicy: "auto" },
    });
    const failed = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: {
        url: "https://example.com",
        routing: { provider: "zenrows" },
      },
    });
    expect(failed.statusCode).toBe(429);
    expect(JSON.stringify(failed.json())).not.toContain("zr-secret-token-xyz");
    expect(JSON.stringify(store.listRequestLogs(10))).not.toContain(
      "zr-secret-token-xyz",
    );
  });

  it("treats RESP001 as retryable provider_unavailable so fallback works", async () => {
    const adapter = new ZenRowsAdapter();
    let calls = 0;
    const fetchImpl = (async (url) => {
      calls += 1;
      const u = String(url);
      if (u.includes("zenrows")) {
        return new Response(
          JSON.stringify({
            code: "RESP001",
            status: 422,
            detail: "Could not get content",
          }),
          { status: 422 },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# fallback ok",
            metadata: { sourceURL: "https://x.test" },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const db = openTestDb();
    const store = new SqliteStore(db);
    const registry = new ProviderRegistry();
    registry.register(adapter);
    registry.register(new FirecrawlAdapter());
    const router = new Router({
      store,
      registry,
      defaultPolicy: "priority",
      fetchImpl,
      defaultBaseUrls: {
        zenrows: "https://api.zenrows.com",
        firecrawl: "https://api.firecrawl.dev",
      },
    });
    store.upsertProvider({
      id: "zenrows",
      displayName: "ZenRows",
      baseUrl: "https://api.zenrows.com",
      enabled: true,
      priority: 10,
    });
    store.upsertProvider({
      id: "firecrawl",
      displayName: "Firecrawl",
      baseUrl: "https://api.firecrawl.dev",
      enabled: true,
      priority: 20,
    });
    store.upsertAccount({
      id: "zr-main",
      providerId: "zenrows",
      enabled: true,
    });
    store.upsertAccount({
      id: "fc-main",
      providerId: "firecrawl",
      enabled: true,
    });
    store.createCredential({
      id: "cred-zr",
      accountId: "zr-main",
      secretEncrypted: encryptSecret("zr-k"),
      status: "active",
    });
    store.createCredential({
      id: "cred-fc",
      accountId: "fc-main",
      secretEncrypted: encryptSecret("fc-k"),
      status: "active",
    });
    store.upsertResource({
      id: "web.scrape",
      kind: "capability",
      displayName: "Web scrape",
      capabilities: ["web.scrape"],
    });
    store.upsertProviderResource({
      resourceId: "web.scrape",
      providerId: "zenrows",
      upstreamId: "fetch",
      capabilities: ["web.scrape"],
      enabled: true,
    });
    store.upsertProviderResource({
      resourceId: "web.scrape",
      providerId: "firecrawl",
      upstreamId: "scrape",
      capabilities: ["web.scrape"],
      enabled: true,
    });

    const app = await buildApp({
      store,
      registry,
      router,
      settings: { defaultPolicy: "priority" },
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/tools/scrape",
      payload: { url: "https://x.test" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-router-via"]).toBe("firecrawl/web.scrape");
    expect(calls).toBe(2);
  });
});
