import { decryptSecretAsync } from "../shared/crypto.js";
import { newId, redactSecrets } from "../shared/redact.js";
import type {
  Capability,
  ProviderErrorClass,
  QuotaWindow,
  Route,
  RoutingHint,
  RoutingPolicyName,
} from "../shared/types.js";
import type {
  AdapterContext,
  NormalizedRequest,
  NormalizedResponse,
  ProviderError,
  QuotaSnapshot,
  ResolvedRoute,
  StreamChunk,
} from "../provider-sdk/types.js";
import type { ProviderRegistry } from "../provider-sdk/registry.js";
import { POLICIES, scoreRoute } from "./policies.js";
import { quotaViewForRoute, rateChecksFor } from "./quota.js";
import { estimateTokensFromChars } from "../shared/tokens.js";
import type { Store } from "./store.js";

export interface RouterOptions {
  store: Store;
  registry: ProviderRegistry;
  defaultPolicy?: RoutingPolicyName;
  maxAttempts?: number;
  /** Total execution budget across fallback attempts, including response-body reads. */
  timeoutMs?: number;
  /**
   * Optional per-attempt timeout cap when fallback candidates remain, so a
   * single hung upstream cannot consume the whole router budget.
   */
  perAttemptTimeoutMs?: number;
  /**
   * When true (stateless edge runtimes like Cloudflare Workers), break ties
   * among equally-fresh untouched keys with a crypto-random offset so bursts
   * do not thundering-herd key #1.
   */
  statelessRotation?: boolean;
  fetchImpl?: typeof fetch;
  /** Resolve provider base URL: provider record baseUrl or adapter default. */
  defaultBaseUrls?: Record<string, string>;
  /** Lazy secret decryptor (sync or async, e.g. WebCrypto on Workers). */
  decryptSecret?: (encrypted: string) => string | Promise<string>;
}

export interface EligibilityResult {
  eligible: ScoredCandidate[];
  filtered: Array<{ route: Route; reason: string }>;
}

export interface ScoredCandidate {
  route: Route;
  score: number;
  reason: string;
  details: Record<string, number | string | null>;
}

export interface ExecuteOptions {
  requestId?: string;
  resourceId: string;
  capability: Capability;
  hint?: RoutingHint;
  normalized: NormalizedRequest;
  /** Max tokens requested (for context-limit eligibility). */
  requestedTokens?: number | null;
}

export interface ExecuteOutcome {
  requestId: string;
  response: NormalizedResponse;
  route: ResolvedRoute;
  attempts: number;
  policy: RoutingPolicyName;
  selectionReason: string;
}

export interface StreamOutcome {
  requestId: string;
  /** First chunk already received — the route is committed, no more fallback. */
  stream: AsyncIterable<StreamChunk>;
  route: ResolvedRoute;
  attempts: number;
  policy: RoutingPolicyName;
  selectionReason: string;
  /** Called by the server when the stream finishes or aborts (accounting). */
  finish: (info: {
    fullText: string;
    usage: StreamChunk["usage"];
    aborted: boolean;
    /** True when the client disconnected (does not penalize upstream health). */
    clientAborted?: boolean;
    error?: string;
  }) => void;
  /** Immediately cancels the upstream stream reader when the client disconnects. */
  cancel?: () => void;
}

export class RouterError extends Error {
  statusCode: number;
  code: string;
  errorClass: ProviderErrorClass;
  retryable = false;
  attempts: number;
  constructor(
    message: string,
    opts: {
      statusCode?: number;
      code?: string;
      errorClass?: ProviderErrorClass;
      attempts?: number;
    } = {},
  ) {
    super(message);
    this.statusCode = opts.statusCode ?? 500;
    this.code = opts.code ?? "router_error";
    this.errorClass = opts.errorClass ?? "unknown";
    this.attempts = opts.attempts ?? 0;
  }
}

/** Provider/model-specific request incompatibilities: skip other keys of the
 * same (providerId, upstreamId), but still fail over to OTHER providers/models. */
const SKIP_UPSTREAM_FAILOVER: ReadonlySet<ProviderErrorClass> = new Set([
  "unsupported",
  "context_limit",
]);

/** Outage classes where another provider/model should be tried immediately
 * instead of walking 30+ keys of the same failing upstream. */
const UPSTREAM_OUTAGE_CLASSES: ReadonlySet<ProviderErrorClass> = new Set([
  "provider_unavailable",
  "timeout",
  "network",
]);

const MAX_OUTAGE_RETRIES_PER_UPSTREAM = 2;

function upstreamKeyOf(
  route: Pick<Route, "providerId" | "upstreamId">,
): string {
  return `${route.providerId}\u0000${route.upstreamId}`;
}

function cryptoRandomInt(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! % maxExclusive;
}

export class Router {
  private store: Store;
  private registry: ProviderRegistry;
  private defaultPolicy: RoutingPolicyName;
  private maxAttempts: number;
  private timeoutMs: number;
  private perAttemptTimeoutMs?: number;
  private statelessRotation: boolean;
  private fetchImpl?: typeof fetch;
  private defaultBaseUrls: Record<string, string>;
  private decryptFn: (encrypted: string) => string | Promise<string>;
  /** Next start slot for equal-scored credentials of each provider. */
  private keyCursor = new Map<string, number>();

  constructor(opts: RouterOptions) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.defaultPolicy = opts.defaultPolicy ?? "auto";
    // Large enough to walk a real key pool (Mistral has 35 keys in production).
    this.maxAttempts = opts.maxAttempts ?? 64;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.perAttemptTimeoutMs = opts.perAttemptTimeoutMs;
    this.statelessRotation = opts.statelessRotation ?? false;
    this.fetchImpl = opts.fetchImpl;
    this.defaultBaseUrls = opts.defaultBaseUrls ?? {};
    this.decryptFn =
      opts.decryptSecret ??
      ((encrypted) =>
        decryptSecretAsync(
          encrypted,
          (
            globalThis as unknown as {
              process?: { env?: Record<string, string | undefined> };
            }
          ).process?.env?.MASTER_KEY ?? "",
        ));
  }

  resolvePolicy(hint?: RoutingHint): RoutingPolicyName {
    const p = (
      hint?.policy ?? this.defaultPolicy
    ).toLowerCase() as RoutingPolicyName;
    return (POLICIES as string[]).includes(p) ? p : "auto";
  }

  setDefaultPolicy(policy: RoutingPolicyName): void {
    this.defaultPolicy = policy;
  }

  getDefaultPolicy(): RoutingPolicyName {
    return this.defaultPolicy;
  }

  /** Check hard eligibility for a single route (never mixed with preference scoring). */
  private checkRouteEligibility(
    route: Route,
    resourceId: string,
    capability: Capability,
    hint: RoutingHint | undefined,
    requestedTokens: number | null | undefined,
    nowMs: number,
  ):
    | {
        ok: true;
        qv: ReturnType<typeof quotaViewForRoute>;
        health: ReturnType<Store["getHealth"]>;
      }
    | { ok: false; reason: string } {
    const providerPin = hint?.provider?.toLowerCase() ?? null;
    const accountPin = hint?.account ?? null;
    const credentialPin = hint?.credential ?? null;
    const allowCross = hint?.allowCrossProviderFallback ?? false;

    if (providerPin && route.providerId !== providerPin && !allowCross) {
      return { ok: false, reason: `pinned to provider ${providerPin}` };
    }
    if (accountPin && route.accountId !== accountPin) {
      return { ok: false, reason: `pinned to account ${accountPin}` };
    }
    if (credentialPin && route.credentialId !== credentialPin) {
      return { ok: false, reason: `pinned to credential` };
    }
    if (!route.providerEnabled) {
      return { ok: false, reason: "provider disabled" };
    }
    if (!route.accountEnabled) {
      return { ok: false, reason: "account disabled" };
    }
    if (route.credentialStatus !== "active") {
      return { ok: false, reason: `credential ${route.credentialStatus}` };
    }
    if (!route.providerResourceEnabled) {
      return { ok: false, reason: "provider resource disabled" };
    }
    if (!route.capabilities.includes(capability)) {
      return { ok: false, reason: `capability ${capability} unsupported` };
    }
    const adapter = this.registry.get(route.providerId);
    if (!adapter) {
      return {
        ok: false,
        reason: `no adapter for provider ${route.providerId}`,
      };
    }
    if (!adapter.capabilities().some((c) => c.capability === capability)) {
      return {
        ok: false,
        reason: `adapter capability ${capability} unsupported`,
      };
    }
    if (requestedTokens != null) {
      const pr = this.store.getProviderResource(route.providerResourceId);
      const ctx =
        pr?.contextTokens ?? this.store.getResource(resourceId)?.contextTokens;
      if (ctx != null && requestedTokens > ctx) {
        return {
          ok: false,
          reason: `request needs ~${requestedTokens} tokens, route allows ${ctx}`,
        };
      }
    }
    // Whole-key cooldown (rate_limit, quota_exhausted, auth).
    const keyCooldown = this.store.keyCooldownUntil(route.credentialId, nowMs);
    if (keyCooldown) {
      return {
        ok: false,
        reason: `key cooldown until ${keyCooldown.until} (${keyCooldown.errorClass})`,
      };
    }
    // Per-model cooldown (upstream 5xx, timeout, network, 404).
    const health = this.store.getHealth(
      route.credentialId,
      route.providerResourceId,
    );
    if (health?.cooldownUntil && Date.parse(health.cooldownUntil) > nowMs) {
      return {
        ok: false,
        reason: `cooldown until ${health.cooldownUntil} (${health.lastErrorClass ?? "error"})`,
      };
    }
    // Hard static / response-header quota exhaustion.
    const qv = quotaViewForRoute(this.store, route, nowMs);
    if (qv.exhausted) {
      return {
        ok: false,
        reason: `quota exhausted: ${qv.exhaustedReasons.join("; ")}`,
      };
    }
    // Live rate windows (per minute/hour/day): enforced from usage_events.
    const blown = rateChecksFor(
      this.store,
      route.credentialId,
      route.providerResourceId,
      nowMs,
    ).filter((c) => c.remaining <= 0);
    if (blown.length > 0) {
      return {
        ok: false,
        reason: `rate limit: ${blown.map((c) => `${c.window.metric} ${c.used}/${c.window.limitValue} per ${c.window.windowKind}`).join("; ")}`,
      };
    }

    return { ok: true, qv, health };
  }

  /** Phase 1+2: expand candidates, then apply hard eligibility filters and score. */
  candidates(
    resourceId: string,
    capability: Capability,
    hint?: RoutingHint,
    requestedTokens?: number | null,
    nowMs = Date.now(),
    onlyRouteId?: string,
  ): EligibilityResult {
    const routes = this.store
      .expandRoutes(resourceId, capability)
      .filter((route) => !onlyRouteId || route.routeId === onlyRouteId);
    const eligible: ScoredCandidate[] = [];
    const filtered: Array<{ route: Route; reason: string }> = [];
    const policy = this.resolvePolicy(hint);

    const passed: Array<{
      route: Route;
      qv: ReturnType<typeof quotaViewForRoute>;
      health: ReturnType<Store["getHealth"]>;
    }> = [];

    for (const route of routes) {
      const check = this.checkRouteEligibility(
        route,
        resourceId,
        capability,
        hint,
        requestedTokens,
        nowMs,
      );
      if (!check.ok) {
        filtered.push({ route, reason: check.reason });
        continue;
      }
      passed.push({ route, qv: check.qv, health: check.health });
    }

    // Compute provider+upstream latency baseline across healthy candidates so
    // untouched keys on a fast provider aren't scored slower than warm keys.
    const latAgg = new Map<string, { sum: number; count: number }>();
    for (const p of passed) {
      const ema = p.health?.latencyEmaMs;
      if (ema == null) continue;
      const key = upstreamKeyOf(p.route);
      const entry = latAgg.get(key) ?? { sum: 0, count: 0 };
      entry.sum += ema;
      entry.count += 1;
      latAgg.set(key, entry);
    }

    for (const { route, qv, health } of passed) {
      const agg = latAgg.get(upstreamKeyOf(route));
      const providerLatencyEmaMs = agg ? agg.sum / agg.count : null;
      const { score, reason, details } = scoreRoute(policy, {
        route,
        quotas: qv.windows,
        health: health ?? undefined,
        providerLatencyEmaMs,
        estimatedCost: hint?.estimatedCost ?? null,
        nowMs,
      });
      eligible.push({ route, score, reason, details });
    }

    eligible.sort((a, b) => b.score - a.score);
    return { eligible, filtered };
  }

  /** Effective timeout for a single attempt (caps early attempts when fallbacks exist). */
  private attemptTimeoutMs(
    started: number,
    hasFallbacksRemaining: boolean,
  ): number {
    const remainingMs = Math.max(1, this.timeoutMs - (Date.now() - started));
    if (!hasFallbacksRemaining) return remainingMs;
    const cap =
      this.perAttemptTimeoutMs ??
      (this.timeoutMs >= 30_000 ? Math.min(20_000, this.timeoutMs) : undefined);
    return cap ? Math.max(1, Math.min(remainingMs, cap)) : remainingMs;
  }

  /** Phase 4–6: execute best route, fallback on retryable failures, account everything. */
  async execute(opts: ExecuteOptions): Promise<ExecuteOutcome> {
    const requestId = opts.requestId ?? newId("req");
    const policy = this.resolvePolicy(opts.hint);
    const started = Date.now();
    const credentialPinned = Boolean(opts.hint?.credential);
    const providerPin = opts.hint?.provider?.toLowerCase() ?? null;
    const allowCross = opts.hint?.allowCrossProviderFallback ?? false;

    const { eligible, filtered } = this.candidates(
      opts.resourceId,
      opts.capability,
      opts.hint,
      opts.requestedTokens ?? null,
    );

    if (eligible.length === 0) {
      throw this.noRouteError(
        opts,
        providerPin,
        filtered,
        requestId,
        started,
        policy,
      );
    }

    const queue = this.orderAttempts(eligible, providerPin, policy);
    const budget = credentialPinned
      ? 1
      : Math.min(queue.length, this.maxAttempts);
    let attempts = 0;
    let lastError: RouterError | null = null;
    const tried = new Set<string>();
    const skippedUpstreams = new Set<string>();
    const outageCounts = new Map<string, number>();

    while (queue.length > 0 && attempts < budget) {
      const remainingMs = this.timeoutMs - (Date.now() - started);
      if (remainingMs <= 0) {
        lastError = new RouterError("router execution time budget exhausted", {
          statusCode: 504,
          code: "router_timeout",
          errorClass: "timeout",
          attempts,
        });
        break;
      }
      const candidate = queue.shift()!;
      const uKey = upstreamKeyOf(candidate.route);
      if (tried.has(candidate.route.routeId)) continue;
      if (skippedUpstreams.has(uKey)) continue;
      if ((outageCounts.get(uKey) ?? 0) >= MAX_OUTAGE_RETRIES_PER_UPSTREAM) {
        continue;
      }
      if (
        !this.checkRouteEligibility(
          candidate.route,
          opts.resourceId,
          opts.capability,
          opts.hint,
          opts.requestedTokens,
          Date.now(),
        ).ok
      ) {
        continue;
      }
      if (
        providerPin &&
        !allowCross &&
        candidate.route.providerId !== providerPin
      ) {
        continue;
      }
      tried.add(candidate.route.routeId);
      attempts += 1;

      const resolved = await this.resolveRoute(candidate.route);
      const adapter = this.registry.require(resolved.providerId);
      const hasMoreCandidates =
        attempts < budget &&
        queue.some((c) => !skippedUpstreams.has(upstreamKeyOf(c.route)));
      const ctx: AdapterContext = {
        requestId,
        baseUrl: resolved.effectiveBaseUrl,
        timeoutMs: this.attemptTimeoutMs(started, hasMoreCandidates),
        deadlineAt: started + this.timeoutMs,
        fetchImpl: this.fetchImpl,
      };
      const opStart = Date.now();
      try {
        const response = await adapter.execute(opts.normalized, resolved, ctx);
        const latencyMs = Date.now() - opStart;
        this.store.recordSuccess(
          resolved.credentialId,
          resolved.providerResourceId,
          latencyMs,
        );
        if (response.kind === "llm.chat" && response.body.quotaSnapshots) {
          this.recordObservedQuotas(
            resolved.credentialId,
            response.body.quotaSnapshots,
          );
        }
        this.accountUsage(requestId, resolved, response);

        const usage = extractUsage(response);
        this.store.appendRequestLog({
          id: `${requestId}:attempt${attempts}`,
          requestedResourceId: opts.resourceId,
          requestedCapability: opts.capability,
          providerPin: opts.hint?.provider ?? null,
          accountPin: opts.hint?.account ?? null,
          credentialPin: opts.hint?.credential ?? null,
          policy,
          selectedProviderId: resolved.providerId,
          selectedAccountId: resolved.accountId,
          selectedCredentialId: resolved.credentialId,
          selectedUpstreamId: resolved.upstreamId,
          selectionReason: candidate.reason,
          attempts,
          status: "success",
          latencyMs: Date.now() - started,
          promptTokens: usage?.promptTokens ?? null,
          completionTokens: usage?.completionTokens ?? null,
          totalTokens: usage?.totalTokens ?? null,
        });

        return {
          requestId,
          response,
          route: resolved,
          attempts,
          policy,
          selectionReason: candidate.reason,
        };
      } catch (err) {
        const rawError = adapter.classifyError(err);
        const classified = {
          ...rawError,
          message: redactSecrets(rawError.message, [resolved.credentialSecret]),
        };
        this.noteAttemptFailure(
          resolved.credentialId,
          resolved.providerResourceId,
          classified,
        );

        lastError = new RouterError(classified.message, {
          statusCode: mapToHttpStatus(classified.errorClass),
          code: `upstream_${classified.errorClass}`,
          errorClass: classified.errorClass,
          attempts,
        });
        this.logAttemptFailure(
          requestId,
          opts,
          policy,
          candidate,
          resolved,
          attempts,
          classified.errorClass,
          classified.message,
          started,
        );

        if (
          this.handleFailoverDecision(
            classified,
            credentialPinned,
            uKey,
            queue,
            skippedUpstreams,
            outageCounts,
          )
        ) {
          break;
        }
      }
    }

    const message = lastError?.message ?? "all routes failed";
    throw new RouterError(message, {
      statusCode: lastError?.statusCode ?? 502,
      code: "all_routes_failed",
      errorClass: lastError?.errorClass ?? "unknown",
      attempts,
    });
  }

  /**
   * Streaming execution. Routes are tried in ranked order UNTIL the first
   * chunk arrives; the route is then committed for the life of the stream
   * (no cross-provider retry after commit — the client already has headers).
   * Accounting runs via finish(), which the server must always call.
   */
  async executeStream(opts: ExecuteOptions): Promise<StreamOutcome> {
    const requestId = opts.requestId ?? newId("req");
    const policy = this.resolvePolicy(opts.hint);
    const started = Date.now();
    const credentialPinned = Boolean(opts.hint?.credential);
    const providerPin = opts.hint?.provider?.toLowerCase() ?? null;
    const allowCross = opts.hint?.allowCrossProviderFallback ?? false;

    const { eligible, filtered } = this.candidates(
      opts.resourceId,
      opts.capability,
      opts.hint,
      opts.requestedTokens ?? null,
    );
    if (eligible.length === 0) {
      throw this.noRouteError(
        opts,
        providerPin,
        filtered,
        requestId,
        started,
        policy,
      );
    }

    const queue = this.orderAttempts(eligible, providerPin, policy);
    const budget = credentialPinned
      ? 1
      : Math.min(queue.length, this.maxAttempts);
    const tried = new Set<string>();
    const skippedUpstreams = new Set<string>();
    const outageCounts = new Map<string, number>();
    let attempts = 0;
    let lastError: RouterError | null = null;

    while (queue.length > 0 && attempts < budget) {
      const remainingMs = this.timeoutMs - (Date.now() - started);
      if (remainingMs <= 0) {
        lastError = new RouterError("router execution time budget exhausted", {
          statusCode: 504,
          code: "router_timeout",
          errorClass: "timeout",
          attempts,
        });
        break;
      }
      const candidate = queue.shift()!;
      const uKey = upstreamKeyOf(candidate.route);
      if (tried.has(candidate.route.routeId)) continue;
      if (skippedUpstreams.has(uKey)) continue;
      if ((outageCounts.get(uKey) ?? 0) >= MAX_OUTAGE_RETRIES_PER_UPSTREAM) {
        continue;
      }
      if (
        !this.checkRouteEligibility(
          candidate.route,
          opts.resourceId,
          opts.capability,
          opts.hint,
          opts.requestedTokens,
          Date.now(),
        ).ok
      ) {
        continue;
      }
      if (
        providerPin &&
        !allowCross &&
        candidate.route.providerId !== providerPin
      ) {
        continue;
      }
      tried.add(candidate.route.routeId);
      attempts += 1;

      const resolved = await this.resolveRoute(candidate.route);
      const adapter = this.registry.require(resolved.providerId);
      if (!adapter.executeStream) {
        lastError = new RouterError(
          `provider ${resolved.providerId} does not support streaming`,
          {
            statusCode: 400,
            code: "streaming_unsupported",
            errorClass: "unsupported",
            attempts,
          },
        );
        this.logAttemptFailure(
          requestId,
          opts,
          policy,
          candidate,
          resolved,
          attempts,
          "unsupported",
          lastError.message,
          started,
        );
        skippedUpstreams.add(uKey);
        continue;
      }
      const ctx: AdapterContext = {
        requestId,
        baseUrl: resolved.effectiveBaseUrl,
        timeoutMs: Math.max(1, this.timeoutMs - (Date.now() - started)),
        deadlineAt: started + this.timeoutMs,
        fetchImpl: this.fetchImpl,
      };
      const opStart = Date.now();
      try {
        const iter = adapter
          .executeStream(opts.normalized, resolved, ctx)
          [Symbol.asyncIterator]();
        // First chunk commits the route. Failure before it → next route.
        const first = await iter.next();
        if (first.done)
          throw Object.assign(
            new Error("upstream closed stream without chunks"),
            {
              providerError: {
                errorClass: "provider_unavailable",
                message: "empty upstream stream",
                retryable: true,
              } satisfies ProviderError,
            },
          );
        const firstChunk = first.value;
        if (firstChunk.quotaSnapshots) {
          this.recordObservedQuotas(
            resolved.credentialId,
            firstChunk.quotaSnapshots,
          );
        }
        const rest: AsyncIterable<StreamChunk> = {
          [Symbol.asyncIterator]: async function* () {
            yield firstChunk;
            yield* { [Symbol.asyncIterator]: () => iter };
          },
        };
        const candidateReason = candidate.reason;
        const finish = (info: {
          fullText: string;
          usage: StreamChunk["usage"];
          aborted: boolean;
          clientAborted?: boolean;
          error?: string;
        }) => {
          const latencyMs = Date.now() - opStart;
          if (info.clientAborted) {
            // Client disconnected — do not penalize a healthy upstream key.
          } else if (info.aborted || info.error) {
            this.store.recordFailure(
              resolved.credentialId,
              resolved.providerResourceId,
              "provider_unavailable",
            );
          } else {
            this.store.recordSuccess(
              resolved.credentialId,
              resolved.providerResourceId,
              latencyMs,
            );
          }
          const promptEst = estimateTokensOf(opts.normalized);
          const completionEst = Math.max(
            1,
            Math.ceil(info.fullText.length / 4),
          );
          const usage = info.usage ?? {
            promptTokens: promptEst,
            completionTokens: completionEst,
            totalTokens: promptEst + completionEst,
          };
          try {
            const record = (
              metric: QuotaWindow["metric"],
              quantity: number,
            ) => {
              this.store.recordUsage({
                requestId,
                credentialId: resolved.credentialId,
                providerResourceId: resolved.providerResourceId,
                metric,
                quantity,
              });
              this.store.incrementQuotaUsage(
                resolved.credentialId,
                metric,
                quantity,
                resolved.providerResourceId,
              );
            };
            record("requests", 1);
            record("total_tokens", usage.totalTokens);
            record("input_tokens", usage.promptTokens);
            record("output_tokens", usage.completionTokens);
          } catch {
            /* accounting never breaks the path */
          }
          const failed = Boolean(
            info.aborted || info.clientAborted || info.error,
          );
          this.store.appendRequestLog({
            id: `${requestId}:stream`,
            requestedResourceId: opts.resourceId,
            requestedCapability: opts.capability,
            providerPin: opts.hint?.provider ?? null,
            accountPin: opts.hint?.account ?? null,
            credentialPin: opts.hint?.credential ?? null,
            policy,
            selectedProviderId: resolved.providerId,
            selectedAccountId: resolved.accountId,
            selectedCredentialId: resolved.credentialId,
            selectedUpstreamId: resolved.upstreamId,
            selectionReason: candidateReason,
            attempts,
            status: failed ? "error" : "success",
            errorClass: info.clientAborted
              ? "network"
              : failed
                ? "provider_unavailable"
                : null,
            errorMessage: info.error
              ? redactSecrets(info.error, [resolved.credentialSecret])
              : info.clientAborted
                ? "client disconnected"
                : null,
            latencyMs: Date.now() - started,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
          });
        };
        const cancel = () => {
          void iter.return?.();
        };
        return {
          requestId,
          stream: rest,
          route: resolved,
          attempts,
          policy,
          selectionReason: candidateReason,
          finish,
          cancel,
        };
      } catch (err) {
        const rawError = adapter.classifyError(err);
        const classified = {
          ...rawError,
          message: redactSecrets(rawError.message, [resolved.credentialSecret]),
        };
        this.noteAttemptFailure(
          resolved.credentialId,
          resolved.providerResourceId,
          classified,
        );
        lastError = new RouterError(classified.message, {
          statusCode: mapToHttpStatus(classified.errorClass),
          code: `upstream_${classified.errorClass}`,
          errorClass: classified.errorClass,
          attempts,
        });
        this.logAttemptFailure(
          requestId,
          opts,
          policy,
          candidate,
          resolved,
          attempts,
          classified.errorClass,
          classified.message,
          started,
        );
        if (
          this.handleFailoverDecision(
            classified,
            credentialPinned,
            uKey,
            queue,
            skippedUpstreams,
            outageCounts,
          )
        ) {
          break;
        }
      }
    }
    throw (
      lastError ??
      this.noRouteError(opts, providerPin, filtered, requestId, started, policy)
    );
  }

  /**
   * Decide whether failover should stop (`true`) or continue (`false`),
   * updating `skippedUpstreams`, `outageCounts`, and demoting failing upstreams
   * behind alternative providers/models when an outage occurs.
   */
  private handleFailoverDecision(
    classified: ProviderError,
    credentialPinned: boolean,
    uKey: string,
    queue: ScoredCandidate[],
    skippedUpstreams: Set<string>,
    outageCounts: Map<string, number>,
  ): boolean {
    if (credentialPinned) return true;

    // Client-side malformed request: stop immediately (no retry spray).
    if (classified.errorClass === "bad_request") return true;

    // Model missing (404) or context overflow on this upstream: skip remaining
    // keys for this exact (provider, upstreamId), but keep failing over to
    // OTHER providers or other models in an alias pool like `auto:free`.
    if (SKIP_UPSTREAM_FAILOVER.has(classified.errorClass)) {
      skippedUpstreams.add(uKey);
      const hasAlternativeUpstream = queue.some(
        (c) => !skippedUpstreams.has(upstreamKeyOf(c.route)),
      );
      return !hasAlternativeUpstream;
    }

    // Non-retryable non-auth errors (e.g. HTTP 418) stop immediately.
    if (!classified.retryable && classified.errorClass !== "auth") return true;

    // Provider/model outages (5xx, timeout, network): demote remaining keys of
    // the same (provider, upstreamId) behind alternative providers/models so
    // failover jumps immediately instead of walking 30+ keys of a dead upstream.
    if (UPSTREAM_OUTAGE_CLASSES.has(classified.errorClass)) {
      outageCounts.set(uKey, (outageCounts.get(uKey) ?? 0) + 1);
      const others: ScoredCandidate[] = [];
      const same: ScoredCandidate[] = [];
      for (const c of queue) {
        if (upstreamKeyOf(c.route) === uKey) same.push(c);
        else others.push(c);
      }
      if (others.length > 0 && same.length > 0) {
        queue.length = 0;
        queue.push(...others, ...same);
      }
    }

    return false;
  }

  private noRouteError(
    opts: ExecuteOptions,
    providerPin: string | null,
    filtered: Array<{ route: Route; reason: string }>,
    requestId: string,
    started: number,
    policy: RoutingPolicyName,
  ): RouterError {
    const reason = filtered.length
      ? `no eligible routes: ${filtered[0].reason}${filtered.length > 1 ? ` (+${filtered.length - 1} more)` : ""}`
      : `unknown resource or no routes configured for ${opts.resourceId}`;
    const pressured = filtered.some((f) =>
      /quota|rate limit|exhausted|cooldown/i.test(f.reason),
    );
    const statusCode = pressured
      ? 429
      : providerPin && filtered.length
        ? 404
        : filtered.length
          ? 503
          : 404;
    const code =
      statusCode === 404
        ? "route_not_found"
        : statusCode === 429
          ? "rate_limited"
          : "no_eligible_routes";
    this.store.appendRequestLog({
      id: requestId,
      requestedResourceId: opts.resourceId,
      requestedCapability: opts.capability,
      providerPin: opts.hint?.provider ?? null,
      accountPin: opts.hint?.account ?? null,
      credentialPin: opts.hint?.credential ?? null,
      policy,
      attempts: 0,
      status: "error",
      errorClass:
        statusCode === 404
          ? "unsupported"
          : statusCode === 429
            ? "rate_limit"
            : "provider_unavailable",
      errorMessage: reason,
      latencyMs: Date.now() - started,
    });
    return new RouterError(reason, {
      statusCode,
      code,
      errorClass:
        statusCode === 404
          ? "unsupported"
          : statusCode === 429
            ? "rate_limit"
            : "provider_unavailable",
    });
  }

  /** Record each failed attempt against the executable route actually used. */
  private logAttemptFailure(
    requestId: string,
    opts: ExecuteOptions,
    policy: RoutingPolicyName,
    candidate: ScoredCandidate,
    resolved: ResolvedRoute,
    attempts: number,
    errorClass: ProviderErrorClass,
    errorMessage: string,
    started: number,
  ): void {
    this.store.appendRequestLog({
      id: `${requestId}:attempt${attempts}`,
      requestedResourceId: opts.resourceId,
      requestedCapability: opts.capability,
      providerPin: opts.hint?.provider ?? null,
      accountPin: opts.hint?.account ?? null,
      credentialPin: opts.hint?.credential ?? null,
      policy,
      selectedProviderId: resolved.providerId,
      selectedAccountId: resolved.accountId,
      selectedCredentialId: resolved.credentialId,
      selectedUpstreamId: resolved.upstreamId,
      selectionReason: candidate.reason,
      attempts,
      status: "error",
      errorClass,
      errorMessage,
      latencyMs: Date.now() - started,
    });
  }

  /**
   * Preserve score order. Rotate equal/near-tied routes within the same
   * (provider, upstreamId) by persisted LRU `lastSuccessAt` (oldest/unused first)
   * with in-process cursor (or crypto-random offset on stateless Workers) for
   * identically-aged keys. Explicit provider pins stay first.
   */
  private orderAttempts(
    eligible: ScoredCandidate[],
    providerPin: string | null,
    policy: RoutingPolicyName,
  ): ScoredCandidate[] {
    if (eligible.length <= 1) return eligible;
    const out = [...eligible].sort((a, b) => {
      const pinOrder =
        Number(b.route.providerId === providerPin) -
        Number(a.route.providerId === providerPin);
      return pinOrder || b.score - a.score;
    });

    const tieEps = policy === "auto" ? 0.015 : 1e-6;
    const lastUsedOf = (c: ScoredCandidate): string =>
      this.store.getHealth(c.route.credentialId, c.route.providerResourceId)
        ?.lastSuccessAt ?? "";

    // Group contiguous or same-band positions belonging to the same provider+upstream.
    const groups: number[][] = [];
    const visited = new Set<number>();
    for (let i = 0; i < out.length; i++) {
      if (visited.has(i)) continue;
      const base = out[i]!;
      const uKey = upstreamKeyOf(base.route);
      const positions = [i];
      visited.add(i);
      for (let j = i + 1; j < out.length; j++) {
        if (visited.has(j)) continue;
        const cand = out[j]!;
        if (
          upstreamKeyOf(cand.route) === uKey &&
          Math.abs(base.score - cand.score) <= tieEps
        ) {
          positions.push(j);
          visited.add(j);
        }
      }
      if (positions.length >= 2) groups.push(positions);
    }

    const cursors = new Map<string, number>();
    for (const positions of groups) {
      const items = positions.map((i) => out[i]!);
      // Partition by lastSuccessAt (empty string = never used -> comes first),
      // then sort deterministically inside each bucket and rotate ties.
      const buckets = new Map<string, ScoredCandidate[]>();
      for (const item of items) {
        const ts = lastUsedOf(item);
        const list = buckets.get(ts) ?? [];
        list.push(item);
        buckets.set(ts, list);
      }
      const sortedTimestamps = [...buckets.keys()].sort((a, b) =>
        a.localeCompare(b),
      );
      const providerId = items[0]!.route.providerId;
      const ordered: ScoredCandidate[] = [];

      for (const ts of sortedTimestamps) {
        const bucket = buckets
          .get(ts)!
          .sort(
            (a, b) =>
              a.route.credentialId.localeCompare(b.route.credentialId) ||
              a.route.routeId.localeCompare(b.route.routeId),
          );
        if (bucket.length < 2) {
          ordered.push(...bucket);
          continue;
        }
        let start: number;
        if (this.statelessRotation) {
          start = cryptoRandomInt(bucket.length);
        } else {
          const cursor =
            cursors.get(providerId) ?? this.keyCursor.get(providerId) ?? 0;
          cursors.set(providerId, cursor);
          start = cursor % bucket.length;
        }
        for (let k = 0; k < bucket.length; k++) {
          ordered.push(bucket[(start + k) % bucket.length]!);
        }
      }

      positions.forEach((pos, idx) => {
        out[pos] = ordered[idx]!;
      });
    }

    for (const [providerId, cursor] of cursors) {
      this.keyCursor.set(providerId, cursor + 1);
    }
    return out;
  }

  /** Record the failure + Retry-After + any observed response-header quotas. */
  private noteAttemptFailure(
    credentialId: string,
    providerResourceId: string,
    classified: ProviderError,
  ): void {
    const cooldownMs =
      classified.retryAfterMs ??
      (classified.errorClass === "unsupported" ? 5 * 60_000 : 0);
    this.store.recordFailure(
      credentialId,
      providerResourceId,
      classified.errorClass,
      cooldownMs,
    );
    if (classified.quotaSnapshots?.length) {
      this.recordObservedQuotas(credentialId, classified.quotaSnapshots);
    }
    if (classified.errorClass === "auth" && classified.statusCode === 401) {
      try {
        this.store.markCredentialValidated(credentialId, false);
      } catch {
        /* store may be read-only in tests */
      }
    }
  }

  /** Upsert live rate-limit windows learned from upstream response headers. */
  private recordObservedQuotas(
    credentialId: string,
    snapshots: QuotaSnapshot[],
  ): void {
    try {
      for (const snap of snapshots) {
        if (!(snap.limitValue > 0)) continue;
        this.store.recordQuotaObservation({
          id: `hdr:${credentialId}:${snap.metric}`,
          credentialId,
          providerResourceId: null,
          metric: snap.metric,
          limitValue: snap.limitValue,
          usedValue: snap.usedValue,
          remainingValue: snap.remainingValue ?? null,
          windowKind: snap.windowKind,
          windowSeconds: snap.windowSeconds ?? null,
          resetAt: snap.resetAt ?? null,
          hard: true,
          source: "response_headers",
          confidence: 1,
        });
      }
    } catch {
      /* header quota observation never breaks the response path */
    }
  }

  /** Lazily decrypt credential secret and attach the effective base URL. */
  private async resolveRoute(route: Route): Promise<ResolvedRoute> {
    const cred = this.store.getCredential(route.credentialId);
    if (!cred)
      throw new RouterError(`credential not found: ${route.credentialId}`, {
        statusCode: 500,
      });
    const provider = this.store.getProvider(route.providerId);
    const effectiveBaseUrl =
      provider?.baseUrl ??
      this.defaultBaseUrls[route.providerId] ??
      this.defaultBaseUrls["*"] ??
      "";
    if (!effectiveBaseUrl) {
      throw new RouterError(
        `no base URL configured for provider ${route.providerId}`,
        { statusCode: 500 },
      );
    }
    return {
      ...route,
      credentialSecret: await this.decryptFn(cred.secretEncrypted),
      effectiveBaseUrl,
    };
  }

  private accountUsage(
    requestId: string,
    route: ResolvedRoute,
    response: NormalizedResponse,
  ): void {
    const usage = extractUsage(response);
    try {
      const toolMetric = toolQuotaMetric(response);
      if (toolMetric) {
        this.store.recordUsage({
          requestId,
          credentialId: route.credentialId,
          providerResourceId: route.providerResourceId,
          metric: toolMetric.metric,
          quantity: toolMetric.quantity,
        });
        this.store.incrementQuotaUsage(
          route.credentialId,
          toolMetric.metric,
          toolMetric.quantity,
          route.providerResourceId,
        );
      }
      if (usage?.totalTokens) {
        this.store.recordUsage({
          requestId,
          credentialId: route.credentialId,
          providerResourceId: route.providerResourceId,
          metric: "total_tokens",
          quantity: usage.totalTokens,
        });
        this.store.incrementQuotaUsage(
          route.credentialId,
          "total_tokens",
          usage.totalTokens,
          route.providerResourceId,
        );
      }
      if (usage?.promptTokens) {
        this.store.recordUsage({
          requestId,
          credentialId: route.credentialId,
          providerResourceId: route.providerResourceId,
          metric: "input_tokens",
          quantity: usage.promptTokens,
        });
        this.store.incrementQuotaUsage(
          route.credentialId,
          "input_tokens",
          usage.promptTokens,
          route.providerResourceId,
        );
      }
      if (usage?.completionTokens) {
        this.store.recordUsage({
          requestId,
          credentialId: route.credentialId,
          providerResourceId: route.providerResourceId,
          metric: "output_tokens",
          quantity: usage.completionTokens,
        });
        this.store.incrementQuotaUsage(
          route.credentialId,
          "output_tokens",
          usage.completionTokens,
          route.providerResourceId,
        );
      }
      this.store.recordUsage({
        requestId,
        credentialId: route.credentialId,
        providerResourceId: route.providerResourceId,
        metric: "requests",
        quantity: 1,
      });
      this.store.incrementQuotaUsage(
        route.credentialId,
        "requests",
        1,
        route.providerResourceId,
      );
    } catch {
      /* accounting must never break the response path */
    }
  }
}

/** Quota quantity for a tool response: searches/pages/crawl_units. */
function toolQuotaMetric(
  response: NormalizedResponse,
): { metric: "searches" | "pages" | "crawl_units"; quantity: number } | null {
  switch (response.kind) {
    case "web.search":
      return { metric: "searches", quantity: 1 };
    case "web.scrape":
      return { metric: "pages", quantity: 1 };
    case "web.extract":
      return {
        metric: "pages",
        quantity: Math.max(1, response.body.results.length),
      };
    case "web.crawl":
      return {
        metric: "crawl_units",
        quantity: Math.max(1, response.body.pages.length),
      };
    case "web.map":
      return { metric: "crawl_units", quantity: 1 };
    default:
      return null;
  }
}

function extractUsage(response: NormalizedResponse): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
} | null {
  if (response.kind === "llm.chat" && response.body.usage) {
    return {
      promptTokens: response.body.usage.promptTokens,
      completionTokens: response.body.usage.completionTokens,
      totalTokens: response.body.usage.totalTokens,
    };
  }
  return null;
}

function estimateTokensOf(request: NormalizedRequest): number {
  if (request.kind !== "llm.chat") return 64;
  const chars = request.body.messages.reduce((n, m) => {
    if (!m.content) return n;
    return (
      n +
      (typeof m.content === "string"
        ? m.content.length
        : JSON.stringify(m.content).length)
    );
  }, 0);
  return estimateTokensFromChars(chars);
}

function mapToHttpStatus(errorClass: ProviderErrorClass): number {
  switch (errorClass) {
    case "auth":
      return 401;
    case "bad_request":
    case "context_limit":
    case "unsupported":
      return 400;
    case "rate_limit":
    case "quota_exhausted":
      return 429;
    case "timeout":
      return 504;
    default:
      return 502;
  }
}
