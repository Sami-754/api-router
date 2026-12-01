// Provider catalog, SSRF validation, and Router construction for Workers.

import { OpenAICompatibleAdapter } from "../../src/adapters/openai-compatible.js";
import { Router } from "../../src/core/router.js";
import { ProviderRegistry } from "../../src/provider-sdk/registry.js";
import { CURATED_MODELS } from "../../src/server/free-models.js";
import {
  TOOL_PROVIDERS,
  createToolAdapter,
} from "../../src/server/tool-catalog.js";
import type { RoutingPolicyName } from "../../src/shared/types.js";
import type { D1SnapshotStore } from "./d1-store.js";

export interface LlmProviderSpec {
  id: string;
  displayName: string;
  baseUrl: string | null;
  headers?: Record<string, string>;
  discover: boolean;
  curated?: string[];
}

const REFERRER: Record<string, string> = {
  "HTTP-Referer": "https://github.com/api-router",
  "X-Title": "api-router",
};

export const EXTRA_HEADERS: Record<string, Record<string, string>> = {
  openrouter: REFERRER,
  requesty: REFERRER,
};

export const LLM_PROVIDERS: Record<string, LlmProviderSpec> = {
  agnes: {
    id: "agnes",
    displayName: "Agnes AI",
    baseUrl: "https://apihub.agnes-ai.com/v1",
    discover: true,
  },
  anyapi: {
    id: "anyapi",
    displayName: "AnyAPI",
    baseUrl: "https://api.anyapi.ai/v1",
    discover: true,
  },
  cerebras: {
    id: "cerebras",
    displayName: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    discover: true,
  },
  cloudflare: {
    id: "cloudflare",
    displayName: "Cloudflare Workers AI",
    baseUrl: null,
    discover: true,
  },
  cohere: {
    id: "cohere",
    displayName: "Cohere",
    baseUrl: "https://api.cohere.com/compatibility/v1",
    discover: false,
  },
  custom: {
    id: "custom",
    displayName: "Custom OpenAI-Compatible",
    baseUrl: null,
    discover: true,
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    discover: true,
  },
  fireworks: {
    id: "fireworks",
    displayName: "Fireworks AI",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    discover: true,
  },
  google: {
    id: "google",
    displayName: "Google AI Studio",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    discover: true,
  },
  groq: {
    id: "groq",
    displayName: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    discover: false,
    curated: CURATED_MODELS.groq,
  },
  huggingface: {
    id: "huggingface",
    displayName: "Hugging Face Router",
    baseUrl: "https://router.huggingface.co/v1",
    discover: true,
  },
  mistral: {
    id: "mistral",
    displayName: "Mistral",
    baseUrl: "https://api.mistral.ai/v1",
    discover: true,
  },
  nara: {
    id: "nara",
    displayName: "NaraRouter",
    baseUrl: "https://router.bynara.id/v1",
    discover: true,
  },
  ollama: {
    id: "ollama",
    displayName: "Ollama Cloud",
    baseUrl: "https://ollama.com/v1",
    discover: true,
  },
  openai: {
    id: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    discover: true,
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode Zen",
    baseUrl: "https://opencode.ai/zen/v1",
    discover: false,
    curated: [
      "big-pickle",
      "mimo-v2.5-free",
      "deepseek-v4-flash",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "minimax-m3",
      "minimax-m2.7",
      "minimax-m2.5",
      "nemotron-3-ultra-free",
      "nemotron-3.5-lightning-free",
    ],
  },
  openrouter: {
    id: "openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    headers: REFERRER,
    discover: true,
  },
  requesty: {
    id: "requesty",
    displayName: "Requesty",
    baseUrl: "https://router.requesty.ai/v1",
    headers: REFERRER,
    discover: true,
  },
  sealion: {
    id: "sealion",
    displayName: "SEA-LION (AI Singapore)",
    baseUrl: "https://api.sea-lion.ai/v1",
    discover: true,
  },
  together: {
    id: "together",
    displayName: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    discover: true,
  },
  unorouter: {
    id: "unorouter",
    displayName: "UnoRouter",
    baseUrl: "https://api.unorouter.com/v1",
    discover: true,
  },
  xkiro: {
    id: "xkiro",
    displayName: "xKiro",
    baseUrl: "https://api.xkiro.com/v1",
    discover: false,
    curated: CURATED_MODELS.xkiro,
  },
};

const PRIVATE_IPV4_RE =
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

/** Strict HTTPS + non-private-IP SSRF guard for custom Worker endpoints. */
export function validateWorkerBaseUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid base URL: ${raw}`);
  }
  if (u.protocol !== "https:") {
    throw new Error("custom base URL must use https://");
  }
  if (u.username || u.password) {
    throw new Error("base URL must not contain credentials");
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    PRIVATE_IPV4_RE.test(host) ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe80")
  ) {
    throw new Error("base URL host is not allowed");
  }
  return u;
}

export function createWorkerRouter(
  store: D1SnapshotStore,
  opts: {
    defaultPolicy?: RoutingPolicyName;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Router {
  const registry = new ProviderRegistry();
  const baseUrls: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(LLM_PROVIDERS)
        .filter(([, spec]) => Boolean(spec.baseUrl))
        .map(([id, spec]) => [id, spec.baseUrl as string]),
    ),
    ...Object.fromEntries(
      Object.values(TOOL_PROVIDERS).map((tool) => [tool.id, tool.baseUrl]),
    ),
  };

  for (const p of store.listProviders()) {
    if (p.baseUrl) baseUrls[p.id] = p.baseUrl;
    const base = p.baseUrl ?? baseUrls[p.id];
    if (!registry.get(p.id) && base) {
      const toolAdapter = createToolAdapter(p.id, base);
      if (toolAdapter) {
        registry.register(toolAdapter);
      } else {
        registry.register(
          new OpenAICompatibleAdapter({
            providerId: p.id,
            displayName: p.displayName,
            defaultBaseUrl: base,
            extraHeaders: EXTRA_HEADERS[p.id],
          }),
        );
      }
    }
  }

  return new Router({
    store,
    registry,
    defaultPolicy: opts.defaultPolicy ?? "auto",
    maxAttempts: 64,
    timeoutMs: opts.timeoutMs ?? 55_000,
    fetchImpl: opts.fetchImpl,
    defaultBaseUrls: baseUrls,
    decryptSecret: store.getDecryptedSecret,
  });
}
