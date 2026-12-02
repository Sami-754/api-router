// Cloudflare Worker HTTP & Cron handlers.
// Reuses core Router, policies, quota engine, adapters, and Zod schemas.

import { z } from "zod";
import {
  AUTO_FREE_RESOURCE_ID,
  syncProviderModels,
} from "../../src/catalog/models.js";
import { RouterError } from "../../src/core/router.js";
import type {
  NormalizedChatMessage,
  NormalizedChatRequest,
  NormalizedRequest,
  StreamChunk,
} from "../../src/provider-sdk/types.js";
import {
  formatProviderModelId,
  parseModelString,
  routingHintsFromHeaders,
  splitSlashProviderCandidate,
  toCanonicalId,
} from "../../src/shared/model-string.js";
import { newId, nowIso } from "../../src/shared/redact.js";
import {
  chatCompletionsSchema,
  crawlRequestSchema,
  credentialPatchSchema,
  extractRequestSchema,
  mapRequestSchema,
  policySchema,
  providerPatchSchema,
  quotaWindowSchema,
  scrapeRequestSchema,
  searchRequestSchema,
} from "../../src/shared/schemas.js";
import { estimateRequestTokens } from "../../src/shared/tokens.js";
import type {
  Capability,
  RoutingHint,
  RoutingPolicyName,
} from "../../src/shared/types.js";
import {
  EXTRA_HEADERS,
  createWorkerRouter,
  validateWorkerBaseUrl,
} from "./catalog.js";
import { maskSecretHint, requireMasterKey, verifyApiKey } from "./crypto.js";
import { D1SnapshotStore, mapRequestLogRow } from "./d1-store.js";
import type { WorkerEnv } from "./env.js";
import { importJsonSchema, importKeysIntoStore } from "./importer.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-API-Key, X-Router-Provider, X-Router-Account, X-Router-Credential, X-Router-Policy",
  "Access-Control-Expose-Headers":
    "X-Router-Via, X-Router-Policy, X-Router-Attempts, X-Router-Request-ID",
};

const responsesSchema = z
  .object({
    model: z.string().min(1).max(512),
    instructions: z.string().nullable().optional(),
    input: z.union([z.string(), z.array(z.record(z.unknown()))]).optional(),
    stream: z.boolean().nullable().optional(),
    max_output_tokens: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .nullable()
      .optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    top_p: z.number().min(0).max(1).nullable().optional(),
    tools: z.array(z.record(z.unknown())).nullable().optional(),
    tool_choice: z.unknown().optional(),
    parallel_tool_calls: z.boolean().nullable().optional(),
    text: z
      .object({ format: z.record(z.unknown()).optional() })
      .passthrough()
      .nullable()
      .optional(),
    reasoning: z
      .object({ effort: z.string().optional() })
      .passthrough()
      .nullable()
      .optional(),
    user: z.string().max(256).nullable().optional(),
    routing: z
      .object({
        provider: z.string().optional().nullable(),
        account: z.string().optional().nullable(),
        credential: z.string().optional().nullable(),
        policy: z.string().optional().nullable(),
        allowCrossProviderFallback: z.boolean().optional().nullable(),
        estimatedCost: z.number().nonnegative().optional().nullable(),
      })
      .optional(),
  })
  .passthrough();

const messagesSchema = z
  .object({
    model: z.string().min(1).max(512),
    messages: z
      .array(
        z.object({
          role: z.string().min(1),
          content: z.union([
            z.string(),
            z.array(z.object({ type: z.string() }).passthrough()),
          ]),
        }),
      )
      .min(1)
      .max(500),
    system: z
      .union([
        z.string(),
        z.array(z.object({ type: z.string() }).passthrough()),
      ])
      .optional(),
    max_tokens: z.number().int().positive().max(1_000_000),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stop_sequences: z.array(z.string()).max(16).optional(),
    tools: z.array(z.record(z.unknown())).optional(),
    tool_choice: z.record(z.unknown()).optional(),
    stream: z.boolean().optional(),
  })
  .passthrough();

const simulateSchema = z
  .object({
    model: z.string().min(1).max(512).optional(),
    resource: z.string().min(1).max(256).optional(),
    capability: z
      .enum([
        "llm.chat",
        "llm.responses",
        "llm.tools",
        "llm.vision",
        "llm.embeddings",
        "web.search",
        "web.extract",
        "web.scrape",
        "web.crawl",
        "web.map",
      ])
      .optional(),
    policy: policySchema.optional(),
    provider: z.string().min(1).optional().nullable(),
    account: z.string().min(1).optional().nullable(),
    credential: z.string().min(1).optional().nullable(),
    allowCrossProviderFallback: z.boolean().optional().nullable(),
    requestedTokens: z.number().int().positive().optional().nullable(),
    estimatedCost: z.number().nonnegative().optional().nullable(),
  })
  .refine((v) => Boolean(v.model || v.resource), {
    message: "either `model` or `resource` is required",
  });

const syncModelsSchema = z
  .object({
    providers: z.array(z.string().min(1).max(64)).max(50).optional(),
    skipProprietary: z.boolean().optional(),
    freeOnlyProviders: z.array(z.string().min(1).max(64)).max(50).optional(),
    blockPatterns: z.array(z.string().min(1).max(128)).max(200).optional(),
  })
  .optional();

function json(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function headersRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function decodeSegment(
  raw: string,
): { ok: true; value: string } | { ok: false; response: Response } {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch {
    return {
      ok: false,
      response: openAIErrorJson(400, "malformed URL path encoding", {
        code: "invalid_request",
      }),
    };
  }
}

/** Stream-bounded JSON body reader that enforces `maxBytes` even without Content-Length. */
async function readJsonBody(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > maxBytes) {
    return {
      ok: false,
      response: json(
        {
          error: {
            message: `request body exceeds ${maxBytes} bytes`,
            type: "invalid_request",
            code: 413,
          },
        },
        413,
      ),
    };
  }

  let text = "";
  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          text += decoder.decode();
          break;
        }
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            response: json(
              {
                error: {
                  message: `request body exceeds ${maxBytes} bytes`,
                  type: "invalid_request",
                  code: 413,
                },
              },
              413,
            ),
          };
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  }

  try {
    return { ok: true, data: text.trim() ? JSON.parse(text) : {} };
  } catch {
    return {
      ok: false,
      response: json(
        {
          error: {
            message: "invalid JSON request body",
            type: "invalid_request",
            code: 400,
          },
        },
        400,
      ),
    };
  }
}

function routerHeaders(outcome: {
  route: { providerId: string; upstreamId: string };
  policy: string;
  attempts: number;
  requestId: string;
}): Record<string, string> {
  return {
    "X-Router-Via": formatProviderModelId(
      outcome.route.providerId,
      outcome.route.upstreamId,
    ),
    "X-Router-Policy": outcome.policy,
    "X-Router-Attempts": String(outcome.attempts),
    "X-Router-Request-ID": outcome.requestId,
  };
}

function openAIErrorJson(
  status: number,
  message: string,
  opts: { type?: string; code?: string | null; param?: string | null } = {},
): Response {
  const defaultType =
    status === 401
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status >= 400 && status < 500
          ? "invalid_request_error"
          : "api_error";
  return json(
    {
      error: {
        message,
        type: opts.type ?? defaultType,
        param: opts.param ?? null,
        code: opts.code ?? null,
      },
    },
    status,
  );
}

function openAIError(e: unknown): Response {
  if (e instanceof RouterError) {
    return openAIErrorJson(e.statusCode, e.message, { code: e.code });
  }
  const message = e instanceof Error ? e.message : String(e);
  const status = /validation|invalid|parse/i.test(message) ? 400 : 500;
  return openAIErrorJson(status, message, {
    code: status === 400 ? "invalid_request" : "server_error",
  });
}

function anthropicError(e: unknown): Response {
  if (e instanceof RouterError) {
    const type =
      e.statusCode === 429
        ? "rate_limit_error"
        : e.statusCode === 401
          ? "authentication_error"
          : e.statusCode >= 400 && e.statusCode < 500
            ? "invalid_request_error"
            : "api_error";
    return json(
      { type: "error", error: { type, message: e.message } },
      e.statusCode,
    );
  }
  return json(
    {
      type: "error",
      error: {
        type: "api_error",
        message: e instanceof Error ? e.message : String(e),
      },
    },
    500,
  );
}

function defaultPolicyOf(env: WorkerEnv): RoutingPolicyName {
  return (env.DEFAULT_POLICY as RoutingPolicyName) || "auto";
}

function persistLogsEnabled(env: WorkerEnv): boolean {
  return env.DISABLE_REQUEST_LOGS !== "true";
}

function normalizeMessageContent(
  content: string | unknown[] | null | undefined,
): string | unknown[] | null {
  if (content === null || content === undefined) return null;
  if (typeof content === "string") return content;
  const allText = content.every(
    (p) =>
      p !== null &&
      typeof p === "object" &&
      ("type" in p
        ? (p as { type?: unknown }).type === "text" ||
          (p as { type?: unknown }).type === "input_text" ||
          (p as { type?: unknown }).type === "output_text"
        : false) &&
      typeof (p as { text?: unknown }).text === "string",
  );
  if (allText) {
    return content
      .map((p) => String((p as { text?: string }).text ?? ""))
      .join("");
  }
  return content;
}

function toUnixSeconds(iso?: string | null): number {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 1_700_000_000;
}

function translateResponsesTools(
  tools: Array<Record<string, unknown>> | null | undefined,
): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  const out: unknown[] = [];
  for (const t of tools) {
    if (t.type === "function" && typeof t.name === "string" && !t.function) {
      out.push({
        type: "function",
        function: {
          name: t.name,
          ...(typeof t.description === "string"
            ? { description: t.description }
            : {}),
          ...(t.parameters ? { parameters: t.parameters } : {}),
          ...(typeof t.strict === "boolean" ? { strict: t.strict } : {}),
        },
      });
    } else if (t.type === "function" && t.function) {
      out.push(t);
    }
  }
  return out.length > 0 ? out : undefined;
}

function translateResponsesInput(
  input: string | Array<Record<string, unknown>> | undefined,
  instructions?: string | null,
): NormalizedChatMessage[] {
  const messages: NormalizedChatMessage[] = [];
  if (instructions) {
    messages.push({ role: "system", content: instructions });
  }
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    return messages;
  }
  if (!Array.isArray(input)) {
    return messages;
  }
  for (const item of input) {
    const type = typeof item.type === "string" ? item.type : undefined;
    if (type === "function_call") {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: String(item.call_id ?? item.id ?? newId("call")),
            type: "function",
            function: {
              name: String(item.name ?? ""),
              arguments:
                typeof item.arguments === "string"
                  ? item.arguments
                  : JSON.stringify(item.arguments ?? {}),
            },
          },
        ],
      });
      continue;
    }
    if (type === "function_call_output") {
      messages.push({
        role: "tool",
        tool_call_id: String(item.call_id ?? ""),
        content:
          typeof item.output === "string"
            ? item.output
            : JSON.stringify(item.output ?? ""),
      });
      continue;
    }
    const rawRole = typeof item.role === "string" ? item.role : "user";
    const role = rawRole === "developer" ? "system" : rawRole;
    const rawContent = item.content;
    const content = Array.isArray(rawContent)
      ? normalizeMessageContent(rawContent)
      : typeof rawContent === "string"
        ? rawContent
        : "";
    messages.push({ role, content });
  }
  return messages;
}

function toText(
  content: string | Array<{ type: string } & Record<string, unknown>>,
): string {
  if (typeof content === "string") return content;
  return content
    .map((b) => {
      if (
        (b.type === "text" ||
          b.type === "input_text" ||
          b.type === "output_text") &&
        typeof b.text === "string"
      ) {
        return b.text;
      }
      return "";
    })
    .join("");
}

function translateAnthropicTools(
  tools?: Array<Record<string, unknown>>,
): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: String(t.name ?? ""),
      ...(typeof t.description === "string"
        ? { description: t.description }
        : {}),
      ...(t.input_schema ? { parameters: t.input_schema } : {}),
    },
  }));
}

function translateAnthropicToolChoice(
  tc?: Record<string, unknown>,
): unknown | undefined {
  if (!tc) return undefined;
  const type = String(tc.type ?? "");
  if (type === "auto") return "auto";
  if (type === "any") return "required";
  if (type === "none") return "none";
  if (type === "tool" && typeof tc.name === "string") {
    return { type: "function", function: { name: tc.name } };
  }
  return undefined;
}

function translateAnthropicMessages(
  system:
    string | Array<{ type: string } & Record<string, unknown>> | undefined,
  rawMessages: Array<{
    role: string;
    content: string | Array<{ type: string } & Record<string, unknown>>;
  }>,
): NormalizedChatMessage[] {
  const out: NormalizedChatMessage[] = [];
  if (system) {
    out.push({
      role: "system",
      content: typeof system === "string" ? system : toText(system),
    });
  }
  for (const m of rawMessages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const textParts: string[] = [];
    const toolCalls: unknown[] = [];
    const toolResults: NormalizedChatMessage[] = [];
    for (const block of m.content) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: String(block.id ?? newId("call")),
          type: "function",
          function: {
            name: String(block.name ?? ""),
            arguments:
              typeof block.input === "string"
                ? block.input
                : JSON.stringify(block.input ?? {}),
          },
        });
      } else if (block.type === "tool_result") {
        const resContent = block.content;
        const text =
          typeof resContent === "string"
            ? resContent
            : Array.isArray(resContent)
              ? toText(
                  resContent as Array<
                    { type: string } & Record<string, unknown>
                  >,
                )
              : JSON.stringify(resContent ?? "");
        toolResults.push({
          role: "tool",
          tool_call_id: String(block.tool_use_id ?? ""),
          content: text,
        });
      }
    }
    if (toolCalls.length > 0) {
      out.push({
        role: m.role,
        content: textParts.length > 0 ? textParts.join("") : null,
        tool_calls: toolCalls,
      });
    } else if (textParts.length > 0 || toolResults.length === 0) {
      out.push({ role: m.role, content: textParts.join("") });
    }
    for (const tr of toolResults) out.push(tr);
  }
  return out;
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return {};
  }
}

interface SseHelpers {
  /** Write one SSE frame; returns `false` if client disconnected. */
  send: (line: string) => Promise<boolean>;
  isCancelled: () => boolean;
}

function sseStreamResponse(
  headers: Record<string, string>,
  ctx: ExecutionContext,
  pump: (io: SseHelpers) => Promise<void>,
  onCancel?: () => void,
): Response {
  let cancelled = false;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const enc = new TextEncoder();
  const writer = writable.getWriter();

  const send = async (line: string): Promise<boolean> => {
    if (cancelled) return false;
    try {
      await writer.write(enc.encode(line));
      return true;
    } catch {
      cancelled = true;
      onCancel?.();
      return false;
    }
  };

  ctx.waitUntil(
    (async () => {
      try {
        await pump({ send, isCancelled: () => cancelled });
      } finally {
        try {
          await writer.close();
        } catch {
          /* already closed/aborted */
        }
      }
    })(),
  );

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      ...CORS_HEADERS,
      ...headers,
    },
  });
}

interface ToolRouteDef {
  capability: Capability;
  path:
    | "/v1/tools/search"
    | "/v1/tools/scrape"
    | "/v1/tools/extract"
    | "/v1/tools/crawl"
    | "/v1/tools/map";
  schema:
    | typeof searchRequestSchema
    | typeof scrapeRequestSchema
    | typeof extractRequestSchema
    | typeof crawlRequestSchema
    | typeof mapRequestSchema;
  resourceId: string;
  toNormalized: (
    body: Record<string, unknown>,
    requestId: string,
  ) => NormalizedRequest;
  fromOutcome: (response: unknown) => Record<string, unknown>;
}

const TOOL_ROUTES: ToolRouteDef[] = [
  {
    capability: "web.search",
    path: "/v1/tools/search",
    schema: searchRequestSchema,
    resourceId: "web.search",
    toNormalized: (body, requestId) => {
      const b = body as unknown as z.infer<typeof searchRequestSchema>;
      return {
        kind: "web.search",
        body: {
          requestId,
          query: b.query,
          maxResults: b.maxResults,
          includeDomains: b.includeDomains,
          excludeDomains: b.excludeDomains,
          recencyDays: b.recencyDays,
        },
      };
    },
    fromOutcome: (res) => {
      const r = res as { kind: "web.search"; body: { results: unknown[] } };
      return { object: "search.results", results: r.body.results };
    },
  },
  {
    capability: "web.scrape",
    path: "/v1/tools/scrape",
    schema: scrapeRequestSchema,
    resourceId: "web.scrape",
    toNormalized: (body, requestId) => {
      const b = body as unknown as z.infer<typeof scrapeRequestSchema>;
      return {
        kind: "web.scrape",
        body: {
          requestId,
          url: b.url,
          maxChars: b.maxChars,
          onlyMainContent: b.onlyMainContent,
        },
      };
    },
    fromOutcome: (res) => {
      const r = res as {
        kind: "web.scrape";
        body: { url: string; title?: string; markdown: string };
      };
      return {
        object: "scrape.result",
        url: r.body.url,
        title: r.body.title,
        markdown: r.body.markdown,
      };
    },
  },
  {
    capability: "web.extract",
    path: "/v1/tools/extract",
    schema: extractRequestSchema,
    resourceId: "web.extract",
    toNormalized: (body, requestId) => {
      const b = body as unknown as z.infer<typeof extractRequestSchema>;
      return {
        kind: "web.extract",
        body: { requestId, urls: b.urls, query: b.query },
      };
    },
    fromOutcome: (res) => {
      const r = res as { kind: "web.extract"; body: { results: unknown[] } };
      return { object: "extract.results", results: r.body.results };
    },
  },
  {
    capability: "web.crawl",
    path: "/v1/tools/crawl",
    schema: crawlRequestSchema,
    resourceId: "web.crawl",
    toNormalized: (body, requestId) => {
      const b = body as unknown as z.infer<typeof crawlRequestSchema>;
      return {
        kind: "web.crawl",
        body: {
          requestId,
          url: b.url,
          limit: b.limit,
          includePaths: b.includePaths,
          excludePaths: b.excludePaths,
        },
      };
    },
    fromOutcome: (res) => {
      const r = res as { kind: "web.crawl"; body: { pages: unknown[] } };
      return { object: "crawl.results", pages: r.body.pages };
    },
  },
  {
    capability: "web.map",
    path: "/v1/tools/map",
    schema: mapRequestSchema,
    resourceId: "web.map",
    toNormalized: (body, requestId) => {
      const b = body as unknown as z.infer<typeof mapRequestSchema>;
      return {
        kind: "web.map",
        body: { requestId, url: b.url, limit: b.limit },
      };
    },
    fromOutcome: (res) => {
      const r = res as { kind: "web.map"; body: { links: unknown[] } };
      return { object: "map.results", links: r.body.links };
    },
  },
];

export interface WorkerHandlerDeps {
  fetchImpl?: typeof fetch;
  /** Override stateless random key rotation (e.g. false for deterministic rotation tests). */
  statelessRotation?: boolean;
  /** Override router execution timeout (ms). */
  timeoutMs?: number;
}

export function createWorkerHandler(deps: WorkerHandlerDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function handleChatCompletions(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
    requestId: string,
  ): Promise<Response> {
    const bodyRes = await readJsonBody(request);
    if (!bodyRes.ok) return bodyRes.response;

    const parsed = chatCompletionsSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return json(
        {
          error: {
            message: parsed.error.issues[0]?.message ?? "invalid request",
            type: "invalid_request",
            code: 400,
          },
        },
        400,
      );
    }
    const body = parsed.data;

    let model;
    try {
      model = parseModelString(body.model);
    } catch (e) {
      return json(
        {
          error: {
            message: e instanceof Error ? e.message : String(e),
            type: "invalid_request",
            code: 400,
          },
        },
        400,
      );
    }

    const headerHints = routingHintsFromHeaders(headersRecord(request.headers));
    const requestedTokens = estimateRequestTokens(
      body.messages,
      body.max_tokens ?? body.max_completion_tokens,
    );
    const hint: RoutingHint = {
      provider:
        body.routing?.provider ??
        headerHints.provider ??
        model.providerPin ??
        null,
      account: body.routing?.account ?? headerHints.account ?? null,
      credential: body.routing?.credential ?? headerHints.credential ?? null,
      policy: (body.routing?.policy ??
        headerHints.policy ??
        defaultPolicyOf(env)) as RoutingPolicyName,
      allowCrossProviderFallback:
        body.routing?.allowCrossProviderFallback ?? null,
      estimatedCost: body.routing?.estimatedCost ?? requestedTokens ?? null,
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: model.canonicalResourceId,
      logicalModel: model.logicalModel,
      providerPin: hint.provider,
      allowCrossProviderFallback: hint.allowCrossProviderFallback,
      persistRequestLogs: persistLogsEnabled(env),
    });
    if (!hint.provider && store.resolvedExecution.providerPin) {
      hint.provider = store.resolvedExecution.providerPin;
    }

    const resource =
      (store.resolvedExecution.resourceId
        ? store.getResource(store.resolvedExecution.resourceId)
        : undefined) ??
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, hint.provider);
    if (!resource) {
      return json(
        {
          error: {
            message: `unknown model "${model.logicalModel}"; register resource ${model.canonicalResourceId} first`,
            type: "route_not_found",
            code: 404,
          },
        },
        404,
      );
    }

    const normalized: { kind: "llm.chat"; body: NormalizedChatRequest } = {
      kind: "llm.chat",
      body: {
        requestId,
        messages: body.messages.map((m) => ({
          role: m.role === "developer" ? "system" : m.role,
          content: normalizeMessageContent(m.content),
          ...(m.name ? { name: m.name } : {}),
          ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
          ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        })),
        temperature: body.temperature ?? undefined,
        topP: body.top_p ?? undefined,
        maxTokens: body.max_tokens ?? body.max_completion_tokens ?? undefined,
        stop: body.stop ?? undefined,
        tools: body.tools ?? undefined,
        toolChoice: body.tool_choice ?? undefined,
        parallelToolCalls: body.parallel_tool_calls ?? undefined,
        responseFormat: body.response_format ?? undefined,
        frequencyPenalty: body.frequency_penalty ?? undefined,
        presencePenalty: body.presence_penalty ?? undefined,
        seed: body.seed ?? undefined,
        reasoningEffort: body.reasoning_effort ?? undefined,
        user: body.user ?? undefined,
      },
    };

    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
      statelessRotation: deps.statelessRotation,
      timeoutMs: deps.timeoutMs,
    });

    if (body.stream) {
      let outcome;
      try {
        outcome = await router.executeStream({
          requestId,
          resourceId: resource.id,
          capability: "llm.chat",
          hint,
          normalized,
          requestedTokens,
        });
      } catch (e) {
        ctx.waitUntil(store.flushQuietly(env.DB, requestId));
        return openAIError(e);
      }

      const sseId = `chatcmpl-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const includeUsage = Boolean(body.stream_options?.include_usage);
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async ({ send, isCancelled }) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          let lastFinish: string | null = null;
          let sentRole = false;
          try {
            for await (const chunk of outcome.stream) {
              if (isCancelled()) break;
              fullText += chunk.delta;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.finishReason) lastFinish = chunk.finishReason;
              const delta: Record<string, unknown> = {};
              if (!sentRole) {
                delta.role = "assistant";
                sentRole = true;
              }
              if (chunk.delta) delta.content = chunk.delta;
              if (chunk.reasoningDelta)
                delta.reasoning_content = chunk.reasoningDelta;
              if (chunk.toolCalls?.length) delta.tool_calls = chunk.toolCalls;
              const ok = await send(
                `data: ${JSON.stringify({
                  id: sseId,
                  object: "chat.completion.chunk",
                  created,
                  model: body.model,
                  system_fingerprint: "fp_router",
                  choices: [
                    {
                      index: 0,
                      delta,
                      logprobs: null,
                      finish_reason: chunk.finishReason ?? null,
                    },
                  ],
                })}\n\n`,
              );
              if (!ok) break;
            }
            if (!isCancelled()) {
              if (lastFinish == null) {
                await send(
                  `data: ${JSON.stringify({
                    id: sseId,
                    object: "chat.completion.chunk",
                    created,
                    model: body.model,
                    system_fingerprint: "fp_router",
                    choices: [
                      {
                        index: 0,
                        delta: {},
                        logprobs: null,
                        finish_reason: "stop",
                      },
                    ],
                  })}\n\n`,
                );
              }
              if (includeUsage) {
                const estPrompt = requestedTokens ?? 0;
                const estCompletion = Math.ceil(fullText.length / 4);
                await send(
                  `data: ${JSON.stringify({
                    id: sseId,
                    object: "chat.completion.chunk",
                    created,
                    model: body.model,
                    system_fingerprint: "fp_router",
                    choices: [],
                    usage: usage
                      ? {
                          prompt_tokens: usage.promptTokens,
                          completion_tokens: usage.completionTokens,
                          total_tokens: usage.totalTokens,
                        }
                      : {
                          prompt_tokens: estPrompt,
                          completion_tokens: estCompletion,
                          total_tokens: estPrompt + estCompletion,
                        },
                  })}\n\n`,
                );
              }
              await send("data: [DONE]\n\n");
            }
            outcome.finish({
              fullText,
              usage,
              aborted: false,
              clientAborted: isCancelled(),
            });
          } catch (err) {
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flushQuietly(env.DB, requestId);
          }
        },
        () => outcome.cancel?.(),
      );
    }

    try {
      const outcome = await router.execute({
        requestId,
        resourceId: resource.id,
        capability: "llm.chat",
        hint,
        normalized,
        requestedTokens,
      });
      if (outcome.response.kind !== "llm.chat") {
        throw new Error("adapter returned wrong response kind");
      }
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      const chat = outcome.response.body;
      return json(
        {
          id: `chatcmpl-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          system_fingerprint: "fp_router",
          choices: chat.choices.map((c) => ({
            index: c.index,
            message: {
              ...c.message,
              refusal: null,
            },
            logprobs: null,
            finish_reason: c.finishReason ?? "stop",
          })),
          usage: chat.usage
            ? {
                prompt_tokens: chat.usage.promptTokens,
                completion_tokens: chat.usage.completionTokens,
                total_tokens: chat.usage.totalTokens,
              }
            : {
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
              },
          _router: {
            provider: outcome.route.providerId,
            account: outcome.route.accountId,
            upstreamModel: outcome.route.upstreamId,
            policy: outcome.policy,
            attempts: outcome.attempts,
            reason: outcome.selectionReason,
          },
        },
        200,
        routerHeaders(outcome),
      );
    } catch (e) {
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      return openAIError(e);
    }
  }

  async function handleResponses(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
    requestId: string,
  ): Promise<Response> {
    const bodyRes = await readJsonBody(request);
    if (!bodyRes.ok) return bodyRes.response;
    const parsed = responsesSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return json(
        {
          error: {
            message: parsed.error.issues[0]?.message ?? "invalid request",
            code: "invalid_request",
          },
        },
        400,
      );
    }
    const b = parsed.data;
    let model;
    try {
      model = parseModelString(b.model);
    } catch (e) {
      return json(
        {
          error: {
            message: e instanceof Error ? e.message : String(e),
            code: "invalid_request",
          },
        },
        400,
      );
    }
    const messages = translateResponsesInput(b.input, b.instructions);
    if (messages.length === 0) {
      return openAIErrorJson(400, "input is required", {
        param: "input",
        code: "invalid_request",
      });
    }

    const headerHints = routingHintsFromHeaders(headersRecord(request.headers));
    const estimated = estimateRequestTokens(messages, b.max_output_tokens);
    const hint: RoutingHint = {
      provider:
        b.routing?.provider ??
        headerHints.provider ??
        model.providerPin ??
        null,
      account: b.routing?.account ?? headerHints.account ?? null,
      credential: b.routing?.credential ?? headerHints.credential ?? null,
      policy:
        ((b.routing?.policy ??
          headerHints.policy ??
          defaultPolicyOf(env)) as RoutingPolicyName) ?? null,
      allowCrossProviderFallback: b.routing?.allowCrossProviderFallback ?? null,
      estimatedCost: b.routing?.estimatedCost ?? estimated ?? null,
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: model.canonicalResourceId,
      logicalModel: model.logicalModel,
      providerPin: hint.provider,
      allowCrossProviderFallback: hint.allowCrossProviderFallback,
      persistRequestLogs: persistLogsEnabled(env),
    });
    if (!hint.provider && store.resolvedExecution.providerPin) {
      hint.provider = store.resolvedExecution.providerPin;
    }
    const resource =
      (store.resolvedExecution.resourceId
        ? store.getResource(store.resolvedExecution.resourceId)
        : undefined) ??
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, hint.provider);
    if (!resource) {
      return openAIErrorJson(
        404,
        `unknown model "${model.logicalModel}" — register ${model.canonicalResourceId} first`,
        { param: "model", code: "model_not_found" },
      );
    }

    const responseFormat =
      b.text?.format && typeof b.text.format === "object"
        ? b.text.format
        : undefined;
    const normalized: { kind: "llm.chat"; body: NormalizedChatRequest } = {
      kind: "llm.chat",
      body: {
        requestId,
        messages,
        temperature: b.temperature ?? undefined,
        topP: b.top_p ?? undefined,
        maxTokens: b.max_output_tokens ?? undefined,
        tools: translateResponsesTools(b.tools),
        toolChoice: b.tool_choice ?? undefined,
        parallelToolCalls: b.parallel_tool_calls ?? undefined,
        responseFormat,
        reasoningEffort: b.reasoning?.effort ?? undefined,
        user: b.user ?? undefined,
      },
    };
    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
      statelessRotation: deps.statelessRotation,
      timeoutMs: deps.timeoutMs,
    });

    if (b.stream) {
      let outcome;
      try {
        outcome = await router.executeStream({
          requestId,
          resourceId: resource.id,
          capability: "llm.chat",
          hint,
          normalized,
          requestedTokens: estimated,
        });
      } catch (e) {
        ctx.waitUntil(store.flushQuietly(env.DB, requestId));
        return openAIError(e);
      }
      const rid = `resp_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      const msgId = `msg_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
      const createdAt = Math.floor(Date.now() / 1000);
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async ({ send, isCancelled }) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          let nextOutputIndex = 0;
          let messageOutputIndex: number | null = null;
          const toolCalls = new Map<
            number,
            {
              outputIndex: number;
              itemId: string;
              callId: string;
              name: string;
              arguments: string;
            }
          >();
          const sseEvent = async (type: string, payload: unknown) =>
            send(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
          const baseResponse = (
            status: "in_progress" | "completed",
            output: unknown[] = [],
          ) => ({
            id: rid,
            object: "response",
            created_at: createdAt,
            status,
            error: null,
            incomplete_details: null,
            instructions: b.instructions ?? null,
            model: b.model,
            output,
            parallel_tool_calls: b.parallel_tool_calls ?? true,
            tools: b.tools ?? [],
            tool_choice: b.tool_choice ?? "auto",
            usage: usage
              ? {
                  input_tokens: usage.promptTokens,
                  output_tokens: usage.completionTokens,
                  total_tokens: usage.totalTokens,
                }
              : null,
          });
          const ensureMessageStarted = async () => {
            if (messageOutputIndex !== null) return true;
            messageOutputIndex = nextOutputIndex++;
            const ok1 = await sseEvent("response.output_item.added", {
              type: "response.output_item.added",
              output_index: messageOutputIndex,
              item: {
                type: "message",
                id: msgId,
                status: "in_progress",
                role: "assistant",
                content: [],
              },
            });
            if (!ok1) return false;
            return sseEvent("response.content_part.added", {
              type: "response.content_part.added",
              item_id: msgId,
              output_index: messageOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            });
          };
          try {
            await sseEvent("response.created", {
              type: "response.created",
              response: baseResponse("in_progress"),
            });
            await sseEvent("response.in_progress", {
              type: "response.in_progress",
              response: baseResponse("in_progress"),
            });
            for await (const chunk of outcome.stream) {
              if (isCancelled()) break;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.delta) {
                fullText += chunk.delta;
                if (!(await ensureMessageStarted())) break;
                const ok = await sseEvent("response.output_text.delta", {
                  type: "response.output_text.delta",
                  item_id: msgId,
                  output_index: messageOutputIndex,
                  content_index: 0,
                  delta: chunk.delta,
                });
                if (!ok) break;
              }
              if (chunk.toolCalls?.length) {
                for (const rawTc of chunk.toolCalls) {
                  const tc = rawTc as {
                    index?: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  };
                  const idx = typeof tc.index === "number" ? tc.index : 0;
                  let state = toolCalls.get(idx);
                  if (!state) {
                    state = {
                      outputIndex: nextOutputIndex++,
                      itemId: `fc_${newId("item")}`,
                      callId: tc.id ?? newId("call"),
                      name: tc.function?.name ?? "",
                      arguments: "",
                    };
                    toolCalls.set(idx, state);
                    const ok = await sseEvent("response.output_item.added", {
                      type: "response.output_item.added",
                      output_index: state.outputIndex,
                      item: {
                        type: "function_call",
                        id: state.itemId,
                        call_id: state.callId,
                        name: state.name,
                        arguments: "",
                        status: "in_progress",
                      },
                    });
                    if (!ok) break;
                  } else {
                    if (tc.id && !state.callId) state.callId = tc.id;
                    if (tc.function?.name) state.name += tc.function.name;
                  }
                  const argDelta = tc.function?.arguments ?? "";
                  if (argDelta) {
                    state.arguments += argDelta;
                    const ok = await sseEvent(
                      "response.function_call_arguments.delta",
                      {
                        type: "response.function_call_arguments.delta",
                        item_id: state.itemId,
                        output_index: state.outputIndex,
                        delta: argDelta,
                      },
                    );
                    if (!ok) break;
                  }
                }
              }
            }
            if (!isCancelled()) {
              const completedItems: Array<{
                outputIndex: number;
                item: Record<string, unknown>;
              }> = [];
              if (messageOutputIndex === null && toolCalls.size === 0) {
                await ensureMessageStarted();
              }
              if (messageOutputIndex !== null) {
                await sseEvent("response.output_text.done", {
                  type: "response.output_text.done",
                  item_id: msgId,
                  output_index: messageOutputIndex,
                  content_index: 0,
                  text: fullText,
                });
                await sseEvent("response.content_part.done", {
                  type: "response.content_part.done",
                  item_id: msgId,
                  output_index: messageOutputIndex,
                  content_index: 0,
                  part: {
                    type: "output_text",
                    text: fullText,
                    annotations: [],
                  },
                });
                const finalMsg = {
                  type: "message",
                  id: msgId,
                  status: "completed",
                  role: "assistant",
                  content: [
                    { type: "output_text", text: fullText, annotations: [] },
                  ],
                };
                await sseEvent("response.output_item.done", {
                  type: "response.output_item.done",
                  output_index: messageOutputIndex,
                  item: finalMsg,
                });
                completedItems.push({
                  outputIndex: messageOutputIndex,
                  item: finalMsg,
                });
              }
              for (const state of toolCalls.values()) {
                const finalArgs = state.arguments || "{}";
                await sseEvent("response.function_call_arguments.done", {
                  type: "response.function_call_arguments.done",
                  item_id: state.itemId,
                  output_index: state.outputIndex,
                  arguments: finalArgs,
                });
                const finalCall = {
                  type: "function_call",
                  id: state.itemId,
                  call_id: state.callId,
                  name: state.name,
                  arguments: finalArgs,
                  status: "completed",
                };
                await sseEvent("response.output_item.done", {
                  type: "response.output_item.done",
                  output_index: state.outputIndex,
                  item: finalCall,
                });
                completedItems.push({
                  outputIndex: state.outputIndex,
                  item: finalCall,
                });
              }
              completedItems.sort((a, b) => a.outputIndex - b.outputIndex);
              await sseEvent("response.completed", {
                type: "response.completed",
                response: baseResponse(
                  "completed",
                  completedItems.map((x) => x.item),
                ),
              });
            }
            outcome.finish({
              fullText,
              usage,
              aborted: false,
              clientAborted: isCancelled(),
            });
          } catch (err) {
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flushQuietly(env.DB, requestId);
          }
        },
        () => outcome.cancel?.(),
      );
    }

    try {
      const outcome = await router.execute({
        requestId,
        resourceId: resource.id,
        capability: "llm.chat",
        hint,
        normalized,
        requestedTokens: estimated,
      });
      if (outcome.response.kind !== "llm.chat") {
        throw new Error("adapter returned wrong response kind");
      }
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      const choice = outcome.response.body.choices[0];
      const text = outcome.response.body.choices
        .map((c) => c.message.content ?? "")
        .join("");
      const u = outcome.response.body.usage;
      const outputItems: unknown[] = [];
      if (text || !choice?.message.tool_calls?.length) {
        outputItems.push({
          type: "message",
          id: `msg_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`,
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        });
      }
      if (Array.isArray(choice?.message.tool_calls)) {
        for (const rawTc of choice.message.tool_calls) {
          const tc = rawTc as {
            id?: string;
            function?: { name?: string; arguments?: string };
          };
          outputItems.push({
            type: "function_call",
            id: `fc_${newId("item")}`,
            call_id: tc.id ?? newId("call"),
            name: tc.function?.name ?? "",
            arguments: tc.function?.arguments ?? "{}",
            status: "completed",
          });
        }
      }
      return json(
        {
          id: `resp_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`,
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          model: b.model,
          status: "completed",
          error: null,
          incomplete_details: null,
          instructions: b.instructions ?? null,
          output: outputItems,
          output_text: text,
          parallel_tool_calls: b.parallel_tool_calls ?? true,
          tools: b.tools ?? [],
          tool_choice: b.tool_choice ?? "auto",
          usage: u
            ? {
                input_tokens: u.promptTokens,
                output_tokens: u.completionTokens,
                total_tokens: u.totalTokens,
              }
            : {
                input_tokens: 0,
                output_tokens: 0,
                total_tokens: 0,
              },
          _router: {
            provider: outcome.route.providerId,
            account: outcome.route.accountId,
            upstreamModel: outcome.route.upstreamId,
            policy: outcome.policy,
            attempts: outcome.attempts,
            reason: outcome.selectionReason,
          },
        },
        200,
        routerHeaders(outcome),
      );
    } catch (e) {
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      return openAIError(e);
    }
  }

  async function handleMessages(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
    requestId: string,
  ): Promise<Response> {
    const bodyRes = await readJsonBody(request);
    if (!bodyRes.ok) return bodyRes.response;
    const parsed = messagesSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: parsed.error.issues[0]?.message ?? "invalid request",
          },
        },
        400,
      );
    }
    const b = parsed.data;
    let model;
    try {
      model = parseModelString(b.model);
    } catch (e) {
      return json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: e instanceof Error ? e.message : String(e),
          },
        },
        400,
      );
    }

    const messages = translateAnthropicMessages(b.system, b.messages);
    const estimated = estimateRequestTokens(messages, b.max_tokens);
    const headerHints = routingHintsFromHeaders(headersRecord(request.headers));
    const hint: RoutingHint = {
      provider: headerHints.provider ?? model.providerPin ?? null,
      account: headerHints.account ?? null,
      credential: headerHints.credential ?? null,
      policy:
        ((headerHints.policy ?? defaultPolicyOf(env)) as RoutingPolicyName) ??
        null,
      estimatedCost: estimated,
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: model.canonicalResourceId,
      logicalModel: model.logicalModel,
      providerPin: hint.provider,
      persistRequestLogs: persistLogsEnabled(env),
    });
    if (!hint.provider && store.resolvedExecution.providerPin) {
      hint.provider = store.resolvedExecution.providerPin;
    }
    const resource =
      (store.resolvedExecution.resourceId
        ? store.getResource(store.resolvedExecution.resourceId)
        : undefined) ??
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, hint.provider);
    if (!resource) {
      return json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: `unknown model "${model.logicalModel}" — register ${model.canonicalResourceId} first`,
          },
        },
        404,
      );
    }

    const normalized: { kind: "llm.chat"; body: NormalizedChatRequest } = {
      kind: "llm.chat",
      body: {
        requestId,
        messages,
        temperature: b.temperature,
        topP: b.top_p,
        stop: b.stop_sequences,
        maxTokens: b.max_tokens,
        tools: translateAnthropicTools(b.tools),
        toolChoice: translateAnthropicToolChoice(b.tool_choice),
      },
    };
    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
      statelessRotation: deps.statelessRotation,
      timeoutMs: deps.timeoutMs,
    });

    if (b.stream) {
      let outcome;
      try {
        outcome = await router.executeStream({
          requestId,
          resourceId: resource.id,
          capability: "llm.chat",
          hint,
          normalized,
          requestedTokens: estimated,
        });
      } catch (e) {
        ctx.waitUntil(store.flushQuietly(env.DB, requestId));
        return anthropicError(e);
      }
      const mid = `msg-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async ({ send, isCancelled }) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          let finishReason: string | null = null;
          let nextBlockIndex = 0;
          let textBlockIndex: number | null = null;
          const toolBlocks = new Map<
            number,
            { blockIndex: number; id: string; name: string }
          >();
          const event = async (type: string, extra: unknown) =>
            send(`event: ${type}\ndata: ${JSON.stringify(extra)}\n\n`);
          try {
            await event("message_start", {
              type: "message_start",
              message: {
                id: mid,
                type: "message",
                role: "assistant",
                model: b.model,
                content: [],
                stop_reason: null,
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            });
            for await (const chunk of outcome.stream) {
              if (isCancelled()) break;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.finishReason) finishReason = chunk.finishReason;
              if (chunk.delta) {
                fullText += chunk.delta;
                if (textBlockIndex === null) {
                  textBlockIndex = nextBlockIndex++;
                  await event("content_block_start", {
                    type: "content_block_start",
                    index: textBlockIndex,
                    content_block: { type: "text", text: "" },
                  });
                }
                const ok = await event("content_block_delta", {
                  type: "content_block_delta",
                  index: textBlockIndex,
                  delta: { type: "text_delta", text: chunk.delta },
                });
                if (!ok) break;
              }
              if (chunk.toolCalls?.length) {
                for (const rawTc of chunk.toolCalls) {
                  const tc = rawTc as {
                    index?: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  };
                  const idx = typeof tc.index === "number" ? tc.index : 0;
                  let block = toolBlocks.get(idx);
                  if (!block) {
                    block = {
                      blockIndex: nextBlockIndex++,
                      id: tc.id ?? newId("toolu"),
                      name: tc.function?.name ?? "",
                    };
                    toolBlocks.set(idx, block);
                    await event("content_block_start", {
                      type: "content_block_start",
                      index: block.blockIndex,
                      content_block: {
                        type: "tool_use",
                        id: block.id,
                        name: block.name,
                        input: {},
                      },
                    });
                  }
                  if (tc.function?.arguments) {
                    const ok = await event("content_block_delta", {
                      type: "content_block_delta",
                      index: block.blockIndex,
                      delta: {
                        type: "input_json_delta",
                        partial_json: tc.function.arguments,
                      },
                    });
                    if (!ok) break;
                  }
                }
              }
            }
            if (!isCancelled()) {
              if (textBlockIndex === null && toolBlocks.size === 0) {
                textBlockIndex = nextBlockIndex++;
                await event("content_block_start", {
                  type: "content_block_start",
                  index: textBlockIndex,
                  content_block: { type: "text", text: "" },
                });
              }
              if (textBlockIndex !== null) {
                await event("content_block_stop", {
                  type: "content_block_stop",
                  index: textBlockIndex,
                });
              }
              for (const block of toolBlocks.values()) {
                await event("content_block_stop", {
                  type: "content_block_stop",
                  index: block.blockIndex,
                });
              }
              const stopReason =
                toolBlocks.size > 0 || finishReason === "tool_calls"
                  ? "tool_use"
                  : finishReason === "length"
                    ? "max_tokens"
                    : "end_turn";
              await event("message_delta", {
                type: "message_delta",
                delta: { stop_reason: stopReason },
                usage: {
                  output_tokens:
                    usage?.completionTokens ?? Math.ceil(fullText.length / 4),
                },
              });
              await event("message_stop", { type: "message_stop" });
            }
            outcome.finish({
              fullText,
              usage,
              aborted: false,
              clientAborted: isCancelled(),
            });
          } catch (err) {
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flushQuietly(env.DB, requestId);
          }
        },
        () => outcome.cancel?.(),
      );
    }

    try {
      const outcome = await router.execute({
        requestId,
        resourceId: resource.id,
        capability: "llm.chat",
        hint,
        normalized,
        requestedTokens: estimated,
      });
      if (outcome.response.kind !== "llm.chat") {
        throw new Error("adapter returned wrong response kind");
      }
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      const choice = outcome.response.body.choices[0];
      const text = outcome.response.body.choices
        .map((c) => c.message.content ?? "")
        .join("");
      const finish = choice?.finishReason;
      const u = outcome.response.body.usage;
      const contentBlocks: unknown[] = [];
      if (text || !choice?.message.tool_calls?.length) {
        contentBlocks.push({ type: "text", text });
      }
      if (Array.isArray(choice?.message.tool_calls)) {
        for (const rawTc of choice.message.tool_calls) {
          const tc = rawTc as {
            id?: string;
            function?: { name?: string; arguments?: string };
          };
          contentBlocks.push({
            type: "tool_use",
            id: tc.id ?? newId("toolu"),
            name: tc.function?.name ?? "",
            input: safeJsonParseObject(tc.function?.arguments ?? "{}"),
          });
        }
      }
      const stopReason =
        choice?.message.tool_calls?.length || finish === "tool_calls"
          ? "tool_use"
          : finish === "length"
            ? "max_tokens"
            : "end_turn";
      return json(
        {
          id: `msg-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`,
          type: "message",
          role: "assistant",
          model: b.model,
          content: contentBlocks,
          stop_reason: stopReason,
          usage: {
            input_tokens: u?.promptTokens ?? 0,
            output_tokens: u?.completionTokens ?? 0,
          },
          _router: {
            provider: outcome.route.providerId,
            account: outcome.route.accountId,
            upstreamModel: outcome.route.upstreamId,
            policy: outcome.policy,
            attempts: outcome.attempts,
            reason: outcome.selectionReason,
          },
        },
        200,
        routerHeaders(outcome),
      );
    } catch (e) {
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      return anthropicError(e);
    }
  }

  async function handleTool(
    def: ToolRouteDef,
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
    requestId: string,
  ): Promise<Response> {
    const bodyRes = await readJsonBody(request);
    if (!bodyRes.ok) return bodyRes.response;
    const parsed = def.schema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return json(
        {
          error: {
            message: parsed.error.issues[0]?.message ?? "invalid request",
            type: "invalid_request",
            code: 400,
          },
        },
        400,
      );
    }
    const body = parsed.data as unknown as {
      routing?: RoutingHint;
    } & Record<string, unknown>;
    const headerHints = routingHintsFromHeaders(headersRecord(request.headers));
    const hint: RoutingHint = {
      provider: body.routing?.provider ?? headerHints.provider ?? null,
      account: body.routing?.account ?? headerHints.account ?? null,
      credential: body.routing?.credential ?? headerHints.credential ?? null,
      policy: (body.routing?.policy ??
        headerHints.policy ??
        defaultPolicyOf(env)) as RoutingPolicyName,
      allowCrossProviderFallback:
        body.routing?.allowCrossProviderFallback ?? null,
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: def.resourceId,
      providerPin: hint.provider,
      allowCrossProviderFallback: hint.allowCrossProviderFallback,
      persistRequestLogs: persistLogsEnabled(env),
    });
    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
      statelessRotation: deps.statelessRotation,
      timeoutMs: deps.timeoutMs,
    });

    try {
      const outcome = await router.execute({
        requestId,
        resourceId: def.resourceId,
        capability: def.capability,
        hint,
        normalized: def.toNormalized(body, requestId),
      });
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      return json(
        {
          ...def.fromOutcome(outcome.response),
          _router: {
            provider: outcome.route.providerId,
            account: outcome.route.accountId,
            policy: outcome.policy,
            attempts: outcome.attempts,
            reason: outcome.selectionReason,
          },
        },
        200,
        routerHeaders(outcome),
      );
    } catch (e) {
      ctx.waitUntil(store.flushQuietly(env.DB, requestId));
      return openAIError(e);
    }
  }

  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      // Collapse duplicate slashes (e.g. n8n `baseURL + "/models"` when baseURL ends with `/`)
      // and allow OpenAI paths with or without `/v1` prefix.
      const normalizedPath =
        url.pathname.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
      const pathname =
        normalizedPath === "/models" ||
        normalizedPath.startsWith("/models/") ||
        normalizedPath === "/chat/completions" ||
        normalizedPath === "/responses" ||
        normalizedPath === "/messages"
          ? `/v1${normalizedPath}`
          : normalizedPath;
      const requestId = newId("req");

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      try {
        if (pathname === "/healthz" && request.method === "GET") {
          try {
            await env.DB.prepare("SELECT 1").first();
            return json({ ok: true, db: "connected" });
          } catch {
            return json({ ok: false, db: "error" }, 503);
          }
        }

        if (pathname.startsWith("/v1/") || pathname.startsWith("/api/")) {
          const ok = await verifyApiKey(request, env);
          if (!ok) {
            return json(
              {
                error: {
                  message: "invalid api key",
                  type: "invalid_request_error",
                  code: 401,
                },
              },
              401,
            );
          }
        }

        // -------- Public OpenAI / Protocol / Tool Routes --------
        if (pathname === "/v1/models" && request.method === "GET") {
          const [providerRows, autoFreeRows] = await env.DB.batch<
            Record<string, unknown>
          >([
            env.DB.prepare(
              `SELECT
                 pr.provider_id,
                 pr.upstream_id,
                 pr.capabilities,
                 MIN(pr.created_at) AS created_at
               FROM provider_resources pr
               INNER JOIN resources r ON r.id = pr.resource_id AND r.kind = 'llm_model'
               INNER JOIN providers p ON p.id = pr.provider_id AND p.enabled = 1
               WHERE pr.enabled = 1
                 AND pr.resource_id != ?
                 AND EXISTS (
                   SELECT 1
                   FROM accounts a
                   INNER JOIN credentials c ON c.account_id = a.id AND c.status = 'active'
                   WHERE a.provider_id = p.id AND a.enabled = 1
                 )
               GROUP BY pr.provider_id, pr.upstream_id
               ORDER BY pr.provider_id ASC, pr.upstream_id ASC`,
            ).bind(AUTO_FREE_RESOURCE_ID),
            env.DB.prepare(
              `SELECT r.id, r.capabilities, r.created_at
               FROM resources r
               WHERE r.id = ?
                 AND EXISTS (
                   SELECT 1
                   FROM provider_resources pr
                   INNER JOIN providers p ON p.id = pr.provider_id AND p.enabled = 1
                   INNER JOIN accounts a ON a.provider_id = p.id AND a.enabled = 1
                   INNER JOIN credentials c ON c.account_id = a.id AND c.status = 'active'
                   WHERE pr.resource_id = r.id AND pr.enabled = 1
                 )
               LIMIT 1`,
            ).bind(AUTO_FREE_RESOURCE_ID),
          ]);

          const seen = new Set<string>();
          const data: Array<{
            id: string;
            object: "model";
            created: number;
            owned_by: string;
            capabilities: unknown;
          }> = [];

          const autoRow = autoFreeRows?.results?.[0];
          if (autoRow) {
            seen.add("auto:free");
            data.push({
              id: "auto:free",
              object: "model",
              created: toUnixSeconds(String(autoRow.created_at ?? "")),
              owned_by: "router",
              capabilities: JSON.parse(
                String(autoRow.capabilities ?? "[]") || "[]",
              ),
            });
          }

          for (const r of providerRows?.results ?? []) {
            const providerId = String(r.provider_id);
            const upstreamId = String(r.upstream_id);
            const id = formatProviderModelId(providerId, upstreamId);
            if (seen.has(id)) continue;
            seen.add(id);
            data.push({
              id,
              object: "model",
              created: toUnixSeconds(String(r.created_at ?? "")),
              owned_by: providerId,
              capabilities: JSON.parse(String(r.capabilities ?? "[]") || "[]"),
            });
          }

          return json({ object: "list", data });
        }

        if (pathname.startsWith("/v1/models/") && request.method === "GET") {
          const decoded = decodeSegment(pathname.slice("/v1/models/".length));
          if (!decoded.ok) return decoded.response;
          const rawModel = decoded.value;
          let parsedModel;
          try {
            parsedModel = parseModelString(rawModel);
          } catch {
            return openAIErrorJson(404, `model '${rawModel}' not found`, {
              param: "model",
              code: "model_not_found",
            });
          }

          let row: {
            id: string;
            capabilities: string;
            created_at: string;
          } | null = null;
          let resolvedOwner: string | null = parsedModel.providerPin;

          // Check `provider/<model-id>` slash-prefixed provider model ID first.
          if (!parsedModel.providerPin) {
            const slash = splitSlashProviderCandidate(parsedModel.logicalModel);
            if (slash) {
              const slashMatch = await env.DB.prepare(
                `SELECT r.id, r.capabilities, r.created_at, pr.provider_id
                 FROM provider_resources pr
                 INNER JOIN resources r ON r.id = pr.resource_id AND r.kind = 'llm_model'
                 WHERE pr.provider_id = ?
                   AND pr.enabled = 1
                   AND pr.resource_id != ?
                   AND (LOWER(pr.upstream_id) = ? OR LOWER(pr.upstream_id) = ? OR pr.resource_id = ?)
                 LIMIT 1`,
              )
                .bind(
                  slash.provider,
                  AUTO_FREE_RESOURCE_ID,
                  slash.model.toLowerCase(),
                  parsedModel.logicalModel.toLowerCase(),
                  toCanonicalId(slash.model),
                )
                .first<{
                  id: string;
                  capabilities: string;
                  created_at: string;
                  provider_id: string;
                }>();
              if (slashMatch) {
                row = slashMatch;
                resolvedOwner = slashMatch.provider_id;
              }
            }
          }

          if (!row) {
            row = await env.DB.prepare(
              "SELECT id, capabilities, created_at FROM resources WHERE id = ? AND kind = 'llm_model'",
            )
              .bind(parsedModel.canonicalResourceId)
              .first<{
                id: string;
                capabilities: string;
                created_at: string;
              }>();
          }

          if (!row) {
            const prMatch = await env.DB.prepare(
              parsedModel.providerPin
                ? "SELECT resource_id FROM provider_resources WHERE LOWER(upstream_id) = ? AND provider_id = ? AND enabled = 1 LIMIT 1"
                : "SELECT resource_id FROM provider_resources WHERE LOWER(upstream_id) = ? AND enabled = 1 LIMIT 1",
            )
              .bind(
                ...(parsedModel.providerPin
                  ? [
                      parsedModel.logicalModel.toLowerCase(),
                      parsedModel.providerPin,
                    ]
                  : [parsedModel.logicalModel.toLowerCase()]),
              )
              .first<{ resource_id: string }>();
            if (prMatch) {
              row = await env.DB.prepare(
                "SELECT id, capabilities, created_at FROM resources WHERE id = ? AND kind = 'llm_model'",
              )
                .bind(prMatch.resource_id)
                .first<{
                  id: string;
                  capabilities: string;
                  created_at: string;
                }>();
            }
          }

          if (row && parsedModel.providerPin) {
            const mapped = await env.DB.prepare(
              "SELECT 1 FROM provider_resources WHERE resource_id = ? AND provider_id = ? AND enabled = 1 LIMIT 1",
            )
              .bind(row.id, parsedModel.providerPin)
              .first();
            if (!mapped) row = null;
          }

          if (!row) {
            return openAIErrorJson(404, `model '${rawModel}' not found`, {
              param: "model",
              code: "model_not_found",
            });
          }
          return json({
            id: rawModel,
            object: "model",
            created: toUnixSeconds(row.created_at),
            owned_by: resolvedOwner ?? "router",
            capabilities: JSON.parse(row.capabilities || "[]"),
          });
        }

        if (pathname === "/v1/chat/completions" && request.method === "POST") {
          return await handleChatCompletions(request, env, ctx, requestId);
        }

        if (pathname === "/v1/responses" && request.method === "POST") {
          return await handleResponses(request, env, ctx, requestId);
        }

        if (pathname === "/v1/messages" && request.method === "POST") {
          return await handleMessages(request, env, ctx, requestId);
        }

        if (request.method === "POST") {
          const toolDef = TOOL_ROUTES.find((d) => d.path === pathname);
          if (toolDef) {
            return await handleTool(toolDef, request, env, ctx, requestId);
          }
        }

        // -------- Admin / Key-Sync / Observability Routes --------
        if (
          pathname === "/api/admin/import-json" &&
          request.method === "POST"
        ) {
          const bodyRes = await readJsonBody(request, MAX_IMPORT_BYTES);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = importJsonSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid payload",
                  type: "invalid_request",
                  code: 400,
                },
              },
              400,
            );
          }
          const masterKey = requireMasterKey(env.MASTER_KEY);
          const store = await D1SnapshotStore.loadAll(env.DB, {
            masterKey,
            decryptCredentials: true,
          });
          let summary;
          try {
            summary = await importKeysIntoStore({
              store,
              masterKey,
              input: parsed.data,
              fetchImpl,
            });
          } catch (err) {
            return json(
              {
                error: {
                  message: err instanceof Error ? err.message : String(err),
                  type: "invalid_request",
                  code: 400,
                },
              },
              400,
            );
          }
          await store.flush(env.DB);
          console.log(
            JSON.stringify({
              event: "admin.import_json",
              requestId,
              added: summary.credentialsAdded,
              skipped: summary.credentialsSkipped,
              routesMapped: summary.routesMapped,
            }),
          );
          return json({ ok: true, ...summary });
        }

        if (
          pathname === "/api/admin/sync-models" &&
          request.method === "POST"
        ) {
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = syncModelsSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid payload",
                  code: 400,
                },
              },
              400,
            );
          }
          const masterKey = requireMasterKey(env.MASTER_KEY);
          const store = await D1SnapshotStore.loadAll(env.DB, {
            masterKey,
          });
          const summary = await syncProviderModels({
            store,
            fetchImpl,
            decryptSecret: store.decryptSecret,
            extraHeaders: EXTRA_HEADERS,
            providers: parsed.data?.providers,
            skipProprietary: parsed.data?.skipProprietary ?? true,
            freeOnlyProviders: parsed.data?.freeOnlyProviders ?? ["openrouter"],
            blockPatterns: parsed.data?.blockPatterns,
          });
          await store.flush(env.DB);
          console.log(
            JSON.stringify({
              event: "admin.sync_models",
              requestId,
              mapped: summary.mapped,
              pruned: summary.pruned,
              filtered: summary.filtered,
              skipped: summary.skipped,
            }),
          );
          return json({ ok: true, ...summary });
        }

        if (pathname === "/api/admin/simulate" && request.method === "POST") {
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = simulateSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid request",
                  code: 400,
                },
              },
              400,
            );
          }
          const b = parsed.data;
          let resourceId = b.resource ?? "";
          let logicalModel: string | undefined;
          let parsedPin: string | null = null;
          if (b.model) {
            try {
              const pm = parseModelString(b.model);
              resourceId = pm.canonicalResourceId;
              logicalModel = pm.logicalModel;
              parsedPin = pm.providerPin;
            } catch (e) {
              return json(
                {
                  error: {
                    message: e instanceof Error ? e.message : String(e),
                    code: 400,
                  },
                },
                400,
              );
            }
          }
          const capability: Capability =
            b.capability ??
            (resourceId.startsWith("web.")
              ? (resourceId as Capability)
              : "llm.chat");
          const hint: RoutingHint = {
            provider: b.provider ?? parsedPin ?? null,
            account: b.account ?? null,
            credential: b.credential ?? null,
            policy: (b.policy ?? defaultPolicyOf(env)) as RoutingPolicyName,
            allowCrossProviderFallback: b.allowCrossProviderFallback ?? null,
            estimatedCost: b.estimatedCost ?? b.requestedTokens ?? null,
          };
          const store = await D1SnapshotStore.loadForExecution(
            env.DB,
            undefined,
            {
              resourceId,
              logicalModel,
              providerPin: hint.provider,
              allowCrossProviderFallback: hint.allowCrossProviderFallback,
              persistRequestLogs: false,
            },
          );
          if (!hint.provider && store.resolvedExecution.providerPin) {
            hint.provider = store.resolvedExecution.providerPin;
          }
          const resolvedResource =
            (store.resolvedExecution.resourceId
              ? store.getResource(store.resolvedExecution.resourceId)
              : undefined) ??
            store.getResource(resourceId) ??
            (logicalModel
              ? store.resolveResourceByModel(logicalModel, hint.provider)
              : undefined);
          if (!resolvedResource) {
            return json(
              {
                error: {
                  message: `unknown resource: ${b.model ?? b.resource}`,
                  code: 404,
                },
              },
              404,
            );
          }
          const router = createWorkerRouter(store, {
            defaultPolicy: defaultPolicyOf(env),
            fetchImpl,
            statelessRotation: false,
          });
          const result = router.candidates(
            resolvedResource.id,
            capability,
            hint,
            b.requestedTokens ?? null,
          );
          return json({
            ok: true,
            resourceId: resolvedResource.id,
            capability,
            policy: router.resolvePolicy(hint),
            eligible: result.eligible.map((c) => ({
              routeId: c.route.routeId,
              provider: c.route.providerId,
              account: c.route.accountId,
              credentialId: c.route.credentialId,
              upstreamId: c.route.upstreamId,
              score: +c.score.toFixed(4),
              reason: c.reason,
              details: c.details,
            })),
            filtered: result.filtered.map((f) => ({
              routeId: f.route.routeId,
              provider: f.route.providerId,
              account: f.route.accountId,
              credentialId: f.route.credentialId,
              upstreamId: f.route.upstreamId,
              reason: f.reason,
            })),
          });
        }

        if (pathname === "/api/admin/requests" && request.method === "GET") {
          const limitRaw = Number(url.searchParams.get("limit") ?? 50);
          const limit = Number.isFinite(limitRaw)
            ? Math.min(200, Math.max(1, Math.floor(limitRaw)))
            : 50;
          const statusFilter = url.searchParams.get("status");
          const providerFilter = url.searchParams
            .get("provider")
            ?.toLowerCase();
          const clauses: string[] = [];
          const params: Array<string | number> = [];
          if (statusFilter === "success" || statusFilter === "error") {
            clauses.push("status = ?");
            params.push(statusFilter);
          }
          if (providerFilter) {
            clauses.push("selected_provider_id = ?");
            params.push(providerFilter);
          }
          const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
          const rows = await env.DB.prepare(
            `SELECT * FROM request_logs ${where} ORDER BY created_at DESC LIMIT ?`,
          )
            .bind(...params, limit)
            .all<Record<string, unknown>>();
          return json({
            ok: true,
            requests: (rows.results ?? []).map(mapRequestLogRow),
          });
        }

        if (pathname === "/api/admin/status" && request.method === "GET") {
          const masterKey = requireMasterKey(env.MASTER_KEY);
          const store = await D1SnapshotStore.loadAll(env.DB, {
            masterKey,
            decryptCredentials: true,
            requestLogLimit: 25,
          });
          const nowMs = Date.now();
          const providers = store.listProviders().map((p) => ({
            id: p.id,
            displayName: p.displayName,
            baseUrl: p.baseUrl ?? null,
            enabled: p.enabled,
            priority: p.priority,
            modelCount: store.listProviderResources(undefined, p.id).length,
          }));
          const credentials = store.listCredentials().map((c) => {
            const pt = store.tryGetDecryptedSecret(c.secretEncrypted);
            const cooldown = store.keyCooldownUntil(c.id, nowMs);
            return {
              id: c.id,
              providerId: c.providerId,
              accountId: c.accountId,
              label: c.label ?? null,
              status: c.status,
              hint: pt ? maskSecretHint(pt) : "••••",
              cooldownUntil: cooldown?.until ?? null,
              cooldownReason: cooldown?.errorClass ?? null,
              lastValidatedAt: c.lastValidatedAt ?? null,
              quotas: store.listQuotaWindows(c.id),
            };
          });
          return json({
            ok: true,
            defaultPolicy: defaultPolicyOf(env),
            counts: {
              providers: providers.length,
              accounts: store.listAccounts().length,
              credentials: credentials.length,
              resources: store.listResources().length,
              providerResources: store.listProviderResources().length,
            },
            providers,
            credentials,
            recentRequests: store.listRequestLogs(25),
          });
        }

        if (
          pathname.startsWith("/api/admin/providers/") &&
          request.method === "PATCH"
        ) {
          const decoded = decodeSegment(
            pathname.slice("/api/admin/providers/".length),
          );
          if (!decoded.ok) return decoded.response;
          const providerId = decoded.value.toLowerCase();
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = providerPatchSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid patch",
                  code: 400,
                },
              },
              400,
            );
          }
          if (parsed.data.baseUrl) {
            try {
              validateWorkerBaseUrl(parsed.data.baseUrl);
            } catch (err) {
              return json(
                {
                  error: {
                    message: err instanceof Error ? err.message : String(err),
                    code: 400,
                  },
                },
                400,
              );
            }
          }
          const store = await D1SnapshotStore.loadAll(env.DB);
          const existing = store.getProvider(providerId);
          if (!existing) {
            return json(
              {
                error: {
                  message: `provider not found: ${providerId}`,
                  code: 404,
                },
              },
              404,
            );
          }
          const updated = store.upsertProvider({
            id: existing.id,
            displayName: parsed.data.displayName ?? existing.displayName,
            baseUrl:
              parsed.data.baseUrl !== undefined
                ? parsed.data.baseUrl
                : existing.baseUrl,
            enabled: parsed.data.enabled ?? existing.enabled,
            priority: parsed.data.priority ?? existing.priority,
            metadata: existing.metadata,
          });
          await store.flush(env.DB);
          return json({ ok: true, provider: updated });
        }

        if (
          pathname === "/api/admin/cooldowns/clear" &&
          request.method === "POST"
        ) {
          const now = nowIso();
          await env.DB.prepare(
            "UPDATE health_snapshots SET cooldown_until = NULL, consecutive_failures = 0, updated_at = ? WHERE cooldown_until IS NOT NULL",
          )
            .bind(now)
            .run();
          return json({ ok: true, clearedAt: now });
        }

        if (
          pathname.startsWith("/api/admin/keys/") &&
          pathname.endsWith("/clear-cooldown") &&
          request.method === "POST"
        ) {
          const rawId = pathname.slice(
            "/api/admin/keys/".length,
            -"/clear-cooldown".length,
          );
          const decoded = decodeSegment(rawId);
          if (!decoded.ok) return decoded.response;
          const credId = decoded.value;
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const reactivate = Boolean(
            (bodyRes.data as { reactivate?: unknown } | null)?.reactivate,
          );
          const store = await D1SnapshotStore.loadAll(env.DB);
          const existing = store.getCredential(credId);
          if (!existing) {
            return json(
              { error: { message: `key not found: ${credId}`, code: 404 } },
              404,
            );
          }
          store.clearCooldown(credId);
          if (reactivate && existing.status === "invalid") {
            store.updateCredentialStatus(credId, "active");
          }
          await store.flush(env.DB);
          const updated = store.getCredential(credId)!;
          return json({
            ok: true,
            credentialId: credId,
            status: updated.status,
          });
        }

        if (
          pathname.startsWith("/api/admin/keys/") &&
          (request.method === "PATCH" || request.method === "DELETE")
        ) {
          const decoded = decodeSegment(
            pathname.slice("/api/admin/keys/".length),
          );
          if (!decoded.ok) return decoded.response;
          const credId = decoded.value;
          if (!credId) {
            return json(
              { error: { message: "missing key id", code: 400 } },
              400,
            );
          }
          const store = await D1SnapshotStore.loadAll(env.DB);
          const existing = store.getCredential(credId);
          if (!existing) {
            return json(
              { error: { message: `key not found: ${credId}`, code: 404 } },
              404,
            );
          }
          if (request.method === "DELETE") {
            store.deleteCredential(credId);
            await store.flush(env.DB);
            return json({ ok: true, deleted: credId });
          }
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = credentialPatchSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid patch",
                  code: 400,
                },
              },
              400,
            );
          }
          if (parsed.data.status !== undefined) {
            store.updateCredentialStatus(credId, parsed.data.status);
          }
          if (parsed.data.label !== undefined) {
            store.updateCredentialLabel(credId, parsed.data.label);
          }
          await store.flush(env.DB);
          const updated = store.getCredential(credId)!;
          return json({
            ok: true,
            credential: {
              id: updated.id,
              providerId: updated.providerId,
              accountId: updated.accountId,
              label: updated.label ?? null,
              status: updated.status,
              updatedAt: updated.updatedAt,
            },
          });
        }

        if (pathname === "/api/admin/quotas" && request.method === "PUT") {
          const bodyRes = await readJsonBody(request);
          if (!bodyRes.ok) return bodyRes.response;
          const parsed = quotaWindowSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return json(
              {
                error: {
                  message: parsed.error.issues[0]?.message ?? "invalid quota",
                  code: 400,
                },
              },
              400,
            );
          }
          const store = await D1SnapshotStore.loadAll(env.DB);
          if (!store.getCredential(parsed.data.credentialId)) {
            return json(
              {
                error: {
                  message: `unknown credential: ${parsed.data.credentialId}`,
                  code: 404,
                },
              },
              404,
            );
          }
          const q = store.upsertQuotaWindow(parsed.data);
          await store.flush(env.DB);
          return json({ ok: true, quota: q });
        }

        if (
          pathname.startsWith("/api/admin/quotas/") &&
          request.method === "DELETE"
        ) {
          const decoded = decodeSegment(
            pathname.slice("/api/admin/quotas/".length),
          );
          if (!decoded.ok) return decoded.response;
          const quotaId = decoded.value;
          const store = await D1SnapshotStore.loadAll(env.DB);
          store.deleteQuotaWindow(quotaId);
          await store.flush(env.DB);
          return json({ ok: true, deleted: quotaId });
        }

        return json(
          {
            error: {
              message: `not found: ${request.method} ${url.pathname}`,
              type: "not_found",
              code: 404,
            },
          },
          404,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          JSON.stringify({
            event: "worker.unhandled_error",
            requestId,
            method: request.method,
            path: url.pathname,
            error: message,
          }),
        );
        return json(
          {
            error: {
              message: "internal server error",
              type: "server_error",
              code: 500,
            },
          },
          500,
        );
      }
    },

    async scheduled(
      _event: ScheduledController,
      env: WorkerEnv,
      ctx: ExecutionContext,
    ): Promise<void> {
      const usageCutoff = new Date(
        Date.now() - 32 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const logCutoff = new Date(
        Date.now() - 30 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const headerQuotaCutoff = nowIso();
      ctx.waitUntil(
        (async () => {
          try {
            await env.DB.batch([
              env.DB.prepare(
                "DELETE FROM usage_events WHERE observed_at < ?",
              ).bind(usageCutoff),
              env.DB.prepare(
                "DELETE FROM request_logs WHERE created_at < ?",
              ).bind(logCutoff),
              env.DB.prepare(
                "DELETE FROM quota_windows WHERE source = 'response_headers' AND reset_at IS NOT NULL AND reset_at < ?",
              ).bind(headerQuotaCutoff),
            ]);
            console.log(
              JSON.stringify({
                event: "cron.prune",
                usageCutoff,
                logCutoff,
                headerQuotaCutoff,
              }),
            );
          } catch (err) {
            console.error(
              JSON.stringify({
                event: "cron.prune_error",
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }

          if (env.MASTER_KEY) {
            try {
              const masterKey = requireMasterKey(env.MASTER_KEY);
              const store = await D1SnapshotStore.loadAll(env.DB, {
                masterKey,
              });
              const summary = await syncProviderModels({
                store,
                fetchImpl,
                decryptSecret: store.decryptSecret,
                extraHeaders: EXTRA_HEADERS,
                perProviderKeys: 4,
                skipProprietary: true,
                freeOnlyProviders: ["openrouter"],
              });
              await store.flush(env.DB);
              console.log(
                JSON.stringify({
                  event: "cron.sync_models",
                  mapped: summary.mapped,
                  pruned: summary.pruned,
                  filtered: summary.filtered,
                  skipped: summary.skipped,
                }),
              );
            } catch (err) {
              console.error(
                JSON.stringify({
                  event: "cron.sync_models_error",
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        })(),
      );
    },
  };
}
