// WebCrypto vault re-exports & constant-time bearer auth for Cloudflare Workers.

import type { WorkerEnv } from "./env.js";

export {
  createSecretVault,
  decryptSecretAsync,
  encryptSecretAsync,
  maskSecretHint,
  requireMasterKey,
  type SecretVault,
} from "../../src/shared/crypto.js";

const enc = new TextEncoder();

function constantTimeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i]! ^ vb[i]!;
  return diff === 0;
}

/** Constant-time token verification (SHA-256 both inputs so lengths never leak). */
export async function verifyApiKey(
  request: Request,
  env: Pick<WorkerEnv, "ROUTER_API_KEY">,
): Promise<boolean> {
  const expected = env.ROUTER_API_KEY ?? "";
  if (!expected) return false;
  const auth = request.headers.get("authorization") ?? "";
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const bearer = bearerMatch?.[1]?.trim() ?? "";
  const xApiKey = (request.headers.get("x-api-key") ?? "").trim();
  const provided = bearer || xApiKey;
  if (!provided) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return constantTimeEqual(a, b);
}
