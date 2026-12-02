import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp.js";
import { D1SnapshotStore } from "../worker/src/d1-store.js";
import {
  TEST_API_KEY,
  TEST_MASTER_KEY,
  createMockD1,
  createWorkerApp,
  testEncrypt,
} from "./helpers.js";

async function setupMcp() {
  const { db, sqlite } = createMockD1();
  const store = new D1SnapshotStore({ masterKey: TEST_MASTER_KEY });
  store.upsertProvider({
    id: "tavily",
    displayName: "Tavily",
    baseUrl: "https://api.tavily.com",
    enabled: true,
    priority: 10,
  });
  store.upsertAccount({
    id: "tavily-main",
    providerId: "tavily",
    enabled: true,
  });
  store.createCredential({
    id: "cred-t-1",
    accountId: "tavily-main",
    secretEncrypted: await testEncrypt("k"),
    status: "active",
  });
  // Only web.search is mapped — scrape must report "not configured", proving
  // MCP calls flow through real router eligibility.
  store.upsertResource({
    id: "web.search",
    kind: "capability",
    displayName: "Web search",
    capabilities: ["web.search"],
  });
  store.upsertProviderResource({
    resourceId: "web.search",
    providerId: "tavily",
    upstreamId: "search",
    capabilities: ["web.search"],
    enabled: true,
  });
  await store.flush(db);

  const { app } = createWorkerApp({
    db,
    sqlite,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "T hit",
              url: "https://t.example/a",
              content: "snippet",
              score: 1,
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch,
  });

  const workerFetch: typeof fetch = (async (url, init) => {
    const u = new URL(String(url));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const res = await app.inject({
      method: (init?.method ?? "GET") as string,
      url: u.pathname,
      headers,
      payload: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(res.body, { status: res.statusCode });
  }) as typeof fetch;

  const server = createMcpServer({
    routerUrl: "https://worker.test",
    apiKey: TEST_API_KEY,
    fetchImpl: workerFetch,
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([client.connect(clientT), server.connect(serverT)]);
  return { client };
}

describe("MCP wrapper", () => {
  it("lists the six router tools", async () => {
    const { client } = await setupMcp();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "chat",
      "web_crawl",
      "web_extract",
      "web_map",
      "web_scrape",
      "web_search",
    ]);
    await client.close();
  });

  it("web_search forwards through the routing core", async () => {
    const { client } = await setupMcp();
    const res = await client.callTool({
      name: "web_search",
      arguments: { query: "hi" },
    });
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(JSON.parse(text).results[0].title).toBe("T hit");
    await client.close();
  });

  it("unmapped capabilities surface as tool errors, not crashes", async () => {
    const { client } = await setupMcp();
    const res = await client.callTool({
      name: "web_scrape",
      arguments: { url: "https://t.example/a" },
    });
    expect(res.isError).toBe(true);
    await client.close();
  });

  it("sends Bearer auth and normalizes trailing /v1 when targeting the Worker", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const server = createMcpServer({
      routerUrl: "https://worker.example/v1/",
      apiKey: "rk-mcp-secret",
      fetchImpl: (async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(url), auth: headers.get("authorization") });
        return new Response(
          JSON.stringify({ object: "search.results", results: [] }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([client.connect(clientT), server.connect(serverT)]);
    const res = await client.callTool({
      name: "web_search",
      arguments: { query: "test" },
    });
    expect(res.isError).toBeFalsy();
    expect(seen).toEqual([
      {
        url: "https://worker.example/v1/tools/search",
        auth: "Bearer rk-mcp-secret",
      },
    ]);
    await client.close();
  });
});
