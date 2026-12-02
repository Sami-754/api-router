// Parse Retry-After and standard x-ratelimit-* / ratelimit-* response headers
// into cooldown durations and live QuotaSnapshots (source: "response_headers").

import type { QuotaSnapshot } from "./types.js";

const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a Go/Groq-style duration (`2m59.56s`, `1h2m3s`, `500ms`, `12s`),
 * plain seconds (`30`), Unix epoch seconds/ms, or HTTP/ISO date string
 * into milliseconds from `nowMs`.
 */
export function parseResetDelayMs(
  raw: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;

  // 1. Plain numeric value: could be delta-seconds or Unix timestamp (s or ms).
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return undefined;
    // Heuristic: values >= 1e12 are Unix ms, >= 1e9 are Unix seconds.
    if (n >= 1e12) return Math.max(0, n - nowMs);
    if (n >= 1e9) return Math.max(0, n * 1000 - nowMs);
    return Math.round(n * 1000);
  }

  // 2. Compound Go/Groq duration: e.g. "1h2m3.5s", "2m59.56s", "500ms", "1d12h".
  const durRe = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;
  let totalMs = 0;
  let matched = "";
  let m: RegExpExecArray | null;
  while ((m = durRe.exec(s)) !== null) {
    matched += m[0];
    const val = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    if (unit === "ms") totalMs += val;
    else if (unit === "s") totalMs += val * 1000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "h") totalMs += val * 3_600_000;
    else if (unit === "d") totalMs += val * 86_400_000;
  }
  if (matched.length > 0 && matched.length === s.replace(/\s+/g, "").length) {
    return Math.round(totalMs);
  }

  // 3. HTTP-date or ISO 8601 timestamp.
  const parsedDate = Date.parse(s);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

export function clampCooldownMs(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)));
}

function parseNonNegNumber(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function inferWindowKind(resetDelayMs: number | undefined): {
  windowKind: QuotaSnapshot["windowKind"];
  windowSeconds: number | null;
} {
  if (resetDelayMs == null || resetDelayMs <= 0) {
    return { windowKind: "rolling_seconds", windowSeconds: 60 };
  }
  const secs = Math.max(1, Math.ceil(resetDelayMs / 1000));
  if (secs <= 90) return { windowKind: "calendar_minute", windowSeconds: 60 };
  if (secs <= 4_200)
    return { windowKind: "calendar_hour", windowSeconds: 3600 };
  if (secs <= 90_000)
    return { windowKind: "calendar_day", windowSeconds: 86_400 };
  return { windowKind: "rolling_seconds", windowSeconds: secs };
}

export interface ParsedRateHeaders {
  retryAfterMs?: number;
  quotaSnapshots: QuotaSnapshot[];
}

/**
 * Extract `Retry-After` cooldown and OpenAI/Groq/Mistral-style
 * `x-ratelimit-*` quota snapshots from upstream HTTP response headers.
 */
export function parseRateLimitHeaders(
  headers: Headers,
  nowMs = Date.now(),
): ParsedRateHeaders {
  const quotaSnapshots: QuotaSnapshot[] = [];

  const retryAfterRaw =
    headers.get("retry-after") ?? headers.get("x-ratelimit-retry-after");
  let retryAfterMs = clampCooldownMs(parseResetDelayMs(retryAfterRaw, nowMs));

  const pairs: Array<{
    metric: "requests" | "total_tokens";
    limitKeys: string[];
    remainingKeys: string[];
    resetKeys: string[];
  }> = [
    {
      metric: "requests",
      limitKeys: ["x-ratelimit-limit-requests", "x-ratelimit-limit"],
      remainingKeys: [
        "x-ratelimit-remaining-requests",
        "x-ratelimit-remaining",
      ],
      resetKeys: ["x-ratelimit-reset-requests", "x-ratelimit-reset"],
    },
    {
      metric: "total_tokens",
      limitKeys: ["x-ratelimit-limit-tokens"],
      remainingKeys: ["x-ratelimit-remaining-tokens"],
      resetKeys: ["x-ratelimit-reset-tokens"],
    },
  ];

  const firstHeader = (keys: string[]): string | null => {
    for (const k of keys) {
      const v = headers.get(k);
      if (v != null && v.trim() !== "") return v;
    }
    return null;
  };

  for (const spec of pairs) {
    const limit = parseNonNegNumber(firstHeader(spec.limitKeys));
    const remaining = parseNonNegNumber(firstHeader(spec.remainingKeys));
    const resetDelayMs = parseResetDelayMs(firstHeader(spec.resetKeys), nowMs);

    if (remaining === 0 && resetDelayMs != null && resetDelayMs > 0) {
      const clamped = clampCooldownMs(resetDelayMs);
      if (clamped != null) {
        retryAfterMs =
          retryAfterMs == null ? clamped : Math.max(retryAfterMs, clamped);
      }
    }

    if (limit != null && limit > 0 && remaining != null) {
      const { windowKind, windowSeconds } = inferWindowKind(resetDelayMs);
      const effectiveResetMs = resetDelayMs ?? (windowSeconds ?? 60) * 1000;
      quotaSnapshots.push({
        metric: spec.metric,
        limitValue: limit,
        usedValue: Math.max(0, limit - remaining),
        remainingValue: Math.min(limit, remaining),
        windowKind,
        windowSeconds,
        resetAt: new Date(nowMs + effectiveResetMs).toISOString(),
        source: "response_headers",
      });
    }
  }

  return { retryAfterMs, quotaSnapshots };
}
