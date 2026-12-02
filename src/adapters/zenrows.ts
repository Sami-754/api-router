import {
  classifyHttpStatus,
  networkError,
  timeoutError,
} from "../provider-sdk/error-classify.js";
import { parseRateLimitHeaders } from "../provider-sdk/rate-headers.js";
import type {
  AdapterContext,
  CapabilityDescriptor,
  CredentialValidationResult,
  NormalizedRequest,
  NormalizedResponse,
  ProviderAdapter,
  ProviderError,
  QuotaSnapshot,
  ResolvedRoute,
  StoredCredentialView,
} from "../provider-sdk/types.js";
import { redactSecrets } from "../shared/redact.js";

// ZenRows adapter — https://api.zenrows.com
// Auth:
//   - Fetch (`GET /v1/`): `apikey` query parameter (OpenAPI security `apiKeyQuery`)
//   - Crawl (`POST/GET /v1/crawls*`) & Account (`GET /v1/subscriptions/self/details`):
//     `X-API-Key` header (never put the key in the URL when header auth works).
// Capabilities: web.scrape, web.extract (fetch fan-out), web.crawl, web.map.
// Does NOT support web.search (stays unmapped and ineligible).

const DEFAULT_BASE = "https://api.zenrows.com";

interface ZenRowsProblem {
  code?: string;
  status?: number;
  title?: string;
  detail?: string;
}

interface ZenRowsSubscriptionDetails {
  status?: string;
  period_starts_at?: string;
  period_ends_at?: string;
  usage?: number;
  usage_credits?: number;
  credit_limit?: number;
  usage_percent?: number;
  plan?: {
    name?: string;
    recurrence?: string;
  };
}

interface ZenRowsCrawlResultItem {
  url?: string;
  content_status?: "pending" | "fetched" | "failed";
  content_url?: string;
}

interface ZenRowsCrawlResponse {
  crawl_id?: string;
  status?: "running" | "completed" | "stopped" | "failed";
  stop_reason?: string;
  error?: { code?: string; detail?: string };
  results?: ZenRowsCrawlResultItem[];
  next_cursor?: string | null;
}

export interface ZenRowsAdapterOptions {
  defaultBaseUrl?: string;
  pollMs?: number;
}

function withProviderError(
  message: string,
  providerError: ProviderError,
): Error {
  return Object.assign(new Error(message), { providerError });
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : _;
    });
}

function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const cleaned = match?.[1]?.replace(/\s+/g, " ").trim();
  return cleaned ? decodeEntities(cleaned) : undefined;
}

function htmlToMarkdown(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(
      /<h([1-6])\b[^>]*>/gi,
      (_, lvl: string) => `\n${"#".repeat(Number(lvl))} `,
    )
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|li|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(stripped)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractMarkdownTitle(markdown: string): string | undefined {
  const match = /^#\s+(.+)$/m.exec(markdown);
  const title = match?.[1]?.trim();
  return title || undefined;
}

function classifyZenRowsHttp(
  status: number,
  bodyText: string,
  secret: string,
): ProviderError {
  let problem: ZenRowsProblem | undefined;
  try {
    problem = JSON.parse(bodyText) as ZenRowsProblem;
  } catch {
    problem = undefined;
  }
  const code = problem?.code ? String(problem.code) : undefined;
  const detail = redactSecrets(
    String(problem?.detail || problem?.title || bodyText || "").slice(0, 400),
    [secret],
  );
  const upper = (code ?? "").toUpperCase();
  const lower = (code ?? "").toLowerCase();

  if (status === 401 || upper === "AUTH002" || upper === "AUTH005") {
    return {
      errorClass: "auth",
      message: detail || `upstream HTTP ${status}`,
      retryable: false,
      statusCode: status,
      providerCode: code,
    };
  }
  if (
    status === 402 ||
    upper === "AUTH004" ||
    upper === "AUTH010" ||
    lower === "insufficient_credits"
  ) {
    return {
      errorClass: "quota_exhausted",
      message: detail || `upstream HTTP ${status}`,
      retryable: true,
      statusCode: status,
      providerCode: code,
    };
  }
  if (status === 403 && upper === "REQS007") {
    return {
      errorClass: "bad_request",
      message: detail || "ZenRows Extract domain not prepared",
      retryable: false,
      statusCode: status,
      providerCode: code,
    };
  }
  if (status === 413) {
    return {
      errorClass: "bad_request",
      message: detail || "upstream response too large",
      retryable: false,
      statusCode: status,
      providerCode: code,
    };
  }
  if (status === 422 && upper === "RESP001") {
    return {
      errorClass: "provider_unavailable",
      message: detail || "ZenRows could not fetch target content",
      retryable: true,
      statusCode: status,
      providerCode: code,
    };
  }
  if (status === 429) {
    if (
      lower === "quota_exceeded" ||
      lower === "out_of_allowance" ||
      lower.startsWith("cold_budget_")
    ) {
      return {
        errorClass: "quota_exhausted",
        message: detail || `upstream HTTP 429 (${code})`,
        retryable: true,
        statusCode: status,
        providerCode: code,
      };
    }
    return {
      errorClass: "rate_limit",
      message: detail || `upstream HTTP 429${code ? ` (${code})` : ""}`,
      retryable: true,
      statusCode: status,
      providerCode: code,
    };
  }

  const base = classifyHttpStatus(status, detail, code);
  return {
    ...base,
    message: detail
      ? `${base.message}: ${redactSecrets(detail, [secret])}`
      : redactSecrets(base.message, [secret]),
  };
}

export class ZenRowsAdapter implements ProviderAdapter {
  readonly id = "zenrows";
  readonly displayName = "ZenRows";
  private defaultBaseUrl: string;
  private pollMs: number;

  constructor(opts: string | ZenRowsAdapterOptions = DEFAULT_BASE) {
    if (typeof opts === "string") {
      this.defaultBaseUrl = opts || DEFAULT_BASE;
      this.pollMs = 1500;
    } else {
      this.defaultBaseUrl = opts.defaultBaseUrl || DEFAULT_BASE;
      this.pollMs = opts.pollMs ?? 1500;
    }
  }

  capabilities(): CapabilityDescriptor[] {
    return [
      {
        capability: "web.scrape",
        description:
          "ZenRows Fetch single-page scrape (Adaptive Stealth + Markdown)",
      },
      {
        capability: "web.extract",
        description: "ZenRows multi-URL extraction (Fetch fan-out)",
      },
      {
        capability: "web.crawl",
        description: "ZenRows async site crawl (start, poll, read pages)",
      },
      {
        capability: "web.map",
        description: "ZenRows URL discovery via crawl without page bodies",
      },
    ];
  }

  private baseOf(route?: ResolvedRoute, ctx?: AdapterContext): string {
    const raw =
      ctx?.baseUrl?.trim() ||
      route?.effectiveBaseUrl?.trim() ||
      this.defaultBaseUrl;
    return raw.replace(/\/$/, "");
  }

  private async request(
    url: string,
    init: RequestInit,
    secret: string,
    ctx: AdapterContext,
  ): Promise<{ status: number; text: string }> {
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const deadlineAt = ctx.deadlineAt ?? Date.now() + ctx.timeoutMs;
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw withProviderError(
        "ZenRows execution time budget exhausted",
        timeoutError("ZenRows execution time budget exhausted"),
      );
    }
    const timeoutMs = Math.max(1, Math.min(ctx.timeoutMs, remainingMs));
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      const msg = redactSecrets(e instanceof Error ? e.message : String(e), [
        secret,
      ]);
      if (
        e instanceof Error &&
        (e.name === "AbortError" ||
          e.name === "TimeoutError" ||
          /abort/i.test(e.message))
      ) {
        throw withProviderError(
          `upstream timeout after ${timeoutMs}ms`,
          timeoutError("timeout"),
        );
      }
      throw withProviderError(
        `upstream network error: ${msg}`,
        networkError(msg),
      );
    }

    if (!res.ok) {
      const classified = classifyZenRowsHttp(res.status, text, secret);
      const rate = parseRateLimitHeaders(res.headers);
      if (rate.retryAfterMs !== undefined) {
        classified.retryAfterMs = rate.retryAfterMs;
      }
      throw withProviderError(classified.message, classified);
    }
    return { status: res.status, text };
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit,
    secret: string,
    ctx: AdapterContext,
  ): Promise<T> {
    const { text } = await this.request(url, init, secret, ctx);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw withProviderError("invalid JSON from ZenRows", {
        errorClass: "provider_unavailable",
        message: "invalid JSON from upstream",
        retryable: true,
      });
    }
  }

  async validateCredential(
    credential: StoredCredentialView,
    context: AdapterContext,
  ): Promise<CredentialValidationResult> {
    const base = this.baseOf(undefined, context);
    try {
      const details = await this.requestJson<ZenRowsSubscriptionDetails>(
        `${base}/v1/subscriptions/self/details`,
        {
          method: "GET",
          headers: { "X-API-Key": credential.secret },
        },
        credential.secret,
        context,
      );
      const plan = details.plan?.name ? `plan: ${details.plan.name}` : "active";
      const pct =
        typeof details.usage_percent === "number"
          ? ` · ${details.usage_percent}% used`
          : "";
      return { ok: true, message: `${plan}${pct}` };
    } catch (e) {
      const err = this.classifyError(e);
      if (err.errorClass === "auth") {
        return { ok: false, message: err.message || "credential rejected" };
      }
      return { ok: false, definitive: false, message: err.message };
    }
  }

  async getQuota(
    credential: StoredCredentialView,
    context: AdapterContext,
  ): Promise<QuotaSnapshot[]> {
    const base = this.baseOf(undefined, context);
    const details = await this.requestJson<ZenRowsSubscriptionDetails>(
      `${base}/v1/subscriptions/self/details`,
      {
        method: "GET",
        headers: { "X-API-Key": credential.secret },
      },
      credential.secret,
      context,
    );
    if (
      typeof details.credit_limit !== "number" ||
      !(details.credit_limit > 0)
    ) {
      return [];
    }
    const used = Math.max(0, details.usage_credits ?? 0);
    return [
      {
        metric: "credits",
        limitValue: details.credit_limit,
        usedValue: used,
        remainingValue: Math.max(0, details.credit_limit - used),
        windowKind: "calendar_month",
        resetAt: details.period_ends_at ?? null,
        source: "provider_api",
      },
    ];
  }

  private async fetchMarkdown(
    base: string,
    secret: string,
    targetUrl: string,
    ctx: AdapterContext,
  ): Promise<{ url: string; title?: string; markdown: string }> {
    const params = new URLSearchParams({
      apikey: secret,
      url: targetUrl,
      mode: "auto",
      response_type: "markdown",
    });
    const { text } = await this.request(
      `${base}/v1/?${params.toString()}`,
      { method: "GET" },
      secret,
      ctx,
    );
    return {
      url: targetUrl,
      title: extractMarkdownTitle(text),
      markdown: text,
    };
  }

  private async runCrawlAndCollect(
    base: string,
    secret: string,
    payload: Record<string, unknown>,
    ctx: AdapterContext,
  ): Promise<ZenRowsCrawlResultItem[]> {
    const started = await this.requestJson<ZenRowsCrawlResponse>(
      `${base}/v1/crawls`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": secret,
        },
        body: JSON.stringify(payload),
      },
      secret,
      ctx,
    );
    const crawlId = started.crawl_id;
    if (!crawlId) {
      throw withProviderError("ZenRows crawl returned no crawl_id", {
        errorClass: "provider_unavailable",
        message: "crawl returned no crawl_id",
        retryable: true,
      });
    }

    const collected: ZenRowsCrawlResultItem[] = [...(started.results ?? [])];
    let state: ZenRowsCrawlResponse = started;
    const deadlineAt = ctx.deadlineAt ?? Date.now() + ctx.timeoutMs;

    // Poll while running, and paginate via cursor until next_cursor is null.
    while (state.status === "running" || state.next_cursor) {
      if (state.status === "failed") break;
      if (state.status === "running") {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          throw withProviderError(
            `ZenRows crawl ${crawlId} timed out`,
            timeoutError("crawl polling timed out"),
          );
        }
        await new Promise((r) =>
          setTimeout(r, Math.min(this.pollMs, Math.max(0, remaining))),
        );
      }

      const qs = state.next_cursor
        ? `?${new URLSearchParams({ cursor: state.next_cursor }).toString()}`
        : "";
      state = await this.requestJson<ZenRowsCrawlResponse>(
        `${base}/v1/crawls/${encodeURIComponent(crawlId)}${qs}`,
        {
          method: "GET",
          headers: { "X-API-Key": secret },
        },
        secret,
        ctx,
      );
      if (state.results?.length) {
        collected.push(...state.results);
      }
      if (state.status === "failed") {
        const code = state.error?.code;
        const detail =
          state.error?.detail || `crawl failed (${code ?? "unknown"})`;
        const errorClass =
          code === "insufficient_credits"
            ? "quota_exhausted"
            : code === "seed_unreachable" || code === "no_items_found"
              ? "bad_request"
              : "provider_unavailable";
        throw withProviderError(detail, {
          errorClass,
          message: detail,
          retryable: errorClass !== "bad_request",
          providerCode: code,
        });
      }
    }

    return collected;
  }

  private resolveSameOriginContentUrl(
    base: string,
    contentUrl: string,
  ): string {
    // Only send X-API-Key to the same origin as base to prevent key leakage.
    if (contentUrl.startsWith("/")) return `${base}${contentUrl}`;
    const baseOrigin = new URL(base).origin;
    const parsed = new URL(contentUrl);
    if (parsed.origin !== baseOrigin) {
      throw withProviderError("unexpected cross-origin crawl content_url", {
        errorClass: "provider_unavailable",
        message: "unexpected crawl content_url origin",
        retryable: false,
      });
    }
    return parsed.toString();
  }

  async execute(
    request: NormalizedRequest,
    route: ResolvedRoute,
    context: AdapterContext,
  ): Promise<NormalizedResponse> {
    const ctx: AdapterContext = {
      ...context,
      deadlineAt: context.deadlineAt ?? Date.now() + context.timeoutMs,
    };
    const base = this.baseOf(route, ctx);
    const secret = route.credentialSecret;

    if (request.kind === "web.scrape") {
      const page = await this.fetchMarkdown(
        base,
        secret,
        request.body.url,
        ctx,
      );
      return {
        kind: "web.scrape",
        body: {
          url: page.url,
          title: page.title,
          markdown: page.markdown.slice(0, request.body.maxChars ?? 50_000),
        },
      };
    }

    if (request.kind === "web.extract") {
      const results = await Promise.all(
        request.body.urls.map(async (url) => {
          try {
            const page = await this.fetchMarkdown(base, secret, url, ctx);
            return {
              url: page.url,
              title: page.title,
              content: page.markdown.slice(0, 200_000),
            };
          } catch (e) {
            const err = this.classifyError(e);
            if (
              err.errorClass === "auth" ||
              err.errorClass === "quota_exhausted" ||
              err.errorClass === "rate_limit"
            ) {
              throw e;
            }
            return {
              url,
              content: "",
              error: redactSecrets(err.message, [secret]),
            };
          }
        }),
      );
      return { kind: "web.extract", body: { results } };
    }

    if (request.kind === "web.map") {
      const limit = request.body.limit ?? 100;
      const items = await this.runCrawlAndCollect(
        base,
        secret,
        {
          url: request.body.url,
          max_items: limit,
          max_pages: limit,
        },
        ctx,
      );
      const seen = new Set<string>();
      const links: Array<{ url: string }> = [];
      for (const item of items) {
        if (!item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        links.push({ url: item.url });
        if (links.length >= limit) break;
      }
      return { kind: "web.map", body: { links } };
    }

    if (request.kind === "web.crawl") {
      const limit = request.body.limit ?? 20;
      const payload: Record<string, unknown> = {
        url: request.body.url,
        max_items: limit,
        max_pages: limit,
        output_format: "html",
      };
      if (request.body.includePaths?.length) {
        payload.include_patterns = request.body.includePaths;
      }
      if (request.body.excludePaths?.length) {
        payload.exclude_patterns = request.body.excludePaths;
      }
      const items = await this.runCrawlAndCollect(base, secret, payload, ctx);
      const fetchedItems = items.filter((item) => item.url).slice(0, limit);

      const pages = await Promise.all(
        fetchedItems.map(async (item) => {
          const pageUrl = String(item.url);
          if (item.content_status !== "fetched" || !item.content_url) {
            return { url: pageUrl };
          }
          try {
            const contentEndpoint = this.resolveSameOriginContentUrl(
              base,
              item.content_url,
            );
            const { text: html } = await this.request(
              contentEndpoint,
              { method: "GET", headers: { "X-API-Key": secret } },
              secret,
              ctx,
            );
            const title = extractHtmlTitle(html);
            const markdown = htmlToMarkdown(html).slice(0, 50_000);
            return {
              url: pageUrl,
              title,
              markdown: markdown || undefined,
            };
          } catch {
            return { url: pageUrl };
          }
        }),
      );
      return { kind: "web.crawl", body: { pages } };
    }

    throw withProviderError(
      `unsupported capability for zenrows: ${request.kind}`,
      {
        errorClass: "unsupported",
        message: "unsupported",
        retryable: false,
      },
    );
  }

  classifyError(error: unknown): ProviderError {
    if (
      typeof error === "object" &&
      error !== null &&
      "providerError" in error
    ) {
      return (error as { providerError: ProviderError }).providerError;
    }
    if (error instanceof Error) {
      if (/timeout|aborted|abort/i.test(error.message)) {
        return timeoutError(error.message);
      }
      if (
        /fetch failed|network|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(
          error.message,
        )
      ) {
        return networkError(error.message);
      }
    }
    return {
      errorClass: "unknown",
      message: error instanceof Error ? error.message : String(error),
      retryable: false,
    };
  }
}
