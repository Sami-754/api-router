import type { Store } from "../core/store.js";
import type { ProviderAdapter } from "../provider-sdk/types.js";
import type { Capability } from "../shared/types.js";
import { ExaAdapter } from "../adapters/exa.js";
import { TavilyAdapter } from "../adapters/tavily.js";
import { FirecrawlAdapter } from "../adapters/firecrawl.js";
import { ZenRowsAdapter } from "../adapters/zenrows.js";

export interface ToolRouteSpec {
  capability: Capability;
  upstreamId: string;
}

export interface ToolProviderSpec {
  id: string;
  displayName: string;
  baseUrl: string;
  routes: ToolRouteSpec[];
}

export const TOOL_PROVIDERS: Record<string, ToolProviderSpec> = {
  exa: {
    id: "exa",
    displayName: "Exa",
    baseUrl: "https://api.exa.ai",
    routes: [
      { capability: "web.search", upstreamId: "search" },
      { capability: "web.scrape", upstreamId: "contents" },
      { capability: "web.extract", upstreamId: "contents" },
    ],
  },
  tavily: {
    id: "tavily",
    displayName: "Tavily",
    baseUrl: "https://api.tavily.com",
    routes: [
      { capability: "web.search", upstreamId: "search" },
      { capability: "web.scrape", upstreamId: "extract" },
      { capability: "web.extract", upstreamId: "extract" },
      { capability: "web.crawl", upstreamId: "crawl" },
      { capability: "web.map", upstreamId: "map" },
    ],
  },
  firecrawl: {
    id: "firecrawl",
    displayName: "Firecrawl",
    baseUrl: "https://api.firecrawl.dev",
    routes: [
      { capability: "web.search", upstreamId: "search" },
      { capability: "web.scrape", upstreamId: "scrape" },
      { capability: "web.extract", upstreamId: "scrape" },
      { capability: "web.crawl", upstreamId: "crawl" },
      { capability: "web.map", upstreamId: "map" },
    ],
  },
  zenrows: {
    id: "zenrows",
    displayName: "ZenRows",
    baseUrl: "https://api.zenrows.com",
    routes: [
      { capability: "web.scrape", upstreamId: "fetch" },
      { capability: "web.extract", upstreamId: "fetch" },
      { capability: "web.crawl", upstreamId: "crawls" },
      { capability: "web.map", upstreamId: "crawls" },
    ],
  },
};

const TOOL_RESOURCES: Array<{ id: Capability; displayName: string }> = [
  { id: "web.search", displayName: "Web search" },
  { id: "web.scrape", displayName: "Web scrape" },
  { id: "web.extract", displayName: "Web extract" },
  { id: "web.crawl", displayName: "Web crawl" },
  { id: "web.map", displayName: "Web map" },
];

export function ensureToolResources(store: Store): void {
  for (const resource of TOOL_RESOURCES) {
    if (!store.getResource(resource.id)) {
      store.upsertResource({
        id: resource.id,
        kind: "capability",
        displayName: resource.displayName,
        capabilities: [resource.id],
      });
    }
  }
}

/** Idempotently create the capability mappings a tool provider supports. */
export function ensureToolMappings(
  store: Store,
  providerId: string,
): Capability[] {
  const spec = TOOL_PROVIDERS[providerId.toLowerCase()];
  if (!spec) return [];
  ensureToolResources(store);
  for (const route of spec.routes) {
    store.upsertProviderResource({
      resourceId: route.capability,
      providerId: spec.id,
      upstreamId: route.upstreamId,
      capabilities: [route.capability],
      enabled: true,
    });
  }
  return [...new Set(spec.routes.map((route) => route.capability))];
}

export function createToolAdapter(
  providerId: string,
  baseUrl: string,
): ProviderAdapter | null {
  const id = providerId.toLowerCase();
  if (id === "exa") return new ExaAdapter(baseUrl);
  if (id === "tavily") return new TavilyAdapter(baseUrl);
  if (id === "firecrawl") return new FirecrawlAdapter(baseUrl);
  if (id === "zenrows") return new ZenRowsAdapter(baseUrl);
  return null;
}
