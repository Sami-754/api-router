// WebCrypto vault & constant-time bearer auth for Cloudflare Workers.
// Uses HKDF-SHA256 -> AES-256-GCM ("wc1.<salt>.<iv>.<ct>") for new keys,
// and also supports decrypting legacy Node SHA-256 AES-256-GCM ("gcm1.<iv>.<tag>.<ct>").

import type { WorkerEnv } from "./env.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const HKDF_INFO = enc.encode("api-router:credential:v1");

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromB64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function requireMasterKey(masterKey: string | undefined): string {
  const k = masterKey ?? "";
  if (k.length < 32) {
    throw new Error(
      "MASTER_KEY must be at least 32 characters. Set via `wrangler secret put MASTER_KEY`.",
    );
  }
  return k;
}

async function deriveHkdfKey(
  masterKey: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey(
    "raw",
    enc.encode(masterKey),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: HKDF_INFO },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

async function deriveLegacySha256Key(masterKey: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(masterKey));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "decrypt",
  ]);
}

export async function encryptSecretAsync(
  plaintext: string,
  masterKey: string,
): Promise<string> {
  const keyStr = requireMasterKey(masterKey);
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const key = await deriveHkdfKey(keyStr, salt, "encrypt");
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      enc.encode(plaintext),
    ),
  );
  return `wc1.${toB64(salt)}.${toB64(iv)}.${toB64(ct)}`;
}

export async function decryptSecretAsync(
  payload: string,
  masterKey: string,
): Promise<string> {
  const keyStr = requireMasterKey(masterKey);
  const parts = payload.split(".");
  if (parts.length !== 4) throw new Error("invalid encrypted payload");

  if (parts[0] === "wc1") {
    const [, saltB64, ivB64, ctB64] = parts as [string, string, string, string];
    const salt = fromB64(saltB64);
    const iv = fromB64(ivB64);
    const ct = fromB64(ctB64);
    const key = await deriveHkdfKey(keyStr, salt, "decrypt");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return dec.decode(pt);
  }

  if (parts[0] === "gcm1") {
    const [, ivB64, tagB64, ctB64] = parts as [string, string, string, string];
    const iv = fromB64(ivB64);
    const tag = fromB64(tagB64);
    const ct = fromB64(ctB64);
    const combined = new Uint8Array(new ArrayBuffer(ct.length + tag.length));
    combined.set(ct, 0);
    combined.set(tag, ct.length);
    const key = await deriveLegacySha256Key(keyStr);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      combined,
    );
    return dec.decode(pt);
  }

  throw new Error("unsupported encrypted payload format");
}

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
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const xApiKey = (request.headers.get("x-api-key") ?? "").trim();
  const provided = bearer || xApiKey;
  if (!provided) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return constantTimeEqual(a, b);
}

/** Redact a raw API key for status display (`••••abcd`). */
export function maskSecretHint(secret: string): string {
  if (!secret || secret.length < 4) return "••••";
  return `••••${secret.slice(-4)}`;
}
