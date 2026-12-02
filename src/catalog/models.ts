// Model catalog helpers: live provider /models discovery, metadata + name
// blocklist filtering, free-model tagging, and auto:free virtual alias.

import type { Store } from "../core/store.js";
import { TOOL_PROVIDERS } from "./tools.js";

/** "free" in the model name (case-insensitive): `:free`, `-free`, `/free`… */
const FREE_MODEL_RE = /free/i;

/**
 * Non-chat, non-completion, and directly endpoint-blocked model name patterns.
 * Applied after fetching each provider's live `/models` catalog.
 * Note: multimodal vision-chat models (e.g. `command-a-vision`, `aya-vision`)
 * are intentionally allowed; only image generators like `realistic-vision` are blocked.
 */
export const SKIP_MODEL_RE =
  /embed|rerank|(^|\/)bge-|(^|\/)voyage-|whisper|(^|[-_/:])tts([-_/:.]|$)|(^|[-_/:])stt([-_/:.]|$)|transcri|audio|orpheus|lyria|voxtral-mini|image|video|nano-banana|imagen|(^|\/)veo([-_/.:]|$)|(^|\/)sora([-_/.:]|$)|dall-e|flux|sdxl|pony|civitai|absolutereality|albedobase|anything-v|anything-xl|autismmix|dreamshaper|juggernaut|epicrealism|deliberate|majicmix|animerge|rev-animated|icbinp|realistic-vision|illustrious|clip|ocr|moderat|guard|safeguard|^aqa$|(^|\/)genie-|antigravity-|deep-research|decision-|parse-v|[-_]live([-_/:.]|$)|-streaming|:batch$/i;

/** Proprietary Claude/OpenAI model IDs (keeps open-weight `gpt-oss`). */
export const PROPRIETARY_MODEL_RE =
  /(^|\/|~)(claude|anthropic|gpt-(?!oss)|o1|o3|o4|chatgpt)/i;

/**
 * Curated fallback lists used ONLY when a provider's live `/models` discovery
 * fails completely across all available keys.
 */
export const CURATED_MODELS: Record<string, string[]> = {
  groq: [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3.8-27b",
    "allam-2-7b",
  ],
  xkiro: [
    "qwen/qwen3.8-max:free",
    "qwen/qwen3.7-plus:free",
    "cohere/command-a",
    "stealth/big-pickle",
  ],
};

export interface CatalogEntry {
  id: string;
  contextTokens?: number;
}

export interface ModelFilterOptions {
  skipProprietary?: boolean;
  blockPatterns?: Array<string | RegExp>;
}

function matchesCustomBlock(
  upstreamId: string,
  patterns?: Array<string | RegExp>,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const lower = upstreamId.toLowerCase();
  for (const p of patterns) {
    if (p instanceof RegExp) {
      if (p.test(upstreamId)) return true;
    } else if (typeof p === "string") {
      const needle = p.trim().toLowerCase();
      if (needle && lower.includes(needle)) return true;
    }
  }
  return false;
}

export function isFreeModel(upstreamId: string): boolean {
  return FREE_MODEL_RE.test(upstreamId) && !SKIP_MODEL_RE.test(upstreamId);
}

export function isProprietaryModel(upstreamId: string): boolean {
  return PROPRIETARY_MODEL_RE.test(upstreamId);
}

export function isBlockedModel(
  upstreamId: string,
  opts: ModelFilterOptions = {},
): boolean {
  if (SKIP_MODEL_RE.test(upstreamId)) return true;
  if (opts.skipProprietary && isProprietaryModel(upstreamId)) return true;
  if (matchesCustomBlock(upstreamId, opts.blockPatterns)) return true;
  return false;
}

/**
 * Inspect provider-returned `/models` item metadata to detect models that are
 * explicitly inactive, non-chat, endpoint-restricted, or payment/tier-blocked
 * on the authenticated account.
 */
export function isBlockedByMetadata(
  item: Record<string, unknown>,
  upstreamId: string,
): boolean {
  // Explicitly deactivated models (Groq / OpenAI)
  if (item.active === false) return true;

  // Access-gated models (e.g. xKiro `access: { available: false, reason: "payment_required" | "plan_tier_too_low" | "maintenance" }`)
  if (item.access && typeof item.access === "object") {
    const access = item.access as { available?: unknown };
    if (access.available === false) return true;
  }

  // Mistral capabilities flag (`capabilities.completion_chat === false` for embed/ocr/moderation/voxtral-transcribe/tts)
  if (item.capabilities && typeof item.capabilities === "object") {
    const caps = item.capabilities as { completion_chat?: unknown };
    if (caps.completion_chat === false) return true;
  }

  // Mode field (e.g. AnyAPI `mode: "decisions"` vs `"chat"`)
  if (typeof item.mode === "string") {
    const mode = item.mode.trim().toLowerCase();
    if (
      mode &&
      mode !== "chat" &&
      mode !== "completion" &&
      mode !== "responses"
    ) {
      return true;
    }
  }

  // Endpoint types (Agnes `["systemone"]`, UnoRouter `["aihorde"]`, `["image-generation"]`, `["openai","embedding"]`, `["typesafe-decisions"]`)
  if (
    Array.isArray(item.supported_endpoint_types) &&
    item.supported_endpoint_types.length > 0
  ) {
    const types = item.supported_endpoint_types.map((t) =>
      String(t).toLowerCase(),
    );
    const hasOpenaiChat = types.some(
      (t) =>
        t === "openai" ||
        t === "openai-response" ||
        t === "chat" ||
        t === "chat_completions",
    );
    if (!hasOpenaiChat) return true;
    const isNonChatEndpoint = types.some(
      (t) =>
        t === "image-generation" ||
        t === "embedding" ||
        t.includes("embed") ||
        t === "video" ||
        t === "audio",
    );
    if (isNonChatEndpoint) return true;
  }

  // Output modalities (Groq `output_modalities: ["transcription"]` / `["speech"]`)
  if (
    Array.isArray(item.output_modalities) &&
    item.output_modalities.length > 0
  ) {
    const outs = item.output_modalities.map((m) => String(m).toLowerCase());
    if (!outs.includes("text")) return true;
  }

  // OpenRouter `endpoints` list (skips batch-only `["/api/v1/batches"]`)
  if (Array.isArray(item.endpoints) && item.endpoints.length > 0) {
    const eps = item.endpoints.map((e) => String(e).toLowerCase());
    const hasChat = eps.some(
      (e) =>
        e.includes("chat") || e.includes("responses") || e.includes("messages"),
    );
    if (!hasChat) return true;
  }

  // OpenRouter `architecture.modality` (e.g. `"text->image"` without text output)
  if (item.architecture && typeof item.architecture === "object") {
    const mod = (item.architecture as { modality?: unknown }).modality;
    if (typeof mod === "string" && mod.includes("->")) {
      const outSide = mod.split("->")[1]?.toLowerCase() ?? "";
      if (outSide && !outSide.includes("text")) return true;
    }
  }

  // Google native `supportedGenerationMethods`
  if (
    Array.isArray(item.supportedGenerationMethods) &&
    item.supportedGenerationMethods.length > 0
  ) {
    const methods = item.supportedGenerationMethods.map((m) => String(m));
    if (!methods.includes("generateContent")) return true;
  }

  // Requesty image generation endpoints
  if (item.supports_image_generation === true && /image/i.test(upstreamId)) {
    return true;
  }

  return false;
}

function extractContextTokens(
  item: Record<string, unknown>,
): number | undefined {
  const candidates = [
    item.context_window,
    item.context_length,
    item.max_context_length,
    item.max_input_tokens,
    item.inputTokenLimit,
  ];
  for (const c of candidates) {
    const n = typeof c === "number" ? c : Number(c);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

/**
 * Parse a provider's `/models` JSON payload into normalized chat-eligible entries,
 * filtering out metadata-blocked and non-chat entries.
 */
export function extractCatalogEntries(
  providerId: string,
  data: unknown,
  opts: ModelFilterOptions = {},
): { entries: CatalogEntry[]; rawCount: number; filteredOut: number } {
  const rawList =
    (data as { data?: unknown; models?: unknown } | null)?.data ??
    (data as { data?: unknown; models?: unknown } | null)?.models;
  if (!Array.isArray(rawList)) {
    throw new Error("invalid model catalog");
  }
  let validRaw = 0;
  let filteredOut = 0;
  const seen = new Map<string, CatalogEntry>();

  for (const m of rawList) {
    if (!m || typeof m !== "object") continue;
    const item = m as Record<string, unknown>;
    const rawId =
      typeof item.id === "string"
        ? item.id
        : typeof item.name === "string"
          ? item.name
          : "";
    let id = rawId.trim();
    if (!id) continue;
    validRaw++;
    if (providerId === "google") {
      id = id.replace(/^models\//, "");
    }
    if (isBlockedByMetadata(item, id) || isBlockedModel(id, opts)) {
      filteredOut++;
      continue;
    }
    if (!seen.has(id)) {
      seen.set(id, { id, contextTokens: extractContextTokens(item) });
    }
  }

  if (validRaw === 0) {
    throw new Error("invalid model catalog");
  }

  return {
    entries: [...seen.values()],
    rawCount: validRaw,
    filteredOut,
  };
}

/**
 * Virtual alias model id. `auto:free` fans out across every enabled
 * free-model mapping, so one model name routes through the whole free pool
 * with the normal eligibility → policy → fallback pipeline.
 */
export const AUTO_FREE_RESOURCE_ID = "llm:model:auto:free";

/**
 * Reconcile `auto:free` with current mappings without deleting unchanged
 * rows. Executable aliases share source quota/health state. Disabled source
 * mappings are excluded.
 */
export function refreshAutoFreeAlias(store: Store): number {
  const existing = store.listProviderResources(AUTO_FREE_RESOURCE_ID);
  const free = store
    .listProviderResources()
    .filter(
      (m) =>
        m.enabled &&
        m.resourceId !== AUTO_FREE_RESOURCE_ID &&
        m.capabilities.includes("llm.chat") &&
        isFreeModel(m.upstreamId),
    );
  if (free.length && !store.getResource(AUTO_FREE_RESOURCE_ID)) {
    store.upsertResource({
      id: AUTO_FREE_RESOURCE_ID,
      kind: "llm_model",
      displayName: "Auto Free (all free models)",
      capabilities: ["llm.chat", "llm.tools"],
      metadata: { alias: true },
    });
  }
  const now = new Date().toISOString();
  const keep = new Set<string>();
  for (const m of free) {
    const alias = existing.find(
      (a) => a.providerId === m.providerId && a.upstreamId === m.upstreamId,
    );
    if (
      alias &&
      alias.metadata?.aliasOf === m.id &&
      (alias.contextTokens ?? null) === (m.contextTokens ?? null) &&
      JSON.stringify(alias.capabilities) === JSON.stringify(m.capabilities)
    ) {
      keep.add(alias.id);
      continue;
    }
    const row = store.upsertProviderResource({
      id: alias?.id,
      resourceId: AUTO_FREE_RESOURCE_ID,
      providerId: m.providerId,
      upstreamId: m.upstreamId,
      capabilities: m.capabilities,
      contextTokens: m.contextTokens,
      enabled: alias?.enabled ?? true,
      metadata: { free: true, aliasOf: m.id, syncedAt: now },
    });
    keep.add(row.id);
  }
  for (const m of existing)
    if (!keep.has(m.id)) store.deleteProviderResource(m.id);
  return free.length;
}

export interface ProviderSyncDetail {
  provider: string;
  verified: boolean;
  fetched: number;
  filtered: number;
  mapped: number;
  pruned: number;
}

export interface ModelSyncSummary {
  /** mappings present after the sync */
  mapped: number;
  /** stale or blocked mappings deleted */
  pruned: number;
  /** fetched models removed by metadata/name blocklists */
  filtered: number;
  /** providers whose discovery failed with no curated fallback (untouched) */
  skipped: string[];
  /** per-provider sync breakdown */
  providers: ProviderSyncDetail[];
}

export async function syncProviderModels(opts: {
  store: Store;
  decryptSecret: (encrypted: string) => string | Promise<string>;
  fetchImpl?: typeof fetch;
  perProviderKeys?: number;
  catalog?: Record<string, string[]>;
  /** Extra per-provider headers (e.g. OpenRouter HTTP-Referer). */
  extraHeaders?: Record<string, Record<string, string>>;
  /** Optional allowlist of provider IDs to sync. */
  providers?: string[];
  /** Exclude proprietary Claude/OpenAI models (keeps open-weight `gpt-oss`). */
  skipProprietary?: boolean;
  /** Only map models matching `isFreeModel` for these providers (e.g. `["openrouter"]`). */
  freeOnlyProviders?: string[];
  /** Additional case-insensitive substrings or regexes to block by model name. */
  blockPatterns?: Array<string | RegExp>;
}): Promise<ModelSyncSummary> {
  const { store, perProviderKeys = 15, catalog = CURATED_MODELS } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const decryptFn = opts.decryptSecret;
  const providerAllow = opts.providers?.length
    ? new Set(opts.providers.map((p) => p.toLowerCase()))
    : null;
  const freeOnly = new Set(
    (opts.freeOnlyProviders ?? []).map((p) => p.toLowerCase()),
  );
  const filterOpts: ModelFilterOptions = {
    skipProprietary: opts.skipProprietary,
    blockPatterns: opts.blockPatterns,
  };
  const summary: ModelSyncSummary = {
    mapped: 0,
    pruned: 0,
    filtered: 0,
    skipped: [],
    providers: [],
  };

  const nowMs = Date.now();
  const maybeCooldown = (
    store as Store & {
      keyCooldownUntil?: (credId: string, nowMs?: number) => unknown;
    }
  ).keyCooldownUntil;

  for (const p of store.listProviders()) {
    if (!p.enabled || !p.baseUrl) continue;
    if (p.id in TOOL_PROVIDERS) continue;
    if (providerAllow && !providerAllow.has(p.id)) continue;

    // Prefer active keys without an active cooldown so providers with some
    // rate-limited/trial-capped keys (e.g. Cohere) immediately hit a live key.
    const activeCreds = store
      .listCredentials()
      .filter((c) => c.providerId === p.id && c.status === "active")
      .sort((a, b) => {
        const aCooled = maybeCooldown?.call(store, a.id, nowMs) ? 1 : 0;
        const bCooled = maybeCooldown?.call(store, b.id, nowMs) ? 1 : 0;
        return aCooled - bCooled;
      });
    if (!activeCreds.length) continue;

    let entries: CatalogEntry[] | null = null;
    let rawCount = 0;
    let filteredCount = 0;
    let verified = false;
    const providerHeaders = opts.extraHeaders?.[p.id] ?? {};

    let tried = 0;
    for (const c of activeCreds) {
      if (tried >= perProviderKeys) break;
      let secret: string;
      try {
        secret = await decryptFn(c.secretEncrypted);
      } catch {
        continue;
      }
      tried++;
      try {
        const res = await fetchImpl(`${p.baseUrl.replace(/\/$/, "")}/models`, {
          headers: { Authorization: `Bearer ${secret}`, ...providerHeaders },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) continue;
        const extracted = extractCatalogEntries(
          p.id,
          await res.json(),
          filterOpts,
        );
        entries = extracted.entries;
        rawCount = extracted.rawCount;
        filteredCount = extracted.filteredOut;
        verified = true;
        break;
      } catch {
        /* try the next key */
      }
    }

    if (!entries && catalog[p.id]) {
      rawCount = catalog[p.id]!.length;
      const kept: CatalogEntry[] = [];
      for (const id of [...new Set(catalog[p.id]!)]) {
        if (isBlockedModel(id, filterOpts)) {
          filteredCount++;
        } else {
          kept.push({ id });
        }
      }
      entries = kept;
      verified = false;
    }
    if (!entries) {
      summary.skipped.push(p.id);
      continue;
    }

    const chatEntries: CatalogEntry[] = [];
    for (const entry of entries) {
      if (freeOnly.has(p.id) && !isFreeModel(entry.id)) {
        filteredCount++;
        continue;
      }
      chatEntries.push(entry);
    }

    const previous = store.listProviderResources(undefined, p.id);
    const keep = new Set<string>();
    const syncIso = new Date().toISOString();
    let providerMapped = 0;
    let providerPruned = 0;

    for (const entry of chatEntries) {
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
          metadata: { discoveredFrom: p.id, free },
        });
      }
      const existing = previous.find(
        (m) => m.resourceId === canonical && m.upstreamId === upstreamId,
      );
      const nextContext =
        entry.contextTokens ?? existing?.contextTokens ?? null;
      const expectedDiscovered = verified ? true : undefined;
      const expectedUnverified = verified ? undefined : true;
      const unchanged =
        existing &&
        (existing.contextTokens ?? null) === nextContext &&
        Boolean(existing.metadata?.free) === free &&
        existing.metadata?.discovered === expectedDiscovered &&
        existing.metadata?.unverified === expectedUnverified &&
        JSON.stringify(existing.capabilities) ===
          JSON.stringify(["llm.chat", "llm.tools"]);

      if (unchanged) {
        keep.add(existing.id);
        summary.mapped++;
        providerMapped++;
        continue;
      }

      const nextMeta: Record<string, unknown> = {
        ...existing?.metadata,
        free,
        syncedAt: syncIso,
      };
      if (verified) {
        nextMeta.discovered = true;
        delete nextMeta.unverified;
      } else {
        nextMeta.unverified = true;
        delete nextMeta.discovered;
      }

      const pr = store.upsertProviderResource({
        id: existing?.id,
        resourceId: canonical,
        providerId: p.id,
        upstreamId,
        capabilities: ["llm.chat", "llm.tools"],
        enabled: existing?.enabled ?? true,
        contextTokens: nextContext,
        metadata: nextMeta,
      });
      keep.add(pr.id);
      summary.mapped++;
      providerMapped++;
    }

    for (const m of previous) {
      // Only live catalogs can prove removal. Tools, custom canonical
      // mappings and derived alias rows are outside this sync's ownership.
      if (
        verified &&
        m.resourceId === `llm:model:${m.upstreamId.toLowerCase()}` &&
        store.getResource(m.resourceId)?.kind === "llm_model" &&
        !keep.has(m.id)
      ) {
        store.deleteProviderResource(m.id);
        summary.pruned++;
        providerPruned++;
      }
    }

    summary.filtered += filteredCount;
    summary.providers.push({
      provider: p.id,
      verified,
      fetched: rawCount,
      filtered: filteredCount,
      mapped: providerMapped,
      pruned: providerPruned,
    });
  }

  // Rebuild the auto:free alias from the fresh mapping set, then drop
  // canonical LLM models left with no mappings (capability resources
  // like web.search are never touched).
  refreshAutoFreeAlias(store);
  for (const r of store.listResources()) {
    if (
      r.kind === "llm_model" &&
      store.listProviderResources(r.id).length === 0
    ) {
      store.deleteResource(r.id);
    }
  }

  return summary;
}
