import { describe, expect, it } from "vitest";
import {
  parseRateLimitHeaders,
  parseResetDelayMs,
} from "../src/provider-sdk/rate-headers.js";
import { validateWorkerBaseUrl } from "../worker/src/catalog.js";
import { D1SnapshotStore } from "../worker/src/d1-store.js";
import {
  CANONICAL,
  TEST_API_KEY,
  TEST_MASTER_KEY,
  chatJson,
  createMockD1,
  createTestSetup,
  createWorkerApp,
  testEncrypt,
} from "./helpers.js";

describe("rate-limit header parsing & adaptive cooldowns", () => {
  it("parses Go durations, numeric seconds, HTTP dates, and x-ratelimit-* snapshots", () => {
    const now = Date.parse("2026-12-02T12:00:00.000Z");
    expect(parseResetDelayMs("2m59.56s", now)).toBe(179_560);
    expect(parseResetDelayMs("500ms", now)).toBe(500);
    expect(parseResetDelayMs("1h2m3s", now)).toBe(3_723_000);
    expect(parseResetDelayMs("45", now)).toBe(45_000);
    expect(parseResetDelayMs("Wed, 02 Dec 2026 12:02:00 GMT", now)).toBe(
      120_000,
    );

    const headers = new Headers({
      "retry-after": "15",
      "x-ratelimit-limit-requests": "30",
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "1m30s",
      "x-ratelimit-limit-tokens": "6000",
      "x-ratelimit-remaining-tokens": "2400",
      "x-ratelimit-reset-tokens": "20s",
    });
    const parsed = parseRateLimitHeaders(headers, now);
    expect(parsed.retryAfterMs).toBe(90_000);
    expect(parsed.quotaSnapshots).toHaveLength(2);
    expect(parsed.quotaSnapshots[0]).toMatchObject({
      metric: "requests",
      limitValue: 30,
      usedValue: 30,
      remainingValue: 0,
      source: "response_headers",
    });
    expect(parsed.quotaSnapshots[1]).toMatchObject({
      metric: "total_tokens",
      limitValue: 6000,
      remainingValue: 2400,
      source: "response_headers",
    });
  });

  it("learns response-header rate limits on 200 and proactively skips exhausted keys until resetAt", async () => {
    const seen: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      seen.push(String(url));
      if (String(url).includes("groq")) {
        return new Response(JSON.stringify(chatJson("from-groq")), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit-requests": "10",
            "x-ratelimit-remaining-requests": "0",
            "x-ratelimit-reset-requests": "60s",
          },
        });
      }
      return new Response(JSON.stringify(chatJson("from-openrouter")), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { app, store } = await createTestSetup({ fetchImpl: mockFetch });

    // Request 1 hits groq (priority 10) and learns remaining=0 for 60s.
    const r1 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "first" }],
      },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers["x-router-via"]).toMatch(/^groq\//);

    // Request 2 proactively routes to openrouter without hitting groq again.
    const r2 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "second" }],
      },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.headers["x-router-via"]).toMatch(/^openrouter\//);
    expect(seen).toHaveLength(2);

    // Once the response_headers resetAt passes, groq becomes eligible again.
    const hdrWin = store
      .listQuotaWindows("cred-groq-1")
      .find((w) => w.source === "response_headers")!;
    expect(hdrWin).toBeDefined();
    store.upsertQuotaWindow({
      ...hdrWin,
      resetAt: new Date(Date.now() - 5_000).toISOString(),
    });
    const r3 = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "third" }],
      },
    });
    expect(r3.statusCode).toBe(200);
    expect(r3.headers["x-router-via"]).toMatch(/^groq\//);
  });

  it("honors Retry-After cooldown duration on HTTP 429", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "slow down" } }), {
        status: 429,
        headers: { "retry-after": "180" },
      });

    const { app, store } = await createTestSetup({ fetchImpl: mockFetch });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "groq::nemotron-3-super-120b",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(429);
    const cd = store.keyCooldownUntil("cred-groq-1");
    expect(cd).toBeDefined();
    const deltaMs = Date.parse(cd!.until) - Date.now();
    expect(deltaMs).toBeGreaterThan(150_000);
    expect(deltaMs).toBeLessThan(200_000);
  });
});

describe("smarter failover, provider diversity & policies", () => {
  it("fails over across providers on 404 (unsupported) and skips duplicate keys of the missing upstream", async () => {
    const seen: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seen.push(`${String(url)}|${auth}`);
      if (String(url).includes("groq")) {
        return new Response(
          JSON.stringify({ error: { message: "model removed" } }),
          {
            status: 404,
          },
        );
      }
      return new Response(JSON.stringify(chatJson("served-by-openrouter")), {
        status: 200,
      });
    };
    const { app, store } = await createTestSetup({ fetchImpl: mockFetch });
    store.createCredential({
      id: "cred-groq-2",
      accountId: "groq-main",
      secretEncrypted: await testEncrypt("groq-secret-2"),
      status: "active",
    });

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-router-via"]).toMatch(/^openrouter\//);
    // Must NOT try cred-groq-2 after cred-groq-1 returned 404 for the same upstream model.
    expect(seen.filter((s) => s.includes("groq"))).toHaveLength(1);
    expect(seen.filter((s) => s.includes("openrouter"))).toHaveLength(1);
  });

  it("jumps immediately to an alternate provider on 503 outage instead of walking all keys of the dead provider", async () => {
    const seen: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      seen.push(String(url));
      if (String(url).includes("groq")) {
        return new Response("upstream down", { status: 503 });
      }
      return new Response(JSON.stringify(chatJson("healthy-fallback")), {
        status: 200,
      });
    };
    const { app, store } = await createTestSetup({ fetchImpl: mockFetch });
    for (const id of [
      "cred-groq-2",
      "cred-groq-3",
      "cred-groq-4",
      "cred-groq-5",
    ]) {
      store.createCredential({
        id,
        accountId: "groq-main",
        secretEncrypted: await testEncrypt(id),
        status: "active",
      });
    }

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        routing: { policy: "priority" },
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-router-via"]).toMatch(/^openrouter\//);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("groq");
    expect(seen[1]).toContain("openrouter");
  });

  it("cheap policy prefers free-tier routes and lower costPer1M", async () => {
    const { app, store } = await createTestSetup();
    const prs = store.listProviderResources(CANONICAL);
    const groqPr = prs.find((p) => p.providerId === "groq")!;
    const orPr = prs.find((p) => p.providerId === "openrouter")!;
    store.upsertProviderResource({
      ...groqPr,
      metadata: { free: false, costPer1M: 5.0 },
    });
    store.upsertProviderResource({
      ...orPr,
      metadata: { free: true },
    });

    const sim = await app.inject({
      method: "POST",
      url: "/api/admin/simulate",
      payload: { model: "nemotron-3-super-120b", policy: "cheap" },
    });
    expect(sim.statusCode).toBe(200);
    expect(sim.json().eligible[0].provider).toBe("openrouter");
    expect(sim.json().eligible[0].reason).toContain("free-tier");
  });

  it("applies exponential backoff on consecutive outage failures", async () => {
    const { store } = await createTestSetup();
    const pr = store.listProviderResources(CANONICAL)[0]!;
    store.recordFailure("cred-groq-1", pr.id, "provider_unavailable");
    const firstMs =
      Date.parse(store.getHealth("cred-groq-1", pr.id)!.cooldownUntil!) -
      Date.now();
    expect(firstMs).toBeGreaterThan(20_000);
    expect(firstMs).toBeLessThanOrEqual(35_000);

    store.recordFailure("cred-groq-1", pr.id, "provider_unavailable");
    const secondMs =
      Date.parse(store.getHealth("cred-groq-1", pr.id)!.cooldownUntil!) -
      Date.now();
    expect(secondMs).toBeGreaterThan(50_000);
    expect(secondMs).toBeLessThanOrEqual(65_000);
  });
});

describe("protocol upgrades & adapter fixes", () => {
  it("streams tool calls over POST /v1/responses", async () => {
    const sse = [
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_42","type":"function","function":{"name":"lookup","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":\\"cf\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const { app } = await createTestSetup({
      fetchImpl: async () =>
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });

    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: {
        model: "nemotron-3-super-120b",
        input: "look up cf",
        stream: true,
        tools: [{ type: "function", name: "lookup", parameters: {} }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("event: response.output_item.added");
    expect(res.body).toContain('"type":"function_call"');
    expect(res.body).toContain("event: response.function_call_arguments.delta");
    expect(res.body).toContain("event: response.function_call_arguments.done");
    expect(res.body).toContain('"name":"lookup"');
    expect(res.body).toContain("event: response.completed");
  });

  it("preserves reasoning_content in sync and streaming chat completions", async () => {
    const syncMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "cmpl-r1",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning_content: "step 1 -> 2",
                content: "42",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const s1 = await createTestSetup({ fetchImpl: syncMock });
    const syncRes = await s1.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        messages: [{ role: "user", content: "think" }],
      },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().choices[0].message.reasoning_content).toBe(
      "step 1 -> 2",
    );

    const streamMock: typeof fetch = async () =>
      new Response(
        [
          'data: {"choices":[{"index":0,"delta":{"reasoning_content":"hmm"}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const s2 = await createTestSetup({ fetchImpl: streamMock });
    const streamRes = await s2.app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        stream: true,
        messages: [{ role: "user", content: "think" }],
      },
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.body).toContain('"reasoning_content":"hmm"');
    expect(streamRes.body).toContain('"content":"done"');
  });

  it("retries streaming once without stream_options if upstream rejects stream_options with 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(b);
      if (b.stream_options) {
        return new Response(
          JSON.stringify({
            error: { message: "Unknown field: stream_options" },
          }),
          { status: 400 },
        );
      }
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const { app } = await createTestSetup({ fetchImpl: mockFetch });
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "groq::nemotron-3-super-120b",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"content":"ok"');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].stream_options).toBeDefined();
    expect(bodies[1].stream_options).toBeUndefined();
  });

  it("translates Anthropic /v1/messages tools and tool_use responses", async () => {
    let seenBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "cmpl-tool",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_w1",
                    type: "function",
                    function: {
                      name: "get_weather",
                      arguments: '{"city":"Dhaka"}',
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const { app } = await createTestSetup({ fetchImpl: mockFetch });
    const res = await app.inject({
      method: "POST",
      url: "/v1/messages",
      payload: {
        model: "nemotron-3-super-120b",
        max_tokens: 128,
        tools: [
          {
            name: "get_weather",
            description: "Weather lookup",
            input_schema: {
              type: "object",
              properties: { city: { type: "string" } },
            },
          },
        ],
        tool_choice: { type: "auto" },
        messages: [{ role: "user", content: "weather in Dhaka?" }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(seenBody.tools)).toBe(true);
    const j = res.json();
    expect(j.stop_reason).toBe("tool_use");
    expect(j.content[0]).toEqual({
      type: "tool_use",
      id: "call_w1",
      name: "get_weather",
      input: { city: "Dhaka" },
    });
  });

  it("passes recencyDays to Exa/Tavily/Firecrawl and fails over when Firecrawl extract hits 429", async () => {
    const seenPayloads: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      seenPayloads.push({ url: u, body });
      if (u.includes("firecrawl") && u.endsWith("/v2/scrape")) {
        return new Response("rate limit", { status: 429 });
      }
      if (u.includes("tavily") && u.endsWith("/extract")) {
        return new Response(
          JSON.stringify({
            results: [{ url: "https://a.test", raw_content: "from-tavily" }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [], data: [] }), {
        status: 200,
      });
    };

    const { db, sqlite } = createMockD1();
    const store = new D1SnapshotStore({ masterKey: TEST_MASTER_KEY });
    for (const [id, base, priority] of [
      ["firecrawl", "https://api.firecrawl.dev", 10],
      ["tavily", "https://api.tavily.com", 20],
      ["exa", "https://api.exa.ai", 30],
    ] as const) {
      store.upsertProvider({
        id,
        displayName: id,
        baseUrl: base,
        enabled: true,
        priority,
      });
      store.upsertAccount({ id: `${id}-main`, providerId: id, enabled: true });
      store.createCredential({
        id: `cred-${id}`,
        accountId: `${id}-main`,
        secretEncrypted: await testEncrypt(`${id}-secret`),
        status: "active",
      });
    }
    for (const cap of ["web.search", "web.extract"] as const) {
      store.upsertResource({
        id: cap,
        kind: "capability",
        displayName: cap,
        capabilities: [cap],
      });
    }
    store.upsertProviderResource({
      resourceId: "web.search",
      providerId: "exa",
      upstreamId: "search",
      capabilities: ["web.search"],
      enabled: true,
    });
    store.upsertProviderResource({
      resourceId: "web.search",
      providerId: "tavily",
      upstreamId: "search",
      capabilities: ["web.search"],
      enabled: true,
    });
    store.upsertProviderResource({
      resourceId: "web.extract",
      providerId: "firecrawl",
      upstreamId: "scrape",
      capabilities: ["web.extract"],
      enabled: true,
    });
    store.upsertProviderResource({
      resourceId: "web.extract",
      providerId: "tavily",
      upstreamId: "extract",
      capabilities: ["web.extract"],
      enabled: true,
    });
    await store.flush(db);

    const { app } = createWorkerApp({
      db,
      sqlite,
      store,
      fetchImpl: mockFetch,
    });

    await app.inject({
      method: "POST",
      url: "/v1/tools/search",
      payload: {
        query: "cf",
        recencyDays: 7,
        routing: { provider: "exa" },
      },
    });
    expect(seenPayloads[0].body.startPublishedDate).toBeDefined();

    await app.inject({
      method: "POST",
      url: "/v1/tools/search",
      payload: {
        query: "cf",
        recencyDays: 7,
        routing: { provider: "tavily" },
      },
    });
    expect(seenPayloads[1].body.days).toBe(7);

    // Firecrawl 429 during extract fan-out must throw and fail over to Tavily!
    const ext = await app.inject({
      method: "POST",
      url: "/v1/tools/extract",
      payload: {
        urls: ["https://a.test"],
        routing: { policy: "priority" },
      },
    });
    expect(ext.statusCode).toBe(200);
    expect(ext.headers["x-router-via"]).toBe("tavily/extract");
    expect(ext.json().results[0].content).toBe("from-tavily");
  });
});

describe("SSRF guard, Worker security & admin endpoints", () => {
  it("blocks IPv4-mapped IPv6 and trailing-dot localhost while allowing fc*/fd* public domains", () => {
    expect(() =>
      validateWorkerBaseUrl("https://[::ffff:127.0.0.1]/v1"),
    ).toThrow(/not allowed/);
    expect(() =>
      validateWorkerBaseUrl("https://[::ffff:169.254.169.254]/v1"),
    ).toThrow(/not allowed/);
    expect(() => validateWorkerBaseUrl("https://localhost./v1")).toThrow(
      /not allowed/,
    );
    expect(() => validateWorkerBaseUrl("https://api.localhost/v1")).toThrow(
      /not allowed/,
    );
    expect(() => validateWorkerBaseUrl("https://[fe80::1]/v1")).toThrow(
      /not allowed/,
    );
    // Legitimate public domains starting with fc/fd/fe80 must NOT be blocked!
    expect(validateWorkerBaseUrl("https://fdn.example.com/v1").hostname).toBe(
      "fdn.example.com",
    );
    expect(validateWorkerBaseUrl("https://fc.example.org/v1").hostname).toBe(
      "fc.example.org",
    );
  });

  it("accepts case-insensitive bearer auth, filters unroutable /v1/models, and supports provider/cooldown admin APIs", async () => {
    const { app, store } = await createTestSetup();

    // Lowercase `bearer` scheme works per RFC 9110 and returns provider-prefixed model IDs.
    const models = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `bearer ${TEST_API_KEY}` },
    });
    expect(models.statusCode).toBe(200);
    expect(models.json().data.map((m: { id: string }) => m.id)).toEqual([
      "groq/nvidia/nemotron-3-super-120b",
      "openrouter/nvidia/nemotron-3-super-120b",
    ]);

    // Malformed URI encoding on /v1/models/:id returns 400 (not 500).
    const badUri = await app.inject({
      method: "GET",
      url: "/v1/models/%E0%A4%A",
    });
    expect(badUri.statusCode).toBe(400);

    // Provider PATCH disables groq; if openrouter is also disabled, /v1/models omits the model.
    const patch1 = await app.inject({
      method: "PATCH",
      url: "/api/admin/providers/groq",
      payload: { enabled: false, priority: 50 },
    });
    expect(patch1.statusCode).toBe(200);
    expect(patch1.json().provider.enabled).toBe(false);
    expect(patch1.json().provider.priority).toBe(50);

    await app.inject({
      method: "PATCH",
      url: "/api/admin/providers/openrouter",
      payload: { enabled: false },
    });
    const emptyModels = await app.inject({ method: "GET", url: "/v1/models" });
    expect(emptyModels.json().data).toEqual([]);

    // Re-enable groq and verify clear-cooldown + reactivate on an invalid key.
    await app.inject({
      method: "PATCH",
      url: "/api/admin/providers/groq",
      payload: { enabled: true },
    });
    const pr = store.listProviderResources(CANONICAL)[0]!;
    store.recordFailure("cred-groq-1", pr.id, "auth");
    store.updateCredentialStatus("cred-groq-1", "invalid");

    const cleared = await app.inject({
      method: "POST",
      url: "/api/admin/keys/cred-groq-1/clear-cooldown",
      payload: { reactivate: true },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().status).toBe("active");
    expect(store.keyCooldownUntil("cred-groq-1")).toBeUndefined();
  });

  it("enforces streaming body size limit even when Content-Length is omitted", async () => {
    const { handler, env, ctx } = await createTestSetup();
    const bigChunk = new Uint8Array(64 * 1024).fill(97); // 64KB 'a'
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // 40 * 64KB = 2.5MB > 2MB MAX_BODY_BYTES, no Content-Length header.
        for (let i = 0; i < 40; i++) c.enqueue(bigChunk);
        c.close();
      },
    });
    const req = new Request("https://worker.test/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_API_KEY}`,
        "content-type": "application/json",
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await handler.fetch(req, env, ctx);
    expect(res.status).toBe(413);
  });
});
