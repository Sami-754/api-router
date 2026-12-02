import {
  classifyHttpStatus,
  networkError,
  timeoutError,
} from "../provider-sdk/error-classify.js";
import { parseRateLimitHeaders } from "../provider-sdk/rate-headers.js";
import type {
  AdapterContext,
  CredentialValidationResult,
  NormalizedRequest,
  NormalizedResponse,
  ProviderAdapter,
  ProviderError,
  QuotaSnapshot,
  ResolvedRoute,
  StreamChunk,
} from "../provider-sdk/types.js";

// Generic OpenAI-compatible chat adapter. One adapter class serves Groq,
// OpenRouter, and any other OpenAI-compatible endpoint — each provider id
// gets its own registered instance with its own default base URL.
// Provider-specific quirks (headers, model lists) stay here, never in core.

export interface OpenAICompatOptions {
  providerId: string;
  displayName: string;
  defaultBaseUrl: string;
  /** Extra headers always sent (e.g. OpenRouter's HTTP-Referer). */
  extraHeaders?: Record<string, string>;
  modelsPath?: string;
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  private defaultBaseUrl: string;
  private extraHeaders: Record<string, string>;
  private modelsPath: string;

  constructor(opts: OpenAICompatOptions) {
    this.id = opts.providerId.toLowerCase();
    this.displayName = opts.displayName;
    this.defaultBaseUrl = opts.defaultBaseUrl.replace(/\/$/, "");
    this.extraHeaders = opts.extraHeaders ?? {};
    this.modelsPath = opts.modelsPath ?? "/models";
  }

  capabilities() {
    return [
      {
        capability: "llm.chat" as const,
        description: "OpenAI-compatible chat completions",
      },
      {
        capability: "llm.tools" as const,
        description: "Tool calling via chat completions",
      },
    ];
  }

  baseUrlFor(route: ResolvedRoute, ctx: AdapterContext): string {
    const raw =
      ctx.baseUrl?.trim() ||
      route.effectiveBaseUrl?.trim() ||
      this.defaultBaseUrl;
    return raw.replace(/\/$/, "");
  }

  async validateCredential(
    credential: { secret: string },
    context: AdapterContext,
  ): Promise<CredentialValidationResult> {
    const base = (context.baseUrl?.trim() || this.defaultBaseUrl).replace(
      /\/$/,
      "",
    );
    try {
      const res = await fetchWithTimeout(
        `${base}${this.modelsPath}`,
        {
          headers: {
            Authorization: `Bearer ${credential.secret}`,
            ...this.extraHeaders,
          },
        },
        context,
      );
      await res.body?.cancel();
      if (res.ok) return { ok: true, message: "credential valid" };
      if (res.status === 401) {
        return { ok: false, message: "credential rejected (401)" };
      }
      // Reachability alone does not validate a credential. Edge blocks,
      // throttling and unsupported model-list probes are inconclusive.
      return {
        ok: false,
        definitive: false,
        message: `upstream HTTP ${res.status}`,
      };
    } catch (e) {
      return {
        ok: false,
        definitive: false,
        message: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async execute(
    request: NormalizedRequest,
    route: ResolvedRoute,
    context: AdapterContext,
  ): Promise<NormalizedResponse> {
    if (request.kind !== "llm.chat") {
      throw Object.assign(
        new Error(`unsupported capability for ${this.id}: ${request.kind}`),
        {
          providerError: { errorClass: "unsupported", retryable: false },
        },
      );
    }
    const base = this.baseUrlFor(route, context);
    const url = `${base}/chat/completions`;
    const upstreamBody = buildUpstreamBody(request.body, route.upstreamId, {
      stream: false,
    });

    let res: Response;
    try {
      res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${route.credentialSecret}`,
            ...this.extraHeaders,
          },
          body: JSON.stringify(upstreamBody),
        },
        context,
      );
    } catch (e) {
      if (isAbort(e))
        throw Object.assign(
          new Error(`upstream timeout after ${context.timeoutMs}ms`),
          { providerError: timeoutError("timeout") },
        );
      throw Object.assign(
        new Error(
          `upstream network error: ${e instanceof Error ? e.message : String(e)}`,
        ),
        {
          providerError: networkError(String(e)),
        },
      );
    }

    const rateHeaders = parseRateLimitHeaders(res.headers);
    const text = await res.text();
    if (!res.ok) {
      const classified = classifyHttpStatus(
        res.status,
        text,
        extractProviderCode(text),
      );
      if (rateHeaders.retryAfterMs !== undefined) {
        classified.retryAfterMs = rateHeaders.retryAfterMs;
      }
      if (rateHeaders.quotaSnapshots.length > 0) {
        classified.quotaSnapshots = rateHeaders.quotaSnapshots;
      }
      throw Object.assign(new Error(classified.message), {
        providerError: classified,
      });
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw Object.assign(new Error("invalid JSON from upstream"), {
        providerError: {
          errorClass: "provider_unavailable",
          message: "invalid JSON",
          retryable: true,
        },
      });
    }
    const normalized = normalizeChatResponse(json, route.upstreamId);
    if (rateHeaders.quotaSnapshots.length > 0) {
      normalized.quotaSnapshots = rateHeaders.quotaSnapshots;
    }
    return {
      kind: "llm.chat",
      body: normalized,
    };
  }

  async *executeStream(
    request: NormalizedRequest,
    route: ResolvedRoute,
    context: AdapterContext,
  ): AsyncIterable<StreamChunk> {
    if (request.kind !== "llm.chat") {
      throw Object.assign(
        new Error(`streaming unsupported for ${this.id}: ${request.kind}`),
        {
          providerError: { errorClass: "unsupported", retryable: false },
        },
      );
    }
    const base = this.baseUrlFor(route, context);
    const sendStream = async (includeStreamOptions: boolean) => {
      const upstreamBody = buildUpstreamBody(request.body, route.upstreamId, {
        stream: true,
        includeStreamOptions,
      });
      try {
        return await fetchWithTimeout(
          `${base}/chat/completions`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              Authorization: `Bearer ${route.credentialSecret}`,
              ...this.extraHeaders,
            },
            body: JSON.stringify(upstreamBody),
          },
          context,
        );
      } catch (e) {
        if (isAbort(e))
          throw Object.assign(new Error(`upstream timeout`), {
            providerError: timeoutError("timeout"),
          });
        throw Object.assign(
          new Error(
            `upstream network error: ${e instanceof Error ? e.message : String(e)}`,
          ),
          {
            providerError: networkError(String(e)),
          },
        );
      }
    };

    let res = await sendStream(true);
    if (!res.ok || !res.body) {
      const text = await res.text();
      // Some OpenAI-compatible gateways reject `stream_options`; retry once without it.
      if (res.status === 400 && /stream_options/i.test(text)) {
        res = await sendStream(false);
      } else {
        const rateHeaders = parseRateLimitHeaders(res.headers);
        const classified = classifyHttpStatus(
          res.status,
          text,
          extractProviderCode(text),
        );
        if (rateHeaders.retryAfterMs !== undefined) {
          classified.retryAfterMs = rateHeaders.retryAfterMs;
        }
        if (rateHeaders.quotaSnapshots.length > 0) {
          classified.quotaSnapshots = rateHeaders.quotaSnapshots;
        }
        throw Object.assign(new Error(classified.message), {
          providerError: classified,
        });
      }
    }
    if (!res.ok || !res.body) {
      const rateHeaders = parseRateLimitHeaders(res.headers);
      const text = await res.text();
      const classified = classifyHttpStatus(
        res.status,
        text,
        extractProviderCode(text),
      );
      if (rateHeaders.retryAfterMs !== undefined) {
        classified.retryAfterMs = rateHeaders.retryAfterMs;
      }
      if (rateHeaders.quotaSnapshots.length > 0) {
        classified.quotaSnapshots = rateHeaders.quotaSnapshots;
      }
      throw Object.assign(new Error(classified.message), {
        providerError: classified,
      });
    }
    const rateHeaders = parseRateLimitHeaders(res.headers);
    yield* parseSseChat(
      res.body,
      rateHeaders.quotaSnapshots.length > 0
        ? rateHeaders.quotaSnapshots
        : undefined,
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
      if (/timeout|aborted|abort/i.test(error.message))
        return timeoutError(error.message);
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

function buildUpstreamBody(
  body: Extract<NormalizedRequest, { kind: "llm.chat" }>["body"],
  upstreamId: string,
  opts: { stream: boolean; includeStreamOptions?: boolean },
): Record<string, unknown> {
  const upstreamBody: Record<string, unknown> = {
    model: upstreamId,
    messages: body.messages,
    stream: opts.stream,
  };
  if (opts.stream && opts.includeStreamOptions) {
    upstreamBody.stream_options = { include_usage: true };
  }
  if (body.temperature !== undefined)
    upstreamBody.temperature = body.temperature;
  if (body.topP !== undefined) upstreamBody.top_p = body.topP;
  if (body.maxTokens !== undefined) upstreamBody.max_tokens = body.maxTokens;
  if (body.stop !== undefined) upstreamBody.stop = body.stop;
  if (body.tools !== undefined) upstreamBody.tools = body.tools;
  if (body.toolChoice !== undefined) upstreamBody.tool_choice = body.toolChoice;
  if (body.parallelToolCalls !== undefined)
    upstreamBody.parallel_tool_calls = body.parallelToolCalls;
  if (body.responseFormat !== undefined)
    upstreamBody.response_format = body.responseFormat;
  if (body.frequencyPenalty !== undefined)
    upstreamBody.frequency_penalty = body.frequencyPenalty;
  if (body.presencePenalty !== undefined)
    upstreamBody.presence_penalty = body.presencePenalty;
  if (body.seed !== undefined) upstreamBody.seed = body.seed;
  if (body.reasoningEffort !== undefined)
    upstreamBody.reasoning_effort = body.reasoningEffort;
  if (body.user !== undefined) upstreamBody.user = body.user;
  return upstreamBody;
}

function extractMessageText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const texts: string[] = [];
    for (const part of raw) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        texts.push((part as { text: string }).text);
      }
    }
    return texts.length > 0 ? texts.join("") : JSON.stringify(raw);
  }
  return String(raw);
}

function normalizeChatResponse(
  json: Record<string, unknown>,
  fallbackModel: string,
) {
  if (
    !json ||
    !Array.isArray(json.choices) ||
    !json.choices.length ||
    json.choices.some(
      (c) =>
        !c ||
        typeof c !== "object" ||
        !c.message ||
        typeof c.message !== "object",
    )
  ) {
    throw Object.assign(new Error("invalid chat completion from upstream"), {
      providerError: {
        errorClass: "provider_unavailable",
        message: "invalid chat completion",
        retryable: true,
      } satisfies ProviderError,
    });
  }
  const choicesRaw =
    (json.choices as Array<Record<string, unknown>> | undefined) ?? [];
  const choices = choicesRaw.map((c, i) => {
    const msg = (c.message as Record<string, unknown> | undefined) ?? {};
    const reasoningRaw = msg.reasoning_content ?? msg.reasoning;
    const reasoningContent =
      typeof reasoningRaw === "string" && reasoningRaw.length > 0
        ? reasoningRaw
        : undefined;
    return {
      index: typeof c.index === "number" ? c.index : i,
      message: {
        role: typeof msg.role === "string" ? msg.role : "assistant",
        content: extractMessageText(msg.content),
        ...(reasoningContent !== undefined
          ? { reasoning_content: reasoningContent }
          : {}),
        ...(Array.isArray(msg.tool_calls)
          ? { tool_calls: msg.tool_calls }
          : {}),
      },
      finishReason:
        typeof c.finish_reason === "string" ? c.finish_reason : null,
    };
  });
  const usageRaw = json.usage as Record<string, number> | undefined;
  const usage =
    usageRaw && typeof usageRaw.prompt_tokens === "number"
      ? {
          promptTokens: usageRaw.prompt_tokens,
          completionTokens: usageRaw.completion_tokens ?? 0,
          totalTokens:
            usageRaw.total_tokens ??
            (usageRaw.prompt_tokens ?? 0) + (usageRaw.completion_tokens ?? 0),
        }
      : undefined;
  return {
    model: typeof json.model === "string" ? json.model : fallbackModel,
    choices,
    usage,
    quotaSnapshots: undefined as QuotaSnapshot[] | undefined,
    raw: undefined,
  };
}

function extractProviderCode(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { error?: { code?: string; type?: string } };
    return j?.error?.code ?? j?.error?.type ?? undefined;
  } catch {
    return undefined;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  context: AdapterContext,
): Promise<Response> {
  const fetchImpl = context.fetchImpl ?? fetch;
  // Fetch resolves at headers. The signal must remain active for body reads
  // and the entire SSE stream, rather than being cleared at that point.
  return fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(context.timeoutMs),
  });
}

function parseSseLine(
  line: string,
): { chunk?: StreamChunk; isDone?: boolean } | null {
  const t = line.trim();
  if (!t.startsWith("data:")) return null;
  const payload = t.slice(5).trim();
  if (payload === "[DONE]") return { isDone: true };
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  const choice = (
    json.choices as Array<Record<string, unknown>> | undefined
  )?.[0];
  const delta = choice?.delta as Record<string, unknown> | undefined;
  const content = typeof delta?.content === "string" ? delta.content : "";
  const reasoningRaw = delta?.reasoning_content ?? delta?.reasoning;
  const reasoningDelta =
    typeof reasoningRaw === "string" && reasoningRaw.length > 0
      ? reasoningRaw
      : undefined;
  const toolCalls = Array.isArray(delta?.tool_calls)
    ? (delta.tool_calls as unknown[])
    : undefined;
  const finish =
    typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  const u = json.usage as Record<string, number> | undefined;
  const usage =
    u && typeof u.prompt_tokens === "number"
      ? {
          promptTokens: u.prompt_tokens,
          completionTokens: u.completion_tokens ?? 0,
          totalTokens:
            u.total_tokens ??
            (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
        }
      : undefined;
  if (content || reasoningDelta || toolCalls?.length || finish || usage)
    return {
      chunk: {
        delta: content,
        reasoningDelta,
        toolCalls,
        finishReason: finish,
        usage,
      },
    };
  return null;
}

/** Parse an OpenAI-style SSE chat stream into content/reasoning/tool deltas. */
async function* parseSseChat(
  body: ReadableStream<Uint8Array>,
  initialQuotas?: QuotaSnapshot[],
): AsyncIterable<StreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let finished = false;
  let emittedFirst = false;
  const attachFirst = (chunk: StreamChunk): StreamChunk => {
    if (!emittedFirst && initialQuotas?.length) {
      emittedFirst = true;
      return { ...chunk, quotaSnapshots: initialQuotas };
    }
    emittedFirst = true;
    return chunk;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        buf += decoder.decode();
        if (buf.trim()) {
          const lines = buf.split("\n");
          for (const line of lines) {
            const parsed = parseSseLine(line);
            if (parsed?.isDone) {
              finished = true;
              return;
            }
            if (parsed?.chunk) {
              if (parsed.chunk.finishReason) finished = true;
              yield attachFirst(parsed.chunk);
            }
          }
        }
        break;
      }
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseSseLine(line);
        if (parsed?.isDone) {
          finished = true;
          return;
        }
        if (parsed?.chunk) {
          if (parsed.chunk.finishReason) finished = true;
          yield attachFirst(parsed.chunk);
        }
      }
    }
    if (!finished) {
      throw Object.assign(
        new Error("upstream closed stream before completion"),
        {
          providerError: {
            errorClass: "provider_unavailable",
            message: "truncated upstream stream",
            retryable: true,
          } satisfies ProviderError,
        },
      );
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function isAbort(e: unknown): boolean {
  return (
    e instanceof Error &&
    (e.name === "AbortError" ||
      e.name === "TimeoutError" ||
      /aborted/i.test(e.message))
  );
}
