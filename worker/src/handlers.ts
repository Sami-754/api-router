// Cloudflare Worker HTTP & Cron handlers.
// Reuses core Router, policies, quota engine, adapters, and Zod schemas.

import { z } from "zod";
import { RouterError } from "../../src/core/router.js";
import type {
  NormalizedChatRequest,
  NormalizedRequest,
  StreamChunk,
} from "../../src/provider-sdk/types.js";
import { syncProviderModels } from "../../src/server/free-models.js";
import {
  parseModelString,
  routingHintsFromHeaders,
} from "../../src/shared/model-string.js";
import { newId } from "../../src/shared/redact.js";
import {
  chatCompletionsSchema,
  crawlRequestSchema,
  credentialPatchSchema,
  extractRequestSchema,
  mapRequestSchema,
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
import { createWorkerRouter } from "./catalog.js";
import { maskSecretHint, requireMasterKey, verifyApiKey } from "./crypto.js";
import { D1SnapshotStore } from "./d1-store.js";
import type { WorkerEnv } from "./env.js";
import { importJsonSchema, importKeysIntoStore } from "./importer.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-API-Key, X-Router-Provider, X-Router-Account, X-Router-Credential, X-Router-Policy",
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
      })
      .optional(),
  })
  .passthrough();

const messagesSchema = z.object({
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
    .union([z.string(), z.array(z.object({ type: z.string() }).passthrough())])
    .optional(),
  max_tokens: z.number().int().positive().max(1_000_000),
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
});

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
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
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
  try {
    return { ok: true, data: text ? JSON.parse(text) : {} };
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
    "X-Router-Via": `${outcome.route.providerId}/${outcome.route.upstreamId}`,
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
): Array<{
  role: string;
  content: string | unknown[] | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
}> {
  const messages: Array<{
    role: string;
    content: string | unknown[] | null;
    tool_calls?: unknown[];
    tool_call_id?: string;
  }> = [];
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

function sseStreamResponse(
  headers: Record<string, string>,
  ctx: ExecutionContext,
  pump: (send: (line: string) => Promise<void>) => Promise<void>,
  onCancel?: () => void,
): Response {
  let cancelled = false;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    undefined,
    undefined,
  );
  const enc = new TextEncoder();
  const writer = writable.getWriter();

  // Monitor client disconnect via writer.closed if aborted downstream.
  const send = async (line: string) => {
    if (cancelled) return;
    try {
      await writer.write(enc.encode(line));
    } catch {
      cancelled = true;
      onCancel?.();
    }
  };

  ctx.waitUntil(
    (async () => {
      try {
        await pump(send);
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
      providerPin: model.providerPin,
      persistRequestLogs: persistLogsEnabled(env),
    });

    const resource =
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, model.providerPin);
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
        ctx.waitUntil(store.flush(env.DB));
        return openAIError(e);
      }

      const sseId = `chatcmpl-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const includeUsage = Boolean(body.stream_options?.include_usage);
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async (send) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          let lastFinish: string | null = null;
          let aborted = false;
          let sentRole = false;
          try {
            for await (const chunk of outcome.stream) {
              fullText += chunk.delta;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.finishReason) lastFinish = chunk.finishReason;
              const delta: Record<string, unknown> = {};
              if (!sentRole) {
                delta.role = "assistant";
                sentRole = true;
              }
              if (chunk.delta) delta.content = chunk.delta;
              if (chunk.toolCalls?.length) delta.tool_calls = chunk.toolCalls;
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
                      delta,
                      logprobs: null,
                      finish_reason: chunk.finishReason ?? null,
                    },
                  ],
                })}\n\n`,
              );
            }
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
            outcome.finish({ fullText, usage, aborted });
          } catch (err) {
            aborted = true;
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flush(env.DB);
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
      ctx.waitUntil(store.flush(env.DB));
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
      ctx.waitUntil(store.flush(env.DB));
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
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: model.canonicalResourceId,
      logicalModel: model.logicalModel,
      providerPin: model.providerPin,
      persistRequestLogs: persistLogsEnabled(env),
    });
    const resource =
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, model.providerPin);
    if (!resource) {
      return openAIErrorJson(
        404,
        `unknown model "${model.logicalModel}" — register ${model.canonicalResourceId} first`,
        { param: "model", code: "model_not_found" },
      );
    }

    const estimated = estimateRequestTokens(messages, b.max_output_tokens);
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
        ctx.waitUntil(store.flush(env.DB));
        return openAIError(e);
      }
      const rid = `resp_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      const msgId = `msg_${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
      const createdAt = Math.floor(Date.now() / 1000);
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async (send) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          const sseEvent = async (type: string, payload: unknown) => {
            await send(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
          };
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
          try {
            await sseEvent("response.created", {
              type: "response.created",
              response: baseResponse("in_progress"),
            });
            await sseEvent("response.in_progress", {
              type: "response.in_progress",
              response: baseResponse("in_progress"),
            });
            await sseEvent("response.output_item.added", {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                type: "message",
                id: msgId,
                status: "in_progress",
                role: "assistant",
                content: [],
              },
            });
            await sseEvent("response.content_part.added", {
              type: "response.content_part.added",
              item_id: msgId,
              output_index: 0,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            });
            for await (const chunk of outcome.stream) {
              fullText += chunk.delta;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.delta) {
                await sseEvent("response.output_text.delta", {
                  type: "response.output_text.delta",
                  item_id: msgId,
                  output_index: 0,
                  content_index: 0,
                  delta: chunk.delta,
                });
              }
            }
            await sseEvent("response.output_text.done", {
              type: "response.output_text.done",
              item_id: msgId,
              output_index: 0,
              content_index: 0,
              text: fullText,
            });
            await sseEvent("response.content_part.done", {
              type: "response.content_part.done",
              item_id: msgId,
              output_index: 0,
              content_index: 0,
              part: { type: "output_text", text: fullText, annotations: [] },
            });
            const finalItem = {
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
              output_index: 0,
              item: finalItem,
            });
            await sseEvent("response.completed", {
              type: "response.completed",
              response: baseResponse("completed", [finalItem]),
            });
            outcome.finish({ fullText, usage, aborted: false });
          } catch (err) {
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flush(env.DB);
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
      ctx.waitUntil(store.flush(env.DB));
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
      ctx.waitUntil(store.flush(env.DB));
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

    const messages: Array<{ role: string; content: string }> = [];
    if (b.system) {
      messages.push({
        role: "system",
        content:
          typeof b.system === "string" ? b.system : toText(b.system as never),
      });
    }
    for (const m of b.messages) {
      messages.push({ role: m.role, content: toText(m.content as never) });
    }

    const headerHints = routingHintsFromHeaders(headersRecord(request.headers));
    const hint: RoutingHint = {
      provider: headerHints.provider ?? model.providerPin ?? null,
      account: headerHints.account ?? null,
      credential: headerHints.credential ?? null,
      policy:
        ((headerHints.policy ?? defaultPolicyOf(env)) as RoutingPolicyName) ??
        null,
    };

    const masterKey = requireMasterKey(env.MASTER_KEY);
    const store = await D1SnapshotStore.loadForExecution(env.DB, masterKey, {
      resourceId: model.canonicalResourceId,
      logicalModel: model.logicalModel,
      providerPin: model.providerPin,
      persistRequestLogs: persistLogsEnabled(env),
    });
    const resource =
      store.getResource(model.canonicalResourceId) ??
      store.resolveResourceByModel(model.logicalModel, model.providerPin);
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

    const estimated = estimateRequestTokens(messages, b.max_tokens);
    const normalized: { kind: "llm.chat"; body: NormalizedChatRequest } = {
      kind: "llm.chat",
      body: {
        requestId,
        messages,
        temperature: b.temperature,
        maxTokens: b.max_tokens,
      },
    };
    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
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
        ctx.waitUntil(store.flush(env.DB));
        return anthropicError(e);
      }
      const mid = `msg-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`;
      return sseStreamResponse(
        routerHeaders(outcome),
        ctx,
        async (send) => {
          let fullText = "";
          let usage: StreamChunk["usage"];
          const event = async (type: string, extra: unknown) => {
            await send(`event: ${type}\ndata: ${JSON.stringify(extra)}\n\n`);
          };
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
            await event("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            });
            for await (const chunk of outcome.stream) {
              fullText += chunk.delta;
              if (chunk.usage) usage = chunk.usage;
              if (chunk.delta) {
                await event("content_block_delta", {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: chunk.delta },
                });
              }
            }
            await event("content_block_stop", {
              type: "content_block_stop",
              index: 0,
            });
            await event("message_delta", {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: {
                output_tokens:
                  usage?.completionTokens ?? Math.ceil(fullText.length / 4),
              },
            });
            await event("message_stop", { type: "message_stop" });
            outcome.finish({ fullText, usage, aborted: false });
          } catch (err) {
            outcome.finish({
              fullText,
              usage,
              aborted: true,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            await store.flush(env.DB);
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
      ctx.waitUntil(store.flush(env.DB));
      const text = outcome.response.body.choices
        .map((c) => c.message.content)
        .join("");
      const finish = outcome.response.body.choices[0]?.finishReason;
      const u = outcome.response.body.usage;
      return json(
        {
          id: `msg-${outcome.requestId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`,
          type: "message",
          role: "assistant",
          model: b.model,
          content: [{ type: "text", text }],
          stop_reason: finish === "length" ? "max_tokens" : "end_turn",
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
      ctx.waitUntil(store.flush(env.DB));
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
      persistRequestLogs: persistLogsEnabled(env),
    });
    const router = createWorkerRouter(store, {
      defaultPolicy: defaultPolicyOf(env),
      fetchImpl,
    });

    try {
      const outcome = await router.execute({
        requestId,
        resourceId: def.resourceId,
        capability: def.capability,
        hint,
        normalized: def.toNormalized(body, requestId),
      });
      ctx.waitUntil(store.flush(env.DB));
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
      ctx.waitUntil(store.flush(env.DB));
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
          const rows = await env.DB.prepare(
            "SELECT id, capabilities, created_at FROM resources WHERE kind = 'llm_model' ORDER BY id",
          ).all<{ id: string; capabilities: string; created_at: string }>();
          return json({
            object: "list",
            data: (rows.results ?? []).map((r) => ({
              id: r.id.replace(/^llm:model:/, ""),
              object: "model",
              created: toUnixSeconds(r.created_at),
              owned_by: "router",
              capabilities: JSON.parse(r.capabilities || "[]"),
            })),
          });
        }

        if (pathname.startsWith("/v1/models/") && request.method === "GET") {
          const rawModel = decodeURIComponent(
            pathname.slice("/v1/models/".length),
          );
          let parsedModel;
          try {
            parsedModel = parseModelString(rawModel);
          } catch {
            return openAIErrorJson(404, `model '${rawModel}' not found`, {
              param: "model",
              code: "model_not_found",
            });
          }
          const row = await env.DB.prepare(
            "SELECT id, capabilities, created_at FROM resources WHERE id = ? AND kind = 'llm_model'",
          )
            .bind(parsedModel.canonicalResourceId)
            .first<{ id: string; capabilities: string; created_at: string }>();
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
            owned_by: parsedModel.providerPin ?? "router",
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

        // -------- Admin / Key-Sync Routes --------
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
          const masterKey = requireMasterKey(env.MASTER_KEY);
          const store = await D1SnapshotStore.loadAll(env.DB, {
            masterKey,
            decryptCredentials: true,
          });
          const summary = await syncProviderModels({
            store,
            fetchImpl,
            decryptSecret: store.getDecryptedSecret,
          });
          await store.flush(env.DB);
          return json({ ok: true, ...summary });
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
          pathname.startsWith("/api/admin/keys/") &&
          (request.method === "PATCH" || request.method === "DELETE")
        ) {
          const credId = decodeURIComponent(
            pathname.slice("/api/admin/keys/".length),
          );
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
          const quotaId = decodeURIComponent(
            pathname.slice("/api/admin/quotas/".length),
          );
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
            ]);
            console.log(
              JSON.stringify({
                event: "cron.prune",
                usageCutoff,
                logCutoff,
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
        })(),
      );
    },
  };
}
