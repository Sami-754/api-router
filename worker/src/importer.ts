// JSON key importer & model discovery for Cloudflare Workers + D1.
// Accepts { keys: [{ platform, key, label?, baseUrl?, models?, priority? }], discover? }.
// Plaintext keys are encrypted via WebCrypto HKDF-SHA256 -> AES-256-GCM before
// entering D1 and never returned in responses or logs.

import { z } from "zod";
import {
  CURATED_MODELS,
  type CatalogEntry,
  extractCatalogEntries,
  isBlockedModel,
  isFreeModel,
  refreshAutoFreeAlias,
} from "../../src/catalog/models.js";
import { TOOL_PROVIDERS, ensureToolMappings } from "../../src/catalog/tools.js";
import {
  createSecretVault,
  maskSecretHint,
  type SecretVault,
} from "./crypto.js";
import type { D1SnapshotStore } from "./d1-store.js";
import {
  LLM_PROVIDERS,
  type LlmProviderSpec,
  validateWorkerBaseUrl,
} from "./catalog.js";

const keyEntrySchema = z
  .object({
    platform: z.string().min(1).max(64).optional(),
    provider: z.string().min(1).max(64).optional(),
    key: z.string().min(1).max(4096),
    label: z.string().max(128).optional(),
    baseUrl: z.string().url().optional(),
    models: z.array(z.string().min(1).max(256)).max(2000).optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
  })
  .refine((v) => Boolean(v.platform || v.provider), {
    message: "each key entry requires `platform` (or `provider`)",
  });

export const importJsonSchema = z.object({
  keys: z.array(keyEntrySchema).min(1).max(500),
  discover: z.boolean().optional(),
});

export type ImportJsonInput = z.infer<typeof importJsonSchema>;

export interface ImportSummary {
  loaded: number;
  credentialsAdded: number;
  credentialsSkipped: number;
  routesMapped: number;
  autoFreeModels: number;
  skippedPlatforms: string[];
  providers: Array<{
    id: string;
    kind: "llm" | "tool";
    keysAdded: number;
    keysSkipped: number;
    modelsMapped: number;
    discoveredLive: boolean;
    keyHints: string[];
  }>;
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "key"
  );
}

async function discoverProviderModels(
  spec: LlmProviderSpec,
  baseUrl: string,
  keys: string[],
  fetchImpl: typeof fetch,
): Promise<{ entries: CatalogEntry[]; verified: boolean }> {
  if (!spec.discover && spec.curated) {
    return {
      entries: spec.curated
        .filter((id) => !isBlockedModel(id))
        .map((id) => ({ id })),
      verified: false,
    };
  }
  if (spec.id === "cloudflare") {
    for (const k of keys.slice(0, 3)) {
      const sep = k.indexOf(":");
      if (sep === -1) continue;
      const acct = k.slice(0, sep);
      const tok = k.slice(sep + 1);
      try {
        const res = await fetchImpl(
          `https://api.cloudflare.com/client/v4/accounts/${acct}/ai/models/search?task=Text%20Generation&per_page=100`,
          {
            headers: { Authorization: `Bearer ${tok}` },
            signal: AbortSignal.timeout(8_000),
          },
        );
        if (!res.ok) continue;
        const data = (await res.json()) as {
          result?: Array<{ name?: string }>;
        };
        const ids = [
          ...new Set(
            (data.result ?? [])
              .map((m) => String(m.name ?? ""))
              .filter(Boolean),
          ),
        ].filter((id) => !isBlockedModel(id));
        if (ids.length) {
          return { entries: ids.map((id) => ({ id })), verified: true };
        }
      } catch {
        /* try next key */
      }
    }
    return {
      entries: [
        { id: "@cf/meta/llama-3.2-1b-instruct" },
        { id: "@cf/moonshotai/kimi-k2.6" },
      ],
      verified: false,
    };
  }
  for (const k of keys.slice(0, 5)) {
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/models`, {
        headers: { Authorization: `Bearer ${k}`, ...(spec.headers ?? {}) },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) continue;
      const { entries } = extractCatalogEntries(spec.id, await res.json());
      if (entries.length) return { entries, verified: true };
    } catch {
      /* try next key */
    }
  }
  const fallback = (spec.curated ?? CURATED_MODELS[spec.id] ?? []).filter(
    (id) => !isBlockedModel(id),
  );
  return { entries: fallback.map((id) => ({ id })), verified: false };
}

export async function importKeysIntoStore(opts: {
  store: D1SnapshotStore;
  masterKey: string;
  input: ImportJsonInput;
  fetchImpl?: typeof fetch;
}): Promise<ImportSummary> {
  const { store, masterKey, input } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const shouldDiscover = input.discover ?? true;
  const vault = createSecretVault(masterKey);

  type Entry = {
    platform: string;
    key: string;
    label: string;
    baseUrl?: string;
    models?: string[];
    priority?: number;
  };
  const byPlatform = new Map<string, Entry[]>();
  for (const raw of input.keys) {
    const platform = (raw.platform ?? raw.provider ?? "").trim().toLowerCase();
    const list = byPlatform.get(platform) ?? [];
    list.push({
      platform,
      key: raw.key.trim(),
      label: (raw.label ?? "default").trim() || "default",
      baseUrl: raw.baseUrl,
      models: raw.models,
      priority: raw.priority,
    });
    byPlatform.set(platform, list);
  }

  const summary: ImportSummary = {
    loaded: input.keys.length,
    credentialsAdded: 0,
    credentialsSkipped: 0,
    routesMapped: 0,
    autoFreeModels: 0,
    skippedPlatforms: [],
    providers: [],
  };

  for (const [platform, entries] of byPlatform) {
    const toolSpec = TOOL_PROVIDERS[platform];
    if (toolSpec) {
      let baseUrl = toolSpec.baseUrl;
      if (entries[0]?.baseUrl) {
        validateWorkerBaseUrl(entries[0].baseUrl);
        baseUrl = entries[0].baseUrl;
      }
      const existingProvider = store.getProvider(toolSpec.id);
      store.upsertProvider({
        id: toolSpec.id,
        displayName: toolSpec.displayName,
        baseUrl,
        enabled: true,
        priority: entries[0]?.priority ?? existingProvider?.priority ?? 100,
      });

      const { added, skipped, hints } = await upsertPlatformCredentials(
        store,
        vault,
        toolSpec.id,
        entries.map((e) => ({ label: e.label, secret: e.key })),
      );
      const caps = ensureToolMappings(store, toolSpec.id);
      summary.credentialsAdded += added;
      summary.credentialsSkipped += skipped;
      summary.routesMapped += caps.length;
      summary.providers.push({
        id: toolSpec.id,
        kind: "tool",
        keysAdded: added,
        keysSkipped: skipped,
        modelsMapped: caps.length,
        discoveredLive: false,
        keyHints: hints,
      });
      continue;
    }

    const knownSpec = LLM_PROVIDERS[platform];
    const customBaseUrl = entries.find((e) => e.baseUrl)?.baseUrl;
    let spec: LlmProviderSpec;
    if (knownSpec) {
      spec = knownSpec;
    } else if (customBaseUrl) {
      validateWorkerBaseUrl(customBaseUrl);
      spec = {
        id: platform,
        displayName: platform,
        baseUrl: customBaseUrl,
        discover: true,
      };
    } else {
      summary.skippedPlatforms.push(platform);
      continue;
    }

    let baseUrl = spec.baseUrl;
    let secretEntries = entries.map((e) => ({ label: e.label, secret: e.key }));

    if (platform === "cloudflare") {
      const first = entries[0];
      const sep = first ? first.key.indexOf(":") : -1;
      if (sep > 0 && first) {
        baseUrl = `https://api.cloudflare.com/client/v4/accounts/${first.key.slice(0, sep)}/ai/v1`;
        secretEntries = entries.map((e) => {
          const i = e.key.indexOf(":");
          return {
            label: e.label,
            secret: i === -1 ? e.key : e.key.slice(i + 1),
          };
        });
      }
    } else if (customBaseUrl) {
      validateWorkerBaseUrl(customBaseUrl);
      baseUrl = customBaseUrl;
    }

    const providerId =
      platform === "custom" && customBaseUrl
        ? `custom-${slug(new URL(customBaseUrl).hostname)}`
        : spec.id;

    const existingProvider = store.getProvider(providerId);
    store.upsertProvider({
      id: providerId,
      displayName: spec.displayName,
      baseUrl,
      enabled: true,
      priority: entries[0]?.priority ?? existingProvider?.priority ?? 100,
    });

    const { added, skipped, hints } = await upsertPlatformCredentials(
      store,
      vault,
      providerId,
      secretEntries,
    );
    summary.credentialsAdded += added;
    summary.credentialsSkipped += skipped;

    const explicitModels = [
      ...new Set(entries.flatMap((e) => e.models ?? [])),
    ].filter((id) => !isBlockedModel(id));

    let catalogEntries: CatalogEntry[] = [];
    let verified = false;
    if (explicitModels.length > 0) {
      catalogEntries = explicitModels.map((id) => ({ id }));
    } else if (shouldDiscover && baseUrl) {
      const res = await discoverProviderModels(
        { ...spec, id: providerId },
        baseUrl,
        entries.map((e) => e.key),
        fetchImpl,
      );
      catalogEntries = res.entries;
      verified = res.verified;
    } else {
      catalogEntries = (spec.curated ?? CURATED_MODELS[providerId] ?? [])
        .filter((id) => !isBlockedModel(id))
        .map((id) => ({ id }));
    }

    for (const entry of catalogEntries) {
      const upstreamId = entry.id;
      const free = isFreeModel(upstreamId);
      const canonical = `llm:model:${upstreamId.toLowerCase()}`;
      if (!store.getResource(canonical)) {
        store.upsertResource({
          id: canonical,
          kind: "llm_model",
          displayName: upstreamId,
          capabilities: ["llm.chat", "llm.tools"],
          contextTokens: entry.contextTokens ?? null,
          metadata: { discoveredFrom: providerId, free },
        });
      }
      const prId = `${canonical}::${providerId}::${upstreamId}`
        .toLowerCase()
        .replace(/[^a-z0-9:_\-./]+/g, "-");
      const existingPr = store.getProviderResource(prId);
      if (
        !existingPr ||
        existingPr.upstreamId !== upstreamId ||
        !existingPr.enabled ||
        (entry.contextTokens &&
          existingPr.contextTokens !== entry.contextTokens)
      ) {
        store.upsertProviderResource({
          id: existingPr?.id,
          resourceId: canonical,
          providerId,
          upstreamId,
          capabilities: ["llm.chat", "llm.tools"],
          contextTokens:
            entry.contextTokens ?? existingPr?.contextTokens ?? null,
          enabled: true,
          metadata: {
            free,
            ...(verified ? { discovered: true } : { unverified: true }),
          },
        });
      }
      summary.routesMapped++;
    }

    summary.providers.push({
      id: providerId,
      kind: "llm",
      keysAdded: added,
      keysSkipped: skipped,
      modelsMapped: catalogEntries.length,
      discoveredLive: verified,
      keyHints: hints,
    });
  }

  summary.autoFreeModels = refreshAutoFreeAlias(store);
  return summary;
}

async function upsertPlatformCredentials(
  store: D1SnapshotStore,
  vault: SecretVault,
  providerId: string,
  secrets: Array<{ label: string; secret: string }>,
): Promise<{ added: number; skipped: number; hints: string[] }> {
  let added = 0;
  let skipped = 0;
  const hints: string[] = [];

  for (const s of secrets) {
    const base = `${providerId}-${slug(s.label)}`;
    let accountId = base;
    let n = 2;
    while (
      store.getAccount(accountId) &&
      store.getAccount(accountId)?.providerId !== providerId
    ) {
      accountId = `${base}-${n++}`;
    }
    if (!store.getAccount(accountId)) {
      store.upsertAccount({
        id: accountId,
        providerId,
        displayName: s.label,
        enabled: true,
      });
    }

    const knownSecrets = new Set(
      store.listCredentials(accountId).map((c) => {
        return store.tryGetDecryptedSecret(c.secretEncrypted) ?? "";
      }),
    );
    hints.push(maskSecretHint(s.secret));
    if (knownSecrets.has(s.secret)) {
      skipped++;
      continue;
    }

    const credBase = `cred-${providerId}-${slug(s.label)}`;
    let credId = credBase;
    let m = 2;
    while (store.getCredential(credId)) credId = `${credBase}-${m++}`;
    const secretEncrypted = await vault.encrypt(s.secret);
    store.cacheDecryptedSecret(secretEncrypted, s.secret);
    store.createCredential({
      id: credId,
      accountId,
      label: s.label,
      secretEncrypted,
      status: "active",
    });
    added++;
  }

  return { added, skipped, hints };
}
