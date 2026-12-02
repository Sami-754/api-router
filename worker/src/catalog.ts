// Provider catalog, SSRF validation, and Router construction for Workers.

import { OpenAICompatibleAdapter } from "../../src/adapters/openai-compatible.js";
import { CURATED_MODELS } from "../../src/catalog/models.js";
import { TOOL_PROVIDERS, createToolAdapter } from "../../src/catalog/tools.js";
import { Router } from "../../src/core/router.js";
import { ProviderRegistry } from "../../src/provider-sdk/registry.js";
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

function isNonGlobalIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

function isNonGlobalIpv6(host: string): boolean {
  // Only evaluate IPv6 rules on actual IPv6 addresses (always contain `:`).
  if (!host.includes(":")) return false;
  const lower = host.toLowerCase();
  if (
    lower === "::" ||
    lower === "::1" ||
    /^0(:0)*:0$/.test(lower) ||
    /^0(:0)*:1$/.test(lower)
  ) {
    return true;
  }
  // Block all IPv4-mapped / IPv4-compatible IPv6 addresses (e.g. ::ffff:127.0.0.1, ::ffff:7f00:1).
  if (
    lower.startsWith("::ffff:") ||
    /^0(:0)*:ffff:/.test(lower) ||
    /^::\d+\.\d+\.\d+\.\d+$/.test(lower)
  ) {
    return true;
  }
  const firstGroup = lower.split(":")[0] ?? "";
  // Unique local fc00::/7 (fc00..fdff), link-local fe80::/10 (fe80..febf), multicast ff00::/8.
  if (
    /^f[cd][0-9a-f]{2}$/.test(firstGroup) ||
    /^fe[89ab][0-9a-f]$/.test(firstGroup) ||
    /^ff[0-9a-f]{2}$/.test(firstGroup)
  ) {
    return true;
  }
  return false;
}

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
  const host = u.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    isNonGlobalIpv4(host) ||
    isNonGlobalIpv6(host)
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
    perAttemptTimeoutMs?: number;
    statelessRotation?: boolean;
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
    perAttemptTimeoutMs: opts.perAttemptTimeoutMs,
    statelessRotation: opts.statelessRotation ?? true,
    fetchImpl: opts.fetchImpl,
    defaultBaseUrls: baseUrls,
    decryptSecret: store.decryptSecret,
  });
}
