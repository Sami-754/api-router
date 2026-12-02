import { describe, expect, it } from "vitest";
import {
  AUTO_FREE_RESOURCE_ID,
  extractCatalogEntries,
  isBlockedModel,
  isFreeModel,
  isProprietaryModel,
  refreshAutoFreeAlias,
  syncProviderModels,
} from "../src/catalog/models.js";
import { D1SnapshotStore } from "../worker/src/d1-store.js";
import { TEST_MASTER_KEY, testEncrypt } from "./helpers.js";

describe("isFreeModel & isProprietaryModel", () => {
  it("matches free-suffixed chat models", () => {
    expect(isFreeModel("deepseek-r1:free")).toBe(true);
    expect(isFreeModel("mimo-v2.5-free")).toBe(true);
    expect(isFreeModel("gpt-oss-120b:free")).toBe(true);
  });
  it("rejects paid chat models", () => {
    expect(isFreeModel("llama-3.3-70b-versatile")).toBe(false);
    expect(isFreeModel("gpt-4o")).toBe(false);
  });
  it("rejects free-named non-chat endpoints", () => {
    expect(isFreeModel("flux-image:free")).toBe(false);
    expect(isFreeModel("whisper-large:free")).toBe(false);
    expect(isFreeModel("embed-model:free")).toBe(false);
  });
  it("flags proprietary Claude/OpenAI models while keeping open-weight gpt-oss", () => {
    expect(isProprietaryModel("anthropic/claude-sonnet-4")).toBe(true);
    expect(isProprietaryModel("~anthropic/claude-sonnet-latest")).toBe(true);
    expect(isProprietaryModel("openai/gpt-4o")).toBe(true);
    expect(isProprietaryModel("openai/gpt-oss-120b")).toBe(false);
    expect(isProprietaryModel("llama-3.3-70b-versatile")).toBe(false);
  });

  it("blocks non-chat / endpoint-blocked names while keeping vision-chat models", () => {
    expect(isBlockedModel("canopylabs/orpheus-v1-english")).toBe(true);
    expect(isBlockedModel("meta-llama/llama-prompt-guard-2-86m")).toBe(true);
    expect(isBlockedModel("openai/gpt-oss-safeguard-20b")).toBe(true);
    expect(isBlockedModel("agnes-video-2.5-flash")).toBe(true);
    expect(isBlockedModel("antigravity-preview-latest")).toBe(true);
    expect(isBlockedModel("genie-4")).toBe(true);
    expect(isBlockedModel("gemini-3.8-live")).toBe(true);
    expect(isBlockedModel("nano-banana-pro-preview")).toBe(true);
    expect(isBlockedModel("lyria-3.5")).toBe(true);
    expect(isBlockedModel("parse-v5.0")).toBe(true);
    expect(isBlockedModel("BAAI/bge-m3")).toBe(true);
    expect(isBlockedModel("aqa")).toBe(true);
    expect(isBlockedModel("cohere/command-a-vision")).toBe(false);
    expect(isBlockedModel("cohere/aya-vision-32b")).toBe(false);
    expect(isBlockedModel("openai/gpt-oss-20b")).toBe(false);
  });
});

describe("extractCatalogEntries metadata filtering", () => {
  it("drops directly blocked, inactive, non-chat, and batch-only models from live metadata", () => {
    const res = extractCatalogEntries(
      "mixed",
      {
        data: [
          // xKiro access.available=false
          {
            id: "deepseek/deepseek-v4-flash",
            access: { available: false, reason: "payment_required" },
          },
          // xKiro access.available=true + context
          {
            id: "qwen/qwen3.8-max:free",
            access: { available: true },
            context_length: 131072,
          },
          // Mistral completion_chat=false
          { id: "voxtral-mini-2602", capabilities: { completion_chat: false } },
          // AnyAPI mode=decisions
          { id: "respan/span-01-lite", mode: "decisions" },
          // Agnes systemone / UnoRouter aihorde & embedding
          { id: "agnes-sys1-1.0", supported_endpoint_types: ["systemone"] },
          { id: "absolutereality:free", supported_endpoint_types: ["aihorde"] },
          {
            id: "bge-base-en-v1.5:free",
            supported_endpoint_types: ["openai", "embedding"],
          },
          // Groq non-text output_modalities & active=false
          { id: "whisper-large-v3", output_modalities: ["transcription"] },
          { id: "retired-model", active: false },
          // OpenRouter batch-only endpoint
          { id: "qwen/qwen3.8-27b:batch", endpoints: ["/api/v1/batches"] },
          // Good chat model
          {
            id: "openai/gpt-oss-20b",
            active: true,
            output_modalities: ["text"],
            context_window: 131072,
          },
        ],
      },
      { blockPatterns: ["custom-blocked"] },
    );

    expect(res.rawCount).toBe(11);
    expect(res.filteredOut).toBe(9);
    expect(res.entries).toEqual([
      { id: "qwen/qwen3.8-max:free", contextTokens: 131072 },
      { id: "openai/gpt-oss-20b", contextTokens: 131072 },
    ]);
  });
});

async function seedStore() {
  const store = new D1SnapshotStore({ masterKey: TEST_MASTER_KEY });
  store.upsertProvider({
    id: "testprov",
    displayName: "Test",
    baseUrl: "https://testprov.test/v1",
    enabled: true,
    priority: 100,
  });
  store.upsertAccount({
    id: "testprov-main",
    providerId: "testprov",
    displayName: "main",
    enabled: true,
  });
  store.createCredential({
    id: "cred-test-1",
    accountId: "testprov-main",
    label: "k1",
    secretEncrypted: await testEncrypt("secret-1"),
    status: "active",
  });
  for (const id of ["paid-model", "gone-model"]) {
    store.upsertResource({
      id: `llm:model:${id}`,
      kind: "llm_model",
      displayName: id,
      capabilities: ["llm.chat"],
    });
    store.upsertProviderResource({
      resourceId: `llm:model:${id}`,
      providerId: "testprov",
      upstreamId: id,
      capabilities: ["llm.chat"],
      enabled: true,
    });
  }
  return store;
}

const modelsFetch = () =>
  Promise.resolve(
    new Response(
      JSON.stringify({
        data: [
          { id: "shiny-new:free" },
          { id: "paid-model" },
          { id: "flux-image:free" },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );

describe("syncProviderModels", () => {
  it("maps all live chat models and prunes churned ones", async () => {
    const store = await seedStore();
    const summary = await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: modelsFetch as unknown as typeof fetch,
    });
    const ups = store
      .listProviderResources(undefined, "testprov")
      .filter((m) => m.resourceId !== AUTO_FREE_RESOURCE_ID)
      .map((m) => m.upstreamId)
      .sort();
    expect(ups).toEqual(["paid-model", "shiny-new:free"]);
    expect(summary.mapped).toBe(2);
    expect(summary.pruned).toBe(1);
    expect(summary.skipped).toEqual([]);
    expect(store.getResource("llm:model:gone-model")).toBeUndefined();
    expect(store.getResource("llm:model:shiny-new:free")).toBeDefined();
  });

  it("supports skipProprietary and freeOnlyProviders filters", async () => {
    const store = await seedStore();
    const fetchWithMix = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { id: "anthropic/claude-4" },
              { id: "openai/gpt-4o" },
              { id: "openai/gpt-oss-120b:free" },
              { id: "paid-model" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: fetchWithMix as unknown as typeof fetch,
      skipProprietary: true,
      freeOnlyProviders: ["testprov"],
    });
    const ups = store
      .listProviderResources(undefined, "testprov")
      .filter((m) => m.resourceId !== AUTO_FREE_RESOURCE_ID)
      .map((m) => m.upstreamId);
    expect(ups).toEqual(["openai/gpt-oss-120b:free"]);
  });

  it("falls back to the curated list when live discovery fails", async () => {
    const store = await seedStore();
    const failing = () => Promise.reject(new Error("down"));
    const summary = await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: failing as unknown as typeof fetch,
      catalog: { testprov: ["curated-one"] },
    });
    const ups = store
      .listProviderResources(undefined, "testprov")
      .map((m) => m.upstreamId);
    expect(ups.sort()).toEqual(["curated-one", "gone-model", "paid-model"]);
    expect(summary.mapped).toBe(1);
    expect(summary.pruned).toBe(0);
    expect(summary.skipped).toEqual([]);
  });

  it("keeps disabled mappings disabled across sync", async () => {
    const store = await seedStore();
    const mapping = store
      .listProviderResources()
      .find((m) => m.upstreamId === "paid-model")!;
    store.setProviderResourceEnabled(mapping.id, false);
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: modelsFetch as typeof fetch,
    });
    expect(store.getProviderResource(mapping.id)?.enabled).toBe(false);
  });

  it("does not prune tool or custom canonical mappings while syncing models", async () => {
    const store = await seedStore();
    store.upsertResource({
      id: "web.search",
      kind: "capability",
      displayName: "Search",
      capabilities: ["web.search"],
    });
    store.upsertResource({
      id: "llm:model:logical-model",
      kind: "llm_model",
      displayName: "Logical",
      capabilities: ["llm.chat"],
    });
    const tool = store.upsertProviderResource({
      resourceId: "web.search",
      providerId: "testprov",
      upstreamId: "search",
      capabilities: ["web.search"],
      enabled: true,
    });
    const custom = store.upsertProviderResource({
      resourceId: "llm:model:logical-model",
      providerId: "testprov",
      upstreamId: "paid-model",
      capabilities: ["llm.chat"],
      enabled: true,
    });
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: modelsFetch as typeof fetch,
    });
    expect(store.getProviderResource(tool.id)).toBeDefined();
    expect(store.getProviderResource(custom.id)).toBeDefined();
  });

  it("does not treat a malformed successful discovery body as an empty catalog", async () => {
    const store = await seedStore();
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "not a catalog" })),
    });
    expect(store.listProviderResources()).toHaveLength(2);
  });

  it("leaves everything untouched when discovery fails with no fallback", async () => {
    const store = await seedStore();
    const failing = () => Promise.reject(new Error("down"));
    const summary = await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: failing as unknown as typeof fetch,
    });
    expect(summary.skipped).toEqual(["testprov"]);
    expect(
      store
        .listProviderResources(undefined, "testprov")
        .map((m) => m.upstreamId)
        .sort(),
    ).toEqual(["gone-model", "paid-model"]);
  });
});

describe("auto:free alias", () => {
  it("fans out across every enabled free mapping (paid excluded)", async () => {
    const store = await seedStore();
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: modelsFetch as unknown as typeof fetch,
    });
    const n = refreshAutoFreeAlias(store);
    expect(n).toBe(1);
    expect(store.getResource(AUTO_FREE_RESOURCE_ID)).toBeDefined();
    const alias = store.listProviderResources(AUTO_FREE_RESOURCE_ID);
    expect(alias.map((m) => m.upstreamId)).toEqual(["shiny-new:free"]);
    expect(alias[0].providerId).toBe("testprov");
  });

  it("is idempotent and respects disabled mappings", async () => {
    const store = await seedStore();
    await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: modelsFetch as unknown as typeof fetch,
    });
    expect(refreshAutoFreeAlias(store)).toBe(1);
    expect(refreshAutoFreeAlias(store)).toBe(1);
    expect(store.listProviderResources(AUTO_FREE_RESOURCE_ID)).toHaveLength(1);
    const src = store
      .listProviderResources(undefined, "testprov")
      .find(
        (m) =>
          m.resourceId !== AUTO_FREE_RESOURCE_ID &&
          m.upstreamId === "shiny-new:free",
      )!;
    store.setProviderResourceEnabled(src.id, false);
    expect(refreshAutoFreeAlias(store)).toBe(0);
    expect(store.listProviderResources(AUTO_FREE_RESOURCE_ID)).toHaveLength(0);
  });

  it("discovers models from providers using models: [{ name }] (Cohere/Ollama format)", async () => {
    const store = await seedStore();
    const cohereFetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            models: [{ name: "command-r-plus:free" }, { name: "command-r" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    const summary = await syncProviderModels({
      store,
      decryptSecret: store.decryptSecret,
      fetchImpl: cohereFetch as unknown as typeof fetch,
    });
    expect(summary.mapped).toBeGreaterThanOrEqual(2);
    const discovered = store
      .listProviderResources(undefined, "testprov")
      .map((m) => m.upstreamId);
    expect(discovered).toContain("command-r-plus:free");
    expect(discovered).toContain("command-r");
  });
});
