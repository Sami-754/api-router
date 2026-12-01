// Sync encrypted credentials & model mappings from local `./data/router.db`
// to a running Cloudflare Worker (`POST /api/admin/import-json`).
//
// Plaintext keys are decrypted in memory using local `.env` MASTER_KEY, sent
// over HTTPS directly to the Worker (which re-encrypts them with its own
// MASTER_KEY into D1), and never written to disk or printed to stdout.
//
// Usage:
//   ROUTER_WORKER_URL=https://api-router.<subdomain>.workers.dev pnpm cf:sync-db

import Database from "better-sqlite3";
import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";
import { decryptSecret } from "../../src/shared/crypto.js";

function loadDevVars(): Record<string, string> {
  const p = resolve(process.cwd(), "worker/.dev.vars");
  if (!existsSync(p)) return {};
  return parseDotenv(readFileSync(p, "utf8"));
}

async function postBatch(
  baseUrl: string,
  apiKey: string,
  payload: { discover: boolean; keys: unknown[] },
): Promise<{
  credentialsAdded: number;
  credentialsSkipped: number;
  routesMapped: number;
  autoFreeModels: number;
}> {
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
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text);
}

async function main(): Promise<void> {
  const devVars = loadDevVars();
  const baseUrl = (
    process.env.ROUTER_WORKER_URL ??
    devVars.ROUTER_WORKER_URL ??
    ""
  ).replace(/\/$/, "");
  if (!baseUrl) {
    throw new Error(
      "ROUTER_WORKER_URL is required (e.g. https://api-router.<subd>.workers.dev)",
    );
  }
  const apiKey = process.env.ROUTER_API_KEY ?? devVars.ROUTER_API_KEY ?? "";
  if (!apiKey) {
    throw new Error("ROUTER_API_KEY is required (env or worker/.dev.vars)");
  }
  const localMasterKey = process.env.MASTER_KEY ?? "";
  if (!localMasterKey) {
    throw new Error("Local MASTER_KEY from .env is required to read router.db");
  }

  const dbPath = resolve(
    process.cwd(),
    process.env.DATABASE_PATH ?? "./data/router.db",
  );
  const db = new Database(dbPath, { readonly: true });

  const providers = db
    .prepare(
      "SELECT id, base_url, enabled, priority FROM providers WHERE enabled = 1 ORDER BY priority ASC, id ASC",
    )
    .all() as Array<{
    id: string;
    base_url: string | null;
    enabled: number;
    priority: number;
  }>;

  let totalAdded = 0;
  let totalSkipped = 0;
  let totalRoutes = 0;
  let lastAutoFree = 0;

  for (const p of providers) {
    // Skip local LAN endpoints unreachable from Cloudflare edge.
    if (
      p.id === "lan-ollama" ||
      (p.base_url &&
        /^https?:\/\/(127\.|10\.|192\.168\.|172\.)/i.test(p.base_url))
    ) {
      console.log(`- ${p.id}: skipped (local/LAN baseUrl)`);
      continue;
    }

    const creds = db
      .prepare(
        "SELECT label, secret_encrypted FROM credentials WHERE provider_id = ? AND status = 'active' ORDER BY id",
      )
      .all(p.id) as Array<{ label: string | null; secret_encrypted: string }>;
    if (creds.length === 0) {
      console.log(`- ${p.id}: skipped (0 active credentials)`);
      continue;
    }

    const models = (
      db
        .prepare(
          "SELECT DISTINCT upstream_id FROM provider_resources WHERE provider_id = ? AND enabled = 1 AND resource_id != 'llm:model:auto:free' ORDER BY upstream_id",
        )
        .all(p.id) as Array<{ upstream_id: string }>
    ).map((r) => r.upstream_id);

    const decoded = creds.map((c) => ({
      platform: p.id,
      key: decryptSecret(c.secret_encrypted, localMasterKey),
      label: c.label ?? "default",
      priority: p.priority,
    }));

    // Chunk keys (<=25) and models (<=200) so each Worker call stays well under Free-tier CPU/batch limits.
    const KEY_CHUNK = 25;
    const MODEL_CHUNK = 200;
    const keyBatches: Array<typeof decoded> = [];
    for (let i = 0; i < decoded.length; i += KEY_CHUNK) {
      keyBatches.push(decoded.slice(i, i + KEY_CHUNK));
    }
    const modelBatches: string[][] = [];
    for (let i = 0; i < models.length; i += MODEL_CHUNK) {
      modelBatches.push(models.slice(i, i + MODEL_CHUNK));
    }
    if (modelBatches.length === 0) modelBatches.push([]);

    const totalPasses = Math.max(keyBatches.length, modelBatches.length);
    let pAdded = 0;
    let pSkipped = 0;
    for (let i = 0; i < totalPasses; i++) {
      const kSlice = keyBatches[i] ?? [decoded[0]!];
      const mSlice = modelBatches[i] ?? [];
      const payloadKeys = kSlice.map((entry, idx) =>
        idx === 0 && mSlice.length > 0 ? { ...entry, models: mSlice } : entry,
      );
      const res = await postBatch(baseUrl, apiKey, {
        discover: false,
        keys: payloadKeys,
      });
      pAdded += res.credentialsAdded;
      pSkipped += res.credentialsSkipped;
      totalRoutes += mSlice.length;
      lastAutoFree = res.autoFreeModels;
    }
    totalAdded += pAdded;
    totalSkipped += pSkipped;
    console.log(
      `+ ${p.id}: ${pAdded} added, ${pSkipped} skipped, ${models.length} models synced`,
    );
  }

  console.log(
    `done: ${totalAdded} keys added, ${totalSkipped} skipped, ${totalRoutes} routes, ${lastAutoFree} auto:free models`,
  );
}

main().catch((err) => {
  console.error(
    `cf:sync-db failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
