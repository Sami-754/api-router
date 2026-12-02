import { describe, expect, it } from "vitest";
import {
  AUTO_FREE_RESOURCE_ID,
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
    expect(isProprietaryModel("openai/gpt-4o")).toBe(true);
    expect(isProprietaryModel("openai/gpt-oss-120b")).toBe(false);
    expect(isProprietaryModel("llama-3.3-70b-versatile")).toBe(false);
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
