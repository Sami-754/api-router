import { describe, expect, it } from "vitest";
import {
  decryptSecretAsync,
  encryptSecretAsync,
} from "../src/shared/crypto.js";
import { TEST_MASTER_KEY, createTestSetup } from "./helpers.js";

describe("security + observability", () => {
  it("encrypts credentials and never returns secrets via admin APIs", async () => {
    const { app, store } = await createTestSetup();
    const create = await app.inject({
      method: "POST",
      url: "/api/admin/import-json",
      payload: {
        discover: false,
        keys: [
          {
            platform: "groq",
            label: "t",
            key: "super-secret-key-123",
          },
        ],
      },
    });
    expect(create.statusCode).toBe(200);
    const added = store.listCredentials().find((c) => c.label === "t")!;
    expect(added.secretEncrypted).not.toContain("super-secret-key-123");
    expect(
      await decryptSecretAsync(added.secretEncrypted, TEST_MASTER_KEY),
    ).toBe("super-secret-key-123");

    const status = await app.inject({
      method: "GET",
      url: "/api/admin/status",
    });
    expect(status.body).not.toContain("super-secret-key-123");
    expect(status.body).toContain("••••-123");
  });

  it("request history shows the actual provider route used", async () => {
    const { app, store } = await createTestSetup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "groq::nemotron-3-super-120b",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    expect(res.statusCode).toBe(200);
    const logs = store.listRequestLogs(10);
    expect(logs.length).toBeGreaterThan(0);
    const ok = logs.find((l) => l.status === "success");
    expect(ok?.selectedProviderId).toBe("groq");
    expect(ok?.requestedResourceId).toBe("llm:model:nemotron-3-super-120b");
    expect(ok?.selectionReason).toBeTruthy();
  });

  it("keeps no raw keys in /api/admin/requests logs", async () => {
    const { app } = await createTestSetup();
    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "nemotron-3-super-120b",
        messages: [{ role: "user", content: "hi" }],
      },
    });
    const list = await app.inject({
      method: "GET",
      url: "/api/admin/requests?limit=5",
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain("groq-secret-1");
    expect(list.body).not.toContain("or-secret-1");
  });

  it("WebCrypto vault round-trips", async () => {
    const enc = await encryptSecretAsync("abc", "x".repeat(32));
    expect(await decryptSecretAsync(enc, "x".repeat(32))).toBe("abc");
  });
});
