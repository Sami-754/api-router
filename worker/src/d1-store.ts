// Request-scoped snapshot Store backed by Cloudflare D1.
//
// Why scoped snapshot + lazy decrypt + atomic write-batching:
//   - Execution requests load ONLY the target resource, candidate providers,
//     their accounts/credentials/quotas/health, and (conditionally) usage_events
//     only when candidate credentials actually have active rate/renewable quotas.
//   - Credentials are decrypted lazily on demand via a request-scoped WebCrypto
//     HKDF vault, so selecting 1 route out of 245 keys does 1 decrypt, not 245.
//   - Queued mutations flush in chunked `db.batch(...)` calls inside
//     `ctx.waitUntil(...)`, using atomic SQL updates for health/quota counters
//     to avoid lost updates across concurrent Worker isolates.
//
// Zero module-level mutable state is ever stored across requests.

import { isFreeModel } from "../../src/catalog/models.js";
import { isRateWindow, rateWindowStartMs } from "../../src/core/quota.js";
import type { CreateCredentialInput, Store } from "../../src/core/store.js";
import {
  splitSlashProviderCandidate,
  toCanonicalId,
} from "../../src/shared/model-string.js";
import { newId, nowIso } from "../../src/shared/redact.js";
import type {
  Account,
  Capability,
  Credential,
  HealthSnapshot,
  Provider,
  ProviderErrorClass,
  ProviderResource,
  QuotaWindow,
  RequestLog,
  Resource,
  Route,
  UsageEvent,
} from "../../src/shared/types.js";
import { createSecretVault, type SecretVault } from "./crypto.js";

type SqlParam = string | number | null;

interface QueuedOp {
  sql: string;
  params: SqlParam[];
}

const bool = (v: unknown) => (v ? 1 : 0);
const unbool = (v: unknown) => v === 1 || v === true;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function mapProvider(row: Record<string, unknown>): Provider {
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    baseUrl: (row.base_url as string | null) ?? null,
    enabled: unbool(row.enabled),
    priority: Number(row.priority),
    metadata: parseJson(row.metadata, undefined),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapAccount(row: Record<string, unknown>): Account {
  return {
    id: String(row.id),
    providerId: String(row.provider_id),
    displayName: (row.display_name as string | null) ?? null,
    enabled: unbool(row.enabled),
    metadata: parseJson(row.metadata, undefined),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapCredential(row: Record<string, unknown>): Credential {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    providerId: String(row.provider_id),
    label: (row.label as string | null) ?? null,
    secretEncrypted: String(row.secret_encrypted),
    status: row.status as Credential["status"],
    lastValidatedAt: (row.last_validated_at as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapResource(row: Record<string, unknown>): Resource {
  return {
    id: String(row.id),
    kind: row.kind as Resource["kind"],
    displayName: String(row.display_name),
    capabilities: parseJson<Capability[]>(row.capabilities, []),
    contextTokens:
      row.context_tokens == null ? null : Number(row.context_tokens),
    metadata: parseJson(row.metadata, undefined),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapProviderResource(row: Record<string, unknown>): ProviderResource {
  return {
    id: String(row.id),
    resourceId: String(row.resource_id),
    providerId: String(row.provider_id),
    upstreamId: String(row.upstream_id),
    capabilities: parseJson<Capability[]>(row.capabilities, []),
    contextTokens:
      row.context_tokens == null ? null : Number(row.context_tokens),
    enabled: unbool(row.enabled),
    metadata: parseJson(row.metadata, undefined),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapQuotaWindow(row: Record<string, unknown>): QuotaWindow {
  return {
    id: String(row.id),
    credentialId: String(row.credential_id),
    providerResourceId: (row.provider_resource_id as string | null) ?? null,
    metric: row.metric as QuotaWindow["metric"],
    limitValue: Number(row.limit_value),
    usedValue: Number(row.used_value),
    remainingValue:
      row.remaining_value == null ? null : Number(row.remaining_value),
    windowKind: row.window_kind as QuotaWindow["windowKind"],
    windowSeconds:
      row.window_seconds == null ? null : Number(row.window_seconds),
    windowStartedAt: (row.window_started_at as string | null) ?? null,
    resetAt: (row.reset_at as string | null) ?? null,
    hard: unbool(row.hard),
    source: row.source as QuotaWindow["source"],
    confidence: row.confidence == null ? null : Number(row.confidence),
    observedAt: String(row.observed_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapHealth(row: Record<string, unknown>): HealthSnapshot {
  return {
    credentialId: String(row.credential_id),
    providerResourceId: (row.provider_resource_id as string | null) ?? null,
    successCount: Number(row.success_count),
    failureCount: Number(row.failure_count),
    consecutiveFailures: Number(row.consecutive_failures),
    lastSuccessAt: (row.last_success_at as string | null) ?? null,
    lastFailureAt: (row.last_failure_at as string | null) ?? null,
    lastErrorClass: (row.last_error_class as ProviderErrorClass | null) ?? null,
    cooldownUntil: (row.cooldown_until as string | null) ?? null,
    latencyEmaMs:
      row.latency_ema_ms == null ? null : Number(row.latency_ema_ms),
    updatedAt: String(row.updated_at),
  };
}

function mapUsageEvent(row: Record<string, unknown>): UsageEvent {
  return {
    id: String(row.id),
    requestId: String(row.request_id),
    credentialId: String(row.credential_id),
    providerResourceId: (row.provider_resource_id as string | null) ?? null,
    metric: row.metric as UsageEvent["metric"],
    quantity: Number(row.quantity),
    observedAt: String(row.observed_at),
  };
}

export function mapRequestLogRow(row: Record<string, unknown>): RequestLog {
  return {
    id: String(row.id),
    requestedResourceId: String(row.requested_resource_id),
    requestedCapability:
      (row.requested_capability as RequestLog["requestedCapability"]) ?? null,
    providerPin: (row.provider_pin as string | null) ?? null,
    accountPin: (row.account_pin as string | null) ?? null,
    credentialPin: (row.credential_pin as string | null) ?? null,
    policy: String(row.policy),
    selectedProviderId: (row.selected_provider_id as string | null) ?? null,
    selectedAccountId: (row.selected_account_id as string | null) ?? null,
    selectedCredentialId: (row.selected_credential_id as string | null) ?? null,
    selectedUpstreamId: (row.selected_upstream_id as string | null) ?? null,
    selectionReason: (row.selection_reason as string | null) ?? null,
    attempts: Number(row.attempts),
    status: row.status as RequestLog["status"],
    errorClass: (row.error_class as RequestLog["errorClass"]) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    latencyMs: Number(row.latency_ms),
    promptTokens: row.prompt_tokens == null ? null : Number(row.prompt_tokens),
    completionTokens:
      row.completion_tokens == null ? null : Number(row.completion_tokens),
    totalTokens: row.total_tokens == null ? null : Number(row.total_tokens),
    createdAt: String(row.created_at),
  };
}

export interface D1LoadExecutionOptions {
  resourceId: string;
  logicalModel?: string;
  providerPin?: string | null;
  allowCrossProviderFallback?: boolean | null;
  usageSinceIso?: string;
  persistRequestLogs?: boolean;
}

export interface D1LoadAllOptions {
  masterKey?: string;
  decryptCredentials?: boolean;
  includeUsageSinceIso?: string;
  requestLogLimit?: number;
  persistRequestLogs?: boolean;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export class D1SnapshotStore implements Store {
  private providers = new Map<string, Provider>();
  private accounts = new Map<string, Account>();
  private credentials = new Map<string, Credential>();
  private resources = new Map<string, Resource>();
  private providerResources = new Map<string, ProviderResource>();
  private quotaWindows = new Map<string, QuotaWindow>();
  private health = new Map<string, HealthSnapshot>();
  private usageEvents: UsageEvent[] = [];
  private requestLogs: RequestLog[] = [];
  private decryptedSecrets = new Map<string, string>();
  private vault?: SecretVault;
  private ops: QueuedOp[] = [];
  private persistRequestLogs: boolean;
  /** Result of model/provider resolution performed during `loadForExecution`. */
  resolvedExecution: {
    resourceId: string | null;
    providerPin: string | null;
  } = { resourceId: null, providerPin: null };

  constructor(opts: { persistRequestLogs?: boolean; masterKey?: string } = {}) {
    this.persistRequestLogs = opts.persistRequestLogs ?? true;
    if (opts.masterKey) {
      this.vault = createSecretVault(opts.masterKey);
    }
  }

  private healthKey(credentialId: string, providerResourceId?: string | null) {
    return `${credentialId}\u0000${providerResourceId ?? ""}`;
  }

  /** Lazy async secret decryptor passed to `Router` / `syncProviderModels`. */
  decryptSecret = async (secretEncrypted: string): Promise<string> => {
    const cached = this.decryptedSecrets.get(secretEncrypted);
    if (cached !== undefined) return cached;
    if (!this.vault) {
      throw new Error("secret vault not initialized for this request");
    }
    const plaintext = await this.vault.decrypt(secretEncrypted);
    this.decryptedSecrets.set(secretEncrypted, plaintext);
    return plaintext;
  };

  tryGetDecryptedSecret(secretEncrypted: string): string | undefined {
    return this.decryptedSecrets.get(secretEncrypted);
  }

  cacheDecryptedSecret(secretEncrypted: string, plaintext: string): void {
    this.decryptedSecrets.set(secretEncrypted, plaintext);
  }

  private enqueue(sql: string, params: SqlParam[] = []): void {
    this.ops.push({ sql, params });
  }

  pendingWriteCount(): number {
    return this.ops.length;
  }

  /** Flush all queued mutations to D1 in chunked `db.batch(...)` calls. */
  async flush(db: D1Database): Promise<number> {
    if (this.ops.length === 0) return 0;
    const toRun = this.ops.splice(0, this.ops.length);
    const CHUNK = 100;
    for (let i = 0; i < toRun.length; i += CHUNK) {
      const slice = toRun.slice(i, i + CHUNK);
      await db.batch(slice.map((op) => db.prepare(op.sql).bind(...op.params)));
    }
    return toRun.length;
  }

  /** Flush inside `ctx.waitUntil(...)` with structured error logging on failure. */
  flushQuietly(db: D1Database, requestId?: string): Promise<void> {
    return this.flush(db)
      .then(() => undefined)
      .catch((err) => {
        console.error(
          JSON.stringify({
            event: "d1.flush_error",
            requestId: requestId ?? null,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
  }

  /**
   * Scoped execution loader for `/v1/*` and `/api/admin/simulate`.
   * Only reads rows belonging to candidate providers, skips `usage_events`
   * entirely when no candidate credential has live/renewable rate windows,
   * and decrypts credentials lazily on demand instead of upfront.
   */
  static async loadForExecution(
    db: D1Database,
    masterKey: string | undefined,
    opts: D1LoadExecutionOptions,
  ): Promise<D1SnapshotStore> {
    const store = new D1SnapshotStore({
      persistRequestLogs: opts.persistRequestLogs ?? true,
      masterKey,
    });

    // Batch 1: target resource, its provider_resources, providers (small table),
    // optional upstream_id fallback lookup, and optional `provider/<model-id>`
    // slash-prefix provider match.
    const stmts1: D1PreparedStatement[] = [
      db.prepare("SELECT * FROM resources WHERE id = ?").bind(opts.resourceId),
      db
        .prepare("SELECT * FROM provider_resources WHERE resource_id = ?")
        .bind(opts.resourceId),
      db.prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC"),
    ];
    let fallbackIdx = -1;
    let slashIdx = -1;
    const slashCandidate = opts.logicalModel
      ? splitSlashProviderCandidate(opts.logicalModel)
      : null;
    if (opts.logicalModel) {
      let lookupSql =
        "SELECT resource_id FROM provider_resources WHERE LOWER(upstream_id) = ?";
      const lookupParams: SqlParam[] = [opts.logicalModel.toLowerCase()];
      if (opts.providerPin) {
        lookupSql += " AND provider_id = ?";
        lookupParams.push(opts.providerPin.toLowerCase());
      }
      lookupSql += " ORDER BY enabled DESC LIMIT 1";
      fallbackIdx = stmts1.length;
      stmts1.push(db.prepare(lookupSql).bind(...lookupParams));

      if (
        slashCandidate &&
        (!opts.providerPin ||
          opts.providerPin.toLowerCase() === slashCandidate.provider)
      ) {
        slashIdx = stmts1.length;
        stmts1.push(
          db
            .prepare(
              `SELECT resource_id, provider_id FROM provider_resources
               WHERE provider_id = ?
                 AND resource_id != 'llm:model:auto:free'
                 AND (LOWER(upstream_id) = ? OR LOWER(upstream_id) = ? OR resource_id = ?)
               ORDER BY enabled DESC,
                 CASE WHEN LOWER(upstream_id) = ? THEN 0 WHEN LOWER(upstream_id) = ? THEN 1 ELSE 2 END
               LIMIT 1`,
            )
            .bind(
              slashCandidate.provider,
              slashCandidate.model.toLowerCase(),
              opts.logicalModel.toLowerCase(),
              toCanonicalId(slashCandidate.model),
              slashCandidate.model.toLowerCase(),
              opts.logicalModel.toLowerCase(),
            ),
        );
      }
    }

    const res1 = await db.batch<Record<string, unknown>>(stmts1);
    for (const row of res1[0]?.results ?? []) {
      const r = mapResource(row);
      store.resources.set(r.id, r);
    }
    for (const row of res1[1]?.results ?? []) {
      const pr = mapProviderResource(row);
      store.providerResources.set(pr.id, pr);
    }
    for (const row of res1[2]?.results ?? []) {
      const p = mapProvider(row);
      store.providers.set(p.id, p);
    }

    let effectiveResourceId: string | null = store.resources.has(
      opts.resourceId,
    )
      ? opts.resourceId
      : null;
    let effectivePin: string | null = opts.providerPin?.toLowerCase() ?? null;

    // Prefer `provider/<model-id>` match when the prefix is a registered provider
    // that actually maps the requested model (e.g. `groq/openai/gpt-oss-20b` or `openrouter/free`).
    const slashRow = slashIdx >= 0 ? res1[slashIdx]?.results?.[0] : undefined;
    if (slashRow && slashCandidate) {
      const matchedResourceId = String(slashRow.resource_id);
      effectivePin = effectivePin ?? slashCandidate.provider;
      effectiveResourceId = matchedResourceId;
      if (!store.resources.has(matchedResourceId)) {
        const [resRow, prRows] = await db.batch<Record<string, unknown>>([
          db
            .prepare("SELECT * FROM resources WHERE id = ?")
            .bind(matchedResourceId),
          db
            .prepare("SELECT * FROM provider_resources WHERE resource_id = ?")
            .bind(matchedResourceId),
        ]);
        for (const row of resRow?.results ?? []) {
          const r = mapResource(row);
          store.resources.set(r.id, r);
        }
        for (const row of prRows?.results ?? []) {
          const pr = mapProviderResource(row);
          store.providerResources.set(pr.id, pr);
        }
      }
    } else if (
      store.resources.size === 0 &&
      fallbackIdx >= 0 &&
      res1[fallbackIdx]?.results?.length
    ) {
      // Fallback upstream_id resolution when canonical id wasn't found directly.
      const fallbackId = String(res1[fallbackIdx]!.results![0]!.resource_id);
      effectiveResourceId = fallbackId;
      const [resRow, prRows] = await db.batch<Record<string, unknown>>([
        db.prepare("SELECT * FROM resources WHERE id = ?").bind(fallbackId),
        db
          .prepare("SELECT * FROM provider_resources WHERE resource_id = ?")
          .bind(fallbackId),
      ]);
      for (const row of resRow?.results ?? []) {
        const r = mapResource(row);
        store.resources.set(r.id, r);
      }
      for (const row of prRows?.results ?? []) {
        const pr = mapProviderResource(row);
        store.providerResources.set(pr.id, pr);
      }
    }

    store.resolvedExecution = {
      resourceId: effectiveResourceId,
      providerPin: effectivePin,
    };

    // Resolve aliasOf source provider_resources (e.g. llm:model:auto:free).
    const aliasSourceIds = new Set<string>();
    for (const pr of store.providerResources.values()) {
      const aliasOf = pr.metadata?.aliasOf;
      if (
        typeof aliasOf === "string" &&
        !store.providerResources.has(aliasOf)
      ) {
        aliasSourceIds.add(aliasOf);
      }
    }
    if (aliasSourceIds.size > 0) {
      const aliasStmts: D1PreparedStatement[] = [];
      for (const slice of chunkArray([...aliasSourceIds], 80)) {
        const placeholders = slice.map(() => "?").join(",");
        aliasStmts.push(
          db
            .prepare(
              `SELECT * FROM provider_resources WHERE id IN (${placeholders})`,
            )
            .bind(...slice),
        );
      }
      const aliasRes = await db.batch<Record<string, unknown>>(aliasStmts);
      for (const r of aliasRes) {
        for (const row of r.results ?? []) {
          const pr = mapProviderResource(row);
          store.providerResources.set(pr.id, pr);
        }
      }
    }

    // Determine exact candidate provider IDs for scoped loading.
    const allResourceProviders = new Set<string>();
    for (const pr of store.providerResources.values()) {
      allResourceProviders.add(pr.providerId);
    }
    const candidateProviders =
      effectivePin &&
      !opts.allowCrossProviderFallback &&
      allResourceProviders.has(effectivePin)
        ? [effectivePin]
        : [...allResourceProviders];

    if (candidateProviders.length === 0) {
      return store;
    }

    // Batch 2: fetch accounts, credentials, quota_windows, health_snapshots
    // ONLY for candidateProviders (typically 1-2 providers instead of all 12).
    const stmts2: D1PreparedStatement[] = [];
    const sliceKinds: Array<"accounts" | "credentials" | "quotas" | "health"> =
      [];
    for (const slice of chunkArray(candidateProviders, 80)) {
      const placeholders = slice.map(() => "?").join(",");
      stmts2.push(
        db
          .prepare(
            `SELECT * FROM accounts WHERE provider_id IN (${placeholders}) ORDER BY id`,
          )
          .bind(...slice),
      );
      sliceKinds.push("accounts");

      stmts2.push(
        db
          .prepare(
            `SELECT * FROM credentials WHERE provider_id IN (${placeholders}) ORDER BY id`,
          )
          .bind(...slice),
      );
      sliceKinds.push("credentials");

      stmts2.push(
        db
          .prepare(
            `SELECT q.* FROM quota_windows q INNER JOIN credentials c ON q.credential_id = c.id WHERE c.provider_id IN (${placeholders}) ORDER BY q.reset_at ASC`,
          )
          .bind(...slice),
      );
      sliceKinds.push("quotas");

      stmts2.push(
        db
          .prepare(
            `SELECT h.* FROM health_snapshots h INNER JOIN credentials c ON h.credential_id = c.id WHERE c.provider_id IN (${placeholders})`,
          )
          .bind(...slice),
      );
      sliceKinds.push("health");
    }

    const res2 = await db.batch<Record<string, unknown>>(stmts2);
    for (let i = 0; i < res2.length; i++) {
      const rows = res2[i]?.results ?? [];
      const kind = sliceKinds[i];
      if (kind === "accounts") {
        for (const row of rows) {
          const a = mapAccount(row);
          store.accounts.set(a.id, a);
        }
      } else if (kind === "credentials") {
        for (const row of rows) {
          const c = mapCredential(row);
          store.credentials.set(c.id, c);
        }
      } else if (kind === "quotas") {
        for (const row of rows) {
          const q = mapQuotaWindow(row);
          store.quotaWindows.set(q.id, q);
        }
      } else if (kind === "health") {
        for (const row of rows) {
          const h = mapHealth(row);
          store.health.set(
            store.healthKey(h.credentialId, h.providerResourceId),
            h,
          );
        }
      }
    }

    // Batch 3 (conditional): load usage_events ONLY for credentials that
    // actually have live rate windows or overdue renewable configured windows.
    const nowMs = Date.now();
    const usageCredIds = new Set<string>();
    let earliestSinceMs: number | null = opts.usageSinceIso
      ? Date.parse(opts.usageSinceIso)
      : null;

    for (const w of store.quotaWindows.values()) {
      if (isRateWindow(w)) {
        const startMs = rateWindowStartMs(w, nowMs);
        if (startMs != null) {
          usageCredIds.add(w.credentialId);
          earliestSinceMs =
            earliestSinceMs == null
              ? startMs
              : Math.min(earliestSinceMs, startMs);
        }
      } else if (
        w.source === "configured" &&
        w.windowKind.startsWith("calendar_") &&
        w.resetAt
      ) {
        const resetMs = Date.parse(w.resetAt);
        if (Number.isFinite(resetMs) && resetMs <= nowMs) {
          usageCredIds.add(w.credentialId);
          const fallbackStart = nowMs - 32 * 86_400_000;
          earliestSinceMs =
            earliestSinceMs == null
              ? fallbackStart
              : Math.min(earliestSinceMs, fallbackStart);
        }
      }
    }

    if (usageCredIds.size > 0 && earliestSinceMs != null) {
      const sinceIso = new Date(earliestSinceMs).toISOString();
      const usageStmts: D1PreparedStatement[] = [];
      for (const slice of chunkArray([...usageCredIds], 75)) {
        const placeholders = slice.map(() => "?").join(",");
        usageStmts.push(
          db
            .prepare(
              `SELECT * FROM usage_events WHERE credential_id IN (${placeholders}) AND observed_at >= ?`,
            )
            .bind(...slice, sinceIso),
        );
      }
      const usageRes = await db.batch<Record<string, unknown>>(usageStmts);
      for (const r of usageRes) {
        for (const row of r.results ?? []) {
          store.usageEvents.push(mapUsageEvent(row));
        }
      }
    }

    return store;
  }

  /** Full loader for admin / catalog endpoints (`/api/admin/*`). */
  static async loadAll(
    db: D1Database,
    opts: D1LoadAllOptions = {},
  ): Promise<D1SnapshotStore> {
    const store = new D1SnapshotStore({
      persistRequestLogs: opts.persistRequestLogs ?? true,
      masterKey: opts.masterKey,
    });
    const stmts: D1PreparedStatement[] = [
      db.prepare("SELECT * FROM providers ORDER BY priority ASC, id ASC"),
      db.prepare("SELECT * FROM accounts ORDER BY id"),
      db.prepare("SELECT * FROM credentials ORDER BY id"),
      db.prepare("SELECT * FROM resources ORDER BY id"),
      db.prepare(
        "SELECT * FROM provider_resources ORDER BY resource_id, provider_id, upstream_id",
      ),
      db.prepare("SELECT * FROM quota_windows ORDER BY reset_at ASC"),
      db.prepare("SELECT * FROM health_snapshots"),
    ];
    if (opts.includeUsageSinceIso) {
      stmts.push(
        db
          .prepare("SELECT * FROM usage_events WHERE observed_at >= ?")
          .bind(opts.includeUsageSinceIso),
      );
    }
    if (opts.requestLogLimit && opts.requestLogLimit > 0) {
      stmts.push(
        db
          .prepare(
            "SELECT * FROM request_logs ORDER BY created_at DESC LIMIT ?",
          )
          .bind(opts.requestLogLimit),
      );
    }

    const res = await db.batch<Record<string, unknown>>(stmts);
    for (const row of res[0]?.results ?? []) {
      const p = mapProvider(row);
      store.providers.set(p.id, p);
    }
    for (const row of res[1]?.results ?? []) {
      const a = mapAccount(row);
      store.accounts.set(a.id, a);
    }
    for (const row of res[2]?.results ?? []) {
      const c = mapCredential(row);
      store.credentials.set(c.id, c);
    }
    for (const row of res[3]?.results ?? []) {
      const r = mapResource(row);
      store.resources.set(r.id, r);
    }
    for (const row of res[4]?.results ?? []) {
      const pr = mapProviderResource(row);
      store.providerResources.set(pr.id, pr);
    }
    for (const row of res[5]?.results ?? []) {
      const q = mapQuotaWindow(row);
      store.quotaWindows.set(q.id, q);
    }
    for (const row of res[6]?.results ?? []) {
      const h = mapHealth(row);
      store.health.set(
        store.healthKey(h.credentialId, h.providerResourceId),
        h,
      );
    }
    let idx = 7;
    if (opts.includeUsageSinceIso) {
      for (const row of res[idx++]?.results ?? []) {
        store.usageEvents.push(mapUsageEvent(row));
      }
    }
    if (opts.requestLogLimit && opts.requestLogLimit > 0) {
      for (const row of res[idx++]?.results ?? []) {
        store.requestLogs.push(mapRequestLogRow(row));
      }
    }

    if (opts.decryptCredentials && store.vault) {
      const vault = store.vault;
      await Promise.all(
        [...store.credentials.values()].map(async (c) => {
          try {
            const pt = await vault.decrypt(c.secretEncrypted);
            store.decryptedSecrets.set(c.secretEncrypted, pt);
          } catch {
            /* keep unreadable ciphertext safely skipped */
          }
        }),
      );
    }

    return store;
  }

  // ---------- providers ----------
  upsertProvider(p: Omit<Provider, "createdAt" | "updatedAt">): Provider {
    const id = p.id.toLowerCase();
    const now = nowIso();
    const existing = this.providers.get(id);
    const next: Provider = {
      id,
      displayName: p.displayName,
      baseUrl: p.baseUrl ?? null,
      enabled: p.enabled,
      priority: p.priority,
      metadata: p.metadata,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.providers.set(id, next);
    this.enqueue(
      `INSERT INTO providers (id, display_name, base_url, enabled, priority, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name, base_url=excluded.base_url, enabled=excluded.enabled, priority=excluded.priority, metadata=excluded.metadata, updated_at=excluded.updated_at`,
      [
        next.id,
        next.displayName,
        next.baseUrl ?? null,
        bool(next.enabled),
        next.priority,
        next.metadata ? JSON.stringify(next.metadata) : null,
        next.createdAt,
        next.updatedAt,
      ],
    );
    return next;
  }

  getProvider(id: string): Provider | undefined {
    return this.providers.get(id.toLowerCase());
  }

  listProviders(): Provider[] {
    return [...this.providers.values()].sort(
      (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
    );
  }

  deleteProvider(id: string): void {
    const pid = id.toLowerCase();
    this.providers.delete(pid);
    for (const [aid, a] of this.accounts) {
      if (a.providerId === pid) this.accounts.delete(aid);
    }
    for (const [cid, c] of this.credentials) {
      if (c.providerId === pid) this.credentials.delete(cid);
    }
    for (const [prId, pr] of this.providerResources) {
      if (pr.providerId === pid) this.providerResources.delete(prId);
    }
    this.enqueue("DELETE FROM providers WHERE id = ?", [pid]);
  }

  // ---------- accounts ----------
  upsertAccount(a: Omit<Account, "createdAt" | "updatedAt">): Account {
    const providerId = a.providerId.toLowerCase();
    const existing = this.accounts.get(a.id);
    if (existing && existing.providerId !== providerId) {
      throw new Error(
        "an existing account cannot be moved to a different provider",
      );
    }
    const now = nowIso();
    const next: Account = {
      id: a.id,
      providerId,
      displayName: a.displayName ?? null,
      enabled: a.enabled,
      metadata: a.metadata,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.accounts.set(next.id, next);
    this.enqueue(
      `INSERT INTO accounts (id, provider_id, display_name, enabled, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id, display_name=excluded.display_name, enabled=excluded.enabled, metadata=excluded.metadata, updated_at=excluded.updated_at`,
      [
        next.id,
        next.providerId,
        next.displayName ?? null,
        bool(next.enabled),
        next.metadata ? JSON.stringify(next.metadata) : null,
        next.createdAt,
        next.updatedAt,
      ],
    );
    return next;
  }

  getAccount(id: string): Account | undefined {
    return this.accounts.get(id);
  }

  listAccounts(providerId?: string): Account[] {
    const pid = providerId?.toLowerCase();
    return [...this.accounts.values()]
      .filter((a) => !pid || a.providerId === pid)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  deleteAccount(id: string): void {
    this.accounts.delete(id);
    for (const [cid, c] of this.credentials) {
      if (c.accountId === id) this.credentials.delete(cid);
    }
    this.enqueue("DELETE FROM accounts WHERE id = ?", [id]);
  }

  // ---------- credentials ----------
  createCredential(input: CreateCredentialInput): Credential {
    const account = this.accounts.get(input.accountId);
    if (!account) throw new Error(`unknown account: ${input.accountId}`);
    const now = nowIso();
    const id = input.id ?? newId("cred");
    const cred: Credential = {
      id,
      accountId: account.id,
      providerId: account.providerId,
      label: input.label ?? null,
      secretEncrypted: input.secretEncrypted,
      status: input.status ?? "active",
      lastValidatedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.credentials.set(id, cred);
    this.enqueue(
      `INSERT INTO credentials (id, account_id, provider_id, label, secret_encrypted, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cred.id,
        cred.accountId,
        cred.providerId,
        cred.label ?? null,
        cred.secretEncrypted,
        cred.status,
        cred.createdAt,
        cred.updatedAt,
      ],
    );
    return cred;
  }

  getCredential(id: string): Credential | undefined {
    return this.credentials.get(id);
  }

  listCredentials(accountId?: string): Credential[] {
    return [...this.credentials.values()]
      .filter((c) => !accountId || c.accountId === accountId)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  updateCredentialStatus(id: string, status: Credential["status"]): void {
    const existing = this.credentials.get(id);
    const now = nowIso();
    if (existing) {
      this.credentials.set(id, { ...existing, status, updatedAt: now });
    }
    this.enqueue(
      "UPDATE credentials SET status = ?, updated_at = ? WHERE id = ?",
      [status, now, id],
    );
  }

  updateCredentialLabel(id: string, label: string | null): void {
    const existing = this.credentials.get(id);
    const now = nowIso();
    if (existing) {
      this.credentials.set(id, { ...existing, label, updatedAt: now });
    }
    this.enqueue(
      "UPDATE credentials SET label = ?, updated_at = ? WHERE id = ?",
      [label, now, id],
    );
  }

  markCredentialValidated(id: string, ok: boolean): void {
    const existing = this.credentials.get(id);
    const now = nowIso();
    const nextStatus = ok ? "active" : "invalid";
    if (existing) {
      this.credentials.set(id, {
        ...existing,
        status: existing.status === "disabled" ? "disabled" : nextStatus,
        lastValidatedAt: now,
        updatedAt: now,
      });
    }
    this.enqueue(
      "UPDATE credentials SET status = CASE WHEN status = 'disabled' THEN status ELSE ? END, last_validated_at = ?, updated_at = ? WHERE id = ?",
      [nextStatus, now, now, id],
    );
  }

  deleteCredential(id: string): void {
    this.credentials.delete(id);
    for (const [qid, q] of this.quotaWindows) {
      if (q.credentialId === id) this.quotaWindows.delete(qid);
    }
    for (const [hk, h] of this.health) {
      if (h.credentialId === id) this.health.delete(hk);
    }
    this.enqueue("DELETE FROM credentials WHERE id = ?", [id]);
  }

  // ---------- resources ----------
  upsertResource(r: Omit<Resource, "createdAt" | "updatedAt">): Resource {
    const now = nowIso();
    const existing = this.resources.get(r.id);
    const next: Resource = {
      id: r.id,
      kind: r.kind,
      displayName: r.displayName,
      capabilities: r.capabilities ?? [],
      contextTokens: r.contextTokens ?? null,
      metadata: r.metadata,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.resources.set(next.id, next);
    this.enqueue(
      `INSERT INTO resources (id, kind, display_name, capabilities, context_tokens, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, display_name=excluded.display_name, capabilities=excluded.capabilities, context_tokens=excluded.context_tokens, metadata=excluded.metadata, updated_at=excluded.updated_at`,
      [
        next.id,
        next.kind,
        next.displayName,
        JSON.stringify(next.capabilities),
        next.contextTokens ?? null,
        next.metadata ? JSON.stringify(next.metadata) : null,
        next.createdAt,
        next.updatedAt,
      ],
    );
    return next;
  }

  getResource(id: string): Resource | undefined {
    return this.resources.get(id);
  }

  resolveResourceByModel(
    logicalModel: string,
    providerPin?: string | null,
  ): Resource | undefined {
    const canonicalId = `llm:model:${logicalModel.toLowerCase()}`;
    const direct = this.resources.get(canonicalId);
    if (direct) return direct;
    const needle = logicalModel.toLowerCase();
    const pin = providerPin?.toLowerCase();
    const match = [...this.providerResources.values()]
      .filter(
        (pr) =>
          pr.upstreamId.toLowerCase() === needle &&
          (!pin || pr.providerId === pin),
      )
      .sort((a, b) => Number(b.enabled) - Number(a.enabled))[0];
    return match ? this.resources.get(match.resourceId) : undefined;
  }

  listResources(): Resource[] {
    return [...this.resources.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
  }

  deleteResource(id: string): void {
    this.resources.delete(id);
    for (const [prId, pr] of this.providerResources) {
      if (pr.resourceId === id) this.providerResources.delete(prId);
    }
    this.enqueue("DELETE FROM resources WHERE id = ?", [id]);
  }

  // ---------- provider resources ----------
  upsertProviderResource(
    r: Omit<ProviderResource, "createdAt" | "updatedAt" | "id"> & {
      id?: string;
    },
  ): ProviderResource {
    const now = nowIso();
    const id =
      r.id ??
      `${r.resourceId}::${r.providerId}::${r.upstreamId}`
        .toLowerCase()
        .replace(/[^a-z0-9:_\-./]+/g, "-");
    const existing = this.providerResources.get(id);
    const next: ProviderResource = {
      id,
      resourceId: r.resourceId,
      providerId: r.providerId.toLowerCase(),
      upstreamId: r.upstreamId,
      capabilities: r.capabilities ?? [],
      contextTokens: r.contextTokens ?? null,
      enabled: r.enabled,
      metadata: r.metadata,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.providerResources.set(id, next);
    this.enqueue(
      `INSERT INTO provider_resources (id, resource_id, provider_id, upstream_id, capabilities, context_tokens, enabled, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET resource_id=excluded.resource_id, provider_id=excluded.provider_id, upstream_id=excluded.upstream_id, capabilities=excluded.capabilities, context_tokens=excluded.context_tokens, enabled=excluded.enabled, metadata=excluded.metadata, updated_at=excluded.updated_at`,
      [
        next.id,
        next.resourceId,
        next.providerId,
        next.upstreamId,
        JSON.stringify(next.capabilities),
        next.contextTokens ?? null,
        bool(next.enabled),
        next.metadata ? JSON.stringify(next.metadata) : null,
        next.createdAt,
        next.updatedAt,
      ],
    );
    return next;
  }

  getProviderResource(id: string): ProviderResource | undefined {
    return this.providerResources.get(id);
  }

  listProviderResources(
    resourceId?: string,
    providerId?: string,
  ): ProviderResource[] {
    const pid = providerId?.toLowerCase();
    return [...this.providerResources.values()]
      .filter(
        (pr) =>
          (!resourceId || pr.resourceId === resourceId) &&
          (!pid || pr.providerId === pid),
      )
      .sort(
        (a, b) =>
          a.resourceId.localeCompare(b.resourceId) ||
          a.providerId.localeCompare(b.providerId) ||
          a.upstreamId.localeCompare(b.upstreamId),
      );
  }

  setProviderResourceEnabled(id: string, enabled: boolean): void {
    const existing = this.providerResources.get(id);
    const now = nowIso();
    if (existing) {
      this.providerResources.set(id, { ...existing, enabled, updatedAt: now });
    }
    this.enqueue(
      "UPDATE provider_resources SET enabled = ?, updated_at = ? WHERE id = ?",
      [bool(enabled), now, id],
    );
  }

  deleteProviderResource(id: string): void {
    this.providerResources.delete(id);
    this.enqueue("DELETE FROM provider_resources WHERE id = ?", [id]);
  }

  expandRoutes(resourceId: string, capability?: Capability): Route[] {
    const prs = this.listProviderResources(resourceId);
    const accountsByProvider = new Map<string, Account[]>();
    for (const a of this.listAccounts()) {
      const list = accountsByProvider.get(a.providerId) ?? [];
      list.push(a);
      accountsByProvider.set(a.providerId, list);
    }
    const credsByAccount = new Map<string, Credential[]>();
    for (const c of this.listCredentials()) {
      const list = credsByAccount.get(c.accountId) ?? [];
      list.push(c);
      credsByAccount.set(c.accountId, list);
    }
    const out: Route[] = [];
    for (const pr of prs) {
      const aliasOf = pr.metadata?.aliasOf;
      const source =
        typeof aliasOf === "string" ? this.providerResources.get(aliasOf) : pr;
      const validSource =
        source &&
        source.providerId === pr.providerId &&
        source.upstreamId === pr.upstreamId;
      const capabilities = validSource ? source.capabilities : [];
      if (capability && !capabilities.includes(capability)) continue;
      const provider = this.providers.get(pr.providerId);
      if (!provider) continue;
      const meta = (validSource ? source.metadata : pr.metadata) ?? {};
      const isFree = meta.free === true || isFreeModel(pr.upstreamId);
      const costPer1M =
        typeof meta.costPer1M === "number" ? meta.costPer1M : null;
      for (const account of accountsByProvider.get(pr.providerId) ?? []) {
        for (const cred of credsByAccount.get(account.id) ?? []) {
          out.push({
            routeId: `${pr.providerId}:${account.id}:${cred.id}:${pr.id}`,
            providerId: pr.providerId,
            accountId: account.id,
            credentialId: cred.id,
            providerResourceId: validSource ? source.id : pr.id,
            resourceId: pr.resourceId,
            upstreamId: pr.upstreamId,
            capabilities,
            providerEnabled: provider.enabled,
            accountEnabled: account.enabled,
            credentialStatus: cred.status,
            providerResourceEnabled:
              pr.enabled && Boolean(validSource && source.enabled),
            providerPriority: provider.priority,
            isFree,
            costPer1M,
          });
        }
      }
    }
    return out;
  }

  // ---------- quotas ----------
  upsertQuotaWindow(
    q: Omit<QuotaWindow, "id" | "createdAt" | "updatedAt" | "observedAt"> & {
      id?: string;
      observedAt?: string;
    },
  ): QuotaWindow {
    const now = nowIso();
    const id = q.id ?? newId("quota");
    const existing = this.quotaWindows.get(id);
    const next: QuotaWindow = {
      id,
      credentialId: q.credentialId,
      providerResourceId: q.providerResourceId ?? null,
      metric: q.metric,
      limitValue: q.limitValue,
      usedValue: q.usedValue,
      remainingValue: q.remainingValue ?? null,
      windowKind: q.windowKind,
      windowSeconds: q.windowSeconds ?? null,
      windowStartedAt: q.windowStartedAt ?? null,
      resetAt: q.resetAt ?? null,
      hard: q.hard,
      source: q.source,
      confidence: q.confidence ?? null,
      observedAt: q.observedAt ?? now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.quotaWindows.set(id, next);
    this.enqueue(
      `INSERT INTO quota_windows (id, credential_id, provider_resource_id, metric, limit_value, used_value, remaining_value, window_kind, window_seconds, window_started_at, reset_at, hard, source, confidence, observed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET credential_id=excluded.credential_id, provider_resource_id=excluded.provider_resource_id, metric=excluded.metric, limit_value=excluded.limit_value, used_value=excluded.used_value, remaining_value=excluded.remaining_value, window_kind=excluded.window_kind, window_seconds=excluded.window_seconds, window_started_at=excluded.window_started_at, reset_at=excluded.reset_at, hard=excluded.hard, source=excluded.source, confidence=excluded.confidence, observed_at=excluded.observed_at, updated_at=excluded.updated_at`,
      [
        next.id,
        next.credentialId,
        next.providerResourceId ?? null,
        next.metric,
        next.limitValue,
        next.usedValue,
        next.remainingValue ?? null,
        next.windowKind,
        next.windowSeconds ?? null,
        next.windowStartedAt ?? null,
        next.resetAt ?? null,
        bool(next.hard),
        next.source,
        next.confidence ?? null,
        next.observedAt,
        next.createdAt,
        next.updatedAt,
      ],
    );
    return next;
  }

  listQuotaWindows(credentialId?: string): QuotaWindow[] {
    return [...this.quotaWindows.values()]
      .filter((w) => !credentialId || w.credentialId === credentialId)
      .sort((a, b) => (a.resetAt ?? "").localeCompare(b.resetAt ?? ""));
  }

  listQuotaWindowsForCredentials(credentialIds: string[]): QuotaWindow[] {
    const set = new Set(credentialIds);
    return [...this.quotaWindows.values()]
      .filter((w) => set.has(w.credentialId))
      .sort((a, b) => (a.resetAt ?? "").localeCompare(b.resetAt ?? ""));
  }

  deleteQuotaWindow(id: string): void {
    this.quotaWindows.delete(id);
    this.enqueue("DELETE FROM quota_windows WHERE id = ?", [id]);
  }

  recordQuotaObservation(
    q: Omit<QuotaWindow, "id" | "createdAt" | "updatedAt" | "observedAt"> & {
      id?: string;
      observedAt?: string;
    },
  ): QuotaWindow {
    return this.upsertQuotaWindow(q);
  }

  incrementQuotaUsage(
    credentialId: string,
    metric: QuotaWindow["metric"],
    quantity: number,
    providerResourceId?: string,
  ): void {
    const now = nowIso();
    let matched = false;
    for (const [id, w] of this.quotaWindows) {
      if (w.credentialId !== credentialId || w.metric !== metric) continue;
      if (w.source === "response_headers") continue;
      if (
        providerResourceId &&
        w.providerResourceId != null &&
        w.providerResourceId !== providerResourceId
      ) {
        continue;
      }
      matched = true;
      this.quotaWindows.set(id, {
        ...w,
        usedValue: w.usedValue + quantity,
        remainingValue:
          w.remainingValue == null
            ? null
            : Math.max(0, w.remainingValue - quantity),
        observedAt: now,
        updatedAt: now,
      });
    }
    if (!matched) return;
    const scope = providerResourceId
      ? " AND (provider_resource_id IS NULL OR provider_resource_id = ?)"
      : "";
    this.enqueue(
      `UPDATE quota_windows SET used_value = used_value + ?, remaining_value = CASE WHEN remaining_value IS NULL THEN NULL ELSE MAX(0, remaining_value - ?) END, observed_at = ?, updated_at = ? WHERE credential_id = ? AND metric = ? AND source != 'response_headers'${scope}`,
      [
        quantity,
        quantity,
        now,
        now,
        credentialId,
        metric,
        ...(providerResourceId ? [providerResourceId] : []),
      ],
    );
  }

  // ---------- health ----------
  getHealth(
    credentialId: string,
    providerResourceId?: string | null,
  ): HealthSnapshot | undefined {
    return this.health.get(this.healthKey(credentialId, providerResourceId));
  }

  listHealthForCredentials(credentialIds: string[]): HealthSnapshot[] {
    const set = new Set(credentialIds);
    return [...this.health.values()].filter((h) => set.has(h.credentialId));
  }

  keyCooldownUntil(
    credentialId: string,
    nowMs = Date.now(),
  ): { until: string; errorClass: ProviderErrorClass } | undefined {
    let best: { until: string; errorClass: ProviderErrorClass } | undefined;
    for (const row of this.health.values()) {
      if (row.credentialId !== credentialId || !row.cooldownUntil) continue;
      if (
        row.lastErrorClass !== "rate_limit" &&
        row.lastErrorClass !== "quota_exhausted" &&
        row.lastErrorClass !== "auth"
      ) {
        continue;
      }
      const untilMs = Date.parse(row.cooldownUntil);
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
      if (!best || row.cooldownUntil > best.until) {
        best = { until: row.cooldownUntil, errorClass: row.lastErrorClass };
      }
    }
    return best;
  }

  private enqueueNullHealthReplace(next: HealthSnapshot): void {
    // SQLite NULL != NULL in composite PKs, so replace explicitly.
    this.enqueue(
      "DELETE FROM health_snapshots WHERE credential_id = ? AND provider_resource_id IS NULL",
      [next.credentialId],
    );
    this.enqueue(
      `INSERT INTO health_snapshots (credential_id, provider_resource_id, success_count, failure_count, consecutive_failures, last_success_at, last_failure_at, last_error_class, cooldown_until, latency_ema_ms, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        next.credentialId,
        next.successCount,
        next.failureCount,
        next.consecutiveFailures,
        next.lastSuccessAt ?? null,
        next.lastFailureAt ?? null,
        next.lastErrorClass ?? null,
        next.cooldownUntil ?? null,
        next.latencyEmaMs ?? null,
        next.updatedAt,
      ],
    );
  }

  recordSuccess(
    credentialId: string,
    providerResourceId: string | null,
    latencyMs: number,
  ): void {
    const now = nowIso();
    const existing = this.getHealth(credentialId, providerResourceId);
    const ema =
      existing?.latencyEmaMs == null
        ? latencyMs
        : existing.latencyEmaMs * 0.8 + latencyMs * 0.2;
    const next: HealthSnapshot = {
      credentialId,
      providerResourceId,
      successCount: (existing?.successCount ?? 0) + 1,
      failureCount: existing?.failureCount ?? 0,
      consecutiveFailures: 0,
      lastSuccessAt: now,
      lastFailureAt: existing?.lastFailureAt ?? null,
      lastErrorClass: existing?.lastErrorClass ?? null,
      cooldownUntil: null,
      latencyEmaMs: ema,
      updatedAt: now,
    };
    this.health.set(this.healthKey(credentialId, providerResourceId), next);
    if (providerResourceId == null) {
      this.enqueueNullHealthReplace(next);
      return;
    }
    // Atomic SQL update avoids losing concurrent isolate increments or wiping
    // out a fresher 429 cooldown written by another isolate.
    this.enqueue(
      `INSERT INTO health_snapshots (credential_id, provider_resource_id, success_count, failure_count, consecutive_failures, last_success_at, last_failure_at, last_error_class, cooldown_until, latency_ema_ms, updated_at)
       VALUES (?, ?, 1, 0, 0, ?, NULL, NULL, NULL, ?, ?)
       ON CONFLICT(credential_id, provider_resource_id) DO UPDATE SET
         success_count = health_snapshots.success_count + 1,
         consecutive_failures = 0,
         last_success_at = excluded.last_success_at,
         cooldown_until = CASE
           WHEN health_snapshots.last_failure_at IS NOT NULL AND health_snapshots.last_failure_at > excluded.last_success_at
           THEN health_snapshots.cooldown_until
           ELSE NULL
         END,
         latency_ema_ms = CASE
           WHEN health_snapshots.latency_ema_ms IS NULL THEN excluded.latency_ema_ms
           ELSE health_snapshots.latency_ema_ms * 0.8 + excluded.latency_ema_ms * 0.2
         END,
         updated_at = excluded.updated_at`,
      [credentialId, providerResourceId, now, latencyMs, now],
    );
  }

  recordFailure(
    credentialId: string,
    providerResourceId: string | null,
    errorClass: ProviderErrorClass,
    cooldownMs = 0,
  ): void {
    const now = nowIso();
    const nowMs = Date.now();
    const existing = this.getHealth(credentialId, providerResourceId);
    const prevConsec = existing?.consecutiveFailures ?? 0;
    const outageBackoff = 30_000 * Math.pow(2, Math.min(prevConsec, 4));
    const defaultCooldown =
      errorClass === "rate_limit"
        ? 60_000
        : errorClass === "quota_exhausted"
          ? 5 * 60_000
          : errorClass === "auth"
            ? 10 * 60_000
            : errorClass === "provider_unavailable" ||
                errorClass === "timeout" ||
                errorClass === "network"
              ? outageBackoff
              : 0;
    const requestedUntil = cooldownMs > 0 ? nowMs + cooldownMs : 0;
    const existingUntil = existing?.cooldownUntil
      ? Date.parse(existing.cooldownUntil)
      : 0;
    const activeExisting =
      Number.isFinite(existingUntil) && existingUntil > nowMs
        ? existingUntil
        : 0;
    const freshUntil = defaultCooldown > 0 ? nowMs + defaultCooldown : 0;
    // Honor an explicit Retry-After / caller cooldown when supplied; otherwise
    // apply the default/backoff floor while never shortening an active cooldown.
    const untilMs =
      requestedUntil > 0
        ? Math.max(requestedUntil, activeExisting)
        : Math.max(activeExisting, freshUntil);
    const effectiveCooldown =
      untilMs > nowMs ? new Date(untilMs).toISOString() : null;
    const next: HealthSnapshot = {
      credentialId,
      providerResourceId,
      successCount: existing?.successCount ?? 0,
      failureCount: (existing?.failureCount ?? 0) + 1,
      consecutiveFailures: prevConsec + 1,
      lastSuccessAt: existing?.lastSuccessAt ?? null,
      lastFailureAt: now,
      lastErrorClass: errorClass,
      cooldownUntil: effectiveCooldown,
      latencyEmaMs: existing?.latencyEmaMs ?? null,
      updatedAt: now,
    };
    this.health.set(this.healthKey(credentialId, providerResourceId), next);
    if (providerResourceId == null) {
      this.enqueueNullHealthReplace(next);
      return;
    }
    this.enqueue(
      `INSERT INTO health_snapshots (credential_id, provider_resource_id, success_count, failure_count, consecutive_failures, last_success_at, last_failure_at, last_error_class, cooldown_until, latency_ema_ms, updated_at)
       VALUES (?, ?, 0, 1, 1, NULL, ?, ?, ?, NULL, ?)
       ON CONFLICT(credential_id, provider_resource_id) DO UPDATE SET
         failure_count = health_snapshots.failure_count + 1,
         consecutive_failures = health_snapshots.consecutive_failures + 1,
         last_failure_at = excluded.last_failure_at,
         last_error_class = excluded.last_error_class,
         cooldown_until = CASE
           WHEN health_snapshots.cooldown_until IS NOT NULL
             AND (excluded.cooldown_until IS NULL OR health_snapshots.cooldown_until > excluded.cooldown_until)
           THEN health_snapshots.cooldown_until
           ELSE excluded.cooldown_until
         END,
         updated_at = excluded.updated_at`,
      [
        credentialId,
        providerResourceId,
        now,
        errorClass,
        effectiveCooldown,
        now,
      ],
    );
  }

  clearCooldown(
    credentialId: string,
    providerResourceId?: string | null,
  ): void {
    const now = nowIso();
    for (const [k, h] of this.health) {
      if (h.credentialId !== credentialId) continue;
      if (
        providerResourceId !== undefined &&
        providerResourceId !== null &&
        h.providerResourceId !== providerResourceId
      ) {
        continue;
      }
      this.health.set(k, {
        ...h,
        cooldownUntil: null,
        consecutiveFailures: 0,
        updatedAt: now,
      });
    }
    if (providerResourceId) {
      this.enqueue(
        "UPDATE health_snapshots SET cooldown_until = NULL, consecutive_failures = 0, updated_at = ? WHERE credential_id = ? AND provider_resource_id = ?",
        [now, credentialId, providerResourceId],
      );
    } else {
      this.enqueue(
        "UPDATE health_snapshots SET cooldown_until = NULL, consecutive_failures = 0, updated_at = ? WHERE credential_id = ?",
        [now, credentialId],
      );
    }
  }

  // ---------- usage + logs ----------
  sumUsage(
    credentialId: string,
    metric: UsageEvent["metric"],
    sinceIso: string,
    providerResourceId?: string,
  ): number {
    let total = 0;
    for (const ev of this.usageEvents) {
      if (ev.credentialId !== credentialId || ev.metric !== metric) continue;
      if (ev.observedAt < sinceIso) continue;
      if (
        providerResourceId &&
        ev.providerResourceId != null &&
        ev.providerResourceId !== providerResourceId
      ) {
        continue;
      }
      total += ev.quantity;
    }
    return total;
  }

  recordUsage(
    e: Omit<UsageEvent, "id" | "observedAt"> & { observedAt?: string },
  ): UsageEvent {
    const row: UsageEvent = {
      id: newId("use"),
      requestId: e.requestId,
      credentialId: e.credentialId,
      providerResourceId: e.providerResourceId ?? null,
      metric: e.metric,
      quantity: e.quantity,
      observedAt: e.observedAt ?? nowIso(),
    };
    this.usageEvents.push(row);
    this.enqueue(
      "INSERT INTO usage_events (id, request_id, credential_id, provider_resource_id, metric, quantity, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        row.id,
        row.requestId,
        row.credentialId,
        row.providerResourceId ?? null,
        row.metric,
        row.quantity,
        row.observedAt,
      ],
    );
    return row;
  }

  appendRequestLog(l: Omit<RequestLog, "createdAt">): RequestLog {
    const row: RequestLog = { ...l, createdAt: nowIso() };
    this.requestLogs.unshift(row);
    if (this.persistRequestLogs) {
      this.enqueue(
        `INSERT INTO request_logs (id, requested_resource_id, requested_capability, provider_pin, account_pin, credential_pin, policy, selected_provider_id, selected_account_id, selected_credential_id, selected_upstream_id, selection_reason, attempts, status, error_class, error_message, latency_ms, prompt_tokens, completion_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.requestedResourceId,
          row.requestedCapability ?? null,
          row.providerPin ?? null,
          row.accountPin ?? null,
          row.credentialPin ?? null,
          row.policy,
          row.selectedProviderId ?? null,
          row.selectedAccountId ?? null,
          row.selectedCredentialId ?? null,
          row.selectedUpstreamId ?? null,
          row.selectionReason ?? null,
          row.attempts,
          row.status,
          row.errorClass ?? null,
          row.errorMessage ?? null,
          row.latencyMs,
          row.promptTokens ?? null,
          row.completionTokens ?? null,
          row.totalTokens ?? null,
          row.createdAt,
        ],
      );
    }
    return row;
  }

  listRequestLogs(limit = 100): RequestLog[] {
    return this.requestLogs.slice(0, limit);
  }

  getRequestLog(id: string): RequestLog | undefined {
    return this.requestLogs.find((r) => r.id === id);
  }
}
