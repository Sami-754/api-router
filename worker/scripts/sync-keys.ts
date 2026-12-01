// Push a local keys JSON file to a running Cloudflare Worker (local or deployed).
//
// Usage:
//   ROUTER_WORKER_URL=https://api-router.<subd>.workers.dev ROUTER_API_KEY=... \
//     pnpm cf:sync-keys -- ./keys.local.json
//
// Also reads worker/.dev.vars as a fallback for ROUTER_API_KEY and defaults
// ROUTER_WORKER_URL to http://127.0.0.1:8787 (`wrangler dev`).

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";

function parseArgs(argv: string[]): {
  filePath?: string;
  url?: string;
  noDiscover: boolean;
} {
  let filePath: string | undefined;
  let url: string | undefined;
  let noDiscover = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue;
    if (a === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (a === "--no-discover") {
      noDiscover = true;
    } else if (!a.startsWith("-")) {
      filePath = a;
    }
  }
  return { filePath, url, noDiscover };
}

function loadDevVars(): Record<string, string> {
  const devVarsPath = resolve(process.cwd(), "worker/.dev.vars");
  if (!existsSync(devVarsPath)) return {};
  return parseDotenv(readFileSync(devVarsPath, "utf8"));
}

async function main(): Promise<void> {
  const { filePath, url, noDiscover } = parseArgs(process.argv.slice(2));
  if (!filePath) {
    throw new Error(
      "Usage: pnpm cf:sync-keys -- <path/to/keys.local.json> [--url https://...] [--no-discover]",
    );
  }

  const devVars = loadDevVars();
  const baseUrl = (
    url ??
    process.env.ROUTER_WORKER_URL ??
    devVars.ROUTER_WORKER_URL ??
    "http://127.0.0.1:8787"
  ).replace(/\/$/, "");
  const apiKey = process.env.ROUTER_API_KEY ?? devVars.ROUTER_API_KEY ?? "";
  if (!apiKey) {
    throw new Error("ROUTER_API_KEY is required (env var or worker/.dev.vars)");
  }

  const absPath = resolve(process.cwd(), filePath);
  const raw = JSON.parse(readFileSync(absPath, "utf8")) as Record<
    string,
    unknown
  >;
  const payload = {
    ...raw,
    ...(noDiscover ? { discover: false } : {}),
  };

  const res = await fetch(`${baseUrl}/api/admin/import-json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${baseUrl}: ${text}`);
  }
  const summary = JSON.parse(text) as unknown;
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(
    `cf:sync-keys failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
