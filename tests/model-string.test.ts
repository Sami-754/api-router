import { describe, expect, it } from "vitest";
import {
  formatProviderModelId,
  parseModelString,
  splitSlashProviderCandidate,
  toCanonicalId,
} from "../src/shared/model-string.js";

describe("model string parsing", () => {
  it("parses canonical model for auto-routing", () => {
    const p = parseModelString("nemotron-3-super-120b");
    expect(p.providerPin).toBeNull();
    expect(p.logicalModel).toBe("nemotron-3-super-120b");
    expect(p.canonicalResourceId).toBe("llm:model:nemotron-3-super-120b");
  });

  it("parses provider pin with :: separator", () => {
    const p = parseModelString("groq::nemotron-3-super-120b");
    expect(p.providerPin).toBe("groq");
    expect(p.logicalModel).toBe("nemotron-3-super-120b");
    expect(p.canonicalResourceId).toBe("llm:model:nemotron-3-super-120b");
  });

  it("keeps slashes in the logical model (upstream-style ids)", () => {
    const p = parseModelString("openrouter::nvidia/nemotron-3-super-120b");
    expect(p.providerPin).toBe("openrouter");
    expect(p.logicalModel).toBe("nvidia/nemotron-3-super-120b");
    expect(p.canonicalResourceId).toBe(
      "llm:model:nvidia/nemotron-3-super-120b",
    );
  });

  it("parses the auto:free virtual alias (single colon, no pin)", () => {
    const p = parseModelString("auto:free");
    expect(p.providerPin).toBeNull();
    expect(p.logicalModel).toBe("auto:free");
    expect(p.canonicalResourceId).toBe("llm:model:auto:free");
  });

  it("rejects invalid pins and empty models", () => {
    expect(() => parseModelString("")).toThrow();
    expect(() => parseModelString("bad pin::model")).toThrow();
    expect(() => parseModelString("groq::")).toThrow();
  });

  it("canonicalizes case", () => {
    expect(toCanonicalId("Nemotron-3-Super-120B")).toBe(
      "llm:model:nemotron-3-super-120b",
    );
  });

  it("formats provider-prefixed model IDs without doubling matching prefixes", () => {
    expect(formatProviderModelId("groq", "openai/gpt-oss-20b")).toBe(
      "groq/openai/gpt-oss-20b",
    );
    expect(formatProviderModelId("mistral", "mistral-small-latest")).toBe(
      "mistral/mistral-small-latest",
    );
    expect(formatProviderModelId("openrouter", "openrouter/free")).toBe(
      "openrouter/free",
    );
  });

  it("splits slash-prefixed provider candidates while ignoring :: pins", () => {
    expect(splitSlashProviderCandidate("groq/openai/gpt-oss-20b")).toEqual({
      provider: "groq",
      model: "openai/gpt-oss-20b",
    });
    expect(splitSlashProviderCandidate("openrouter/free")).toEqual({
      provider: "openrouter",
      model: "free",
    });
    expect(splitSlashProviderCandidate("groq::openai/gpt-oss-20b")).toBeNull();
    expect(splitSlashProviderCandidate("auto:free")).toBeNull();
  });
});
