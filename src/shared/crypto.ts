// Pure WebCrypto AES-256-GCM vault (Cloudflare Workers + Node 20+).
// Uses HKDF-SHA256 -> AES-256-GCM ("wc1.<salt>.<iv>.<ct>") for new keys,
// and also supports decrypting legacy SHA-256 AES-256-GCM ("gcm1.<iv>.<tag>.<ct>").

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

export function requireMasterKey(masterKey?: string): string {
  const k = masterKey ?? "";
  if (k.length < 32) {
    throw new Error(
      "MASTER_KEY must be at least 32 characters. Set via `wrangler secret put MASTER_KEY`.",
    );
  }
  return k;
}

export interface SecretVault {
  encrypt(plaintext: string): Promise<string>;
  decrypt(payload: string): Promise<string>;
}

/**
 * Request-scoped vault that imports HKDF/legacy key material once and reuses
 * it across all encrypt/decrypt calls within that request.
 */
export function createSecretVault(masterKey: string): SecretVault {
  const keyStr = requireMasterKey(masterKey);
  let hkdfBasePromise: Promise<CryptoKey> | null = null;
  let legacyKeyPromise: Promise<CryptoKey> | null = null;

  const getHkdfBase = (): Promise<CryptoKey> => {
    if (!hkdfBasePromise) {
      hkdfBasePromise = crypto.subtle.importKey(
        "raw",
        enc.encode(keyStr),
        "HKDF",
        false,
        ["deriveKey"],
      );
    }
    return hkdfBasePromise;
  };

  const getLegacyKey = (): Promise<CryptoKey> => {
    if (!legacyKeyPromise) {
      legacyKeyPromise = crypto.subtle
        .digest("SHA-256", enc.encode(keyStr))
        .then((digest) =>
          crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
            "decrypt",
          ]),
        );
    }
    return legacyKeyPromise;
  };

  const deriveHkdfKey = async (
    salt: Uint8Array<ArrayBuffer>,
    usage: "encrypt" | "decrypt",
  ): Promise<CryptoKey> => {
    const ikm = await getHkdfBase();
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: HKDF_INFO },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  };

  return {
    async encrypt(plaintext: string): Promise<string> {
      const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
      const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
      const key = await deriveHkdfKey(salt, "encrypt");
      const ct = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv },
          key,
          enc.encode(plaintext),
        ),
      );
      return `wc1.${toB64(salt)}.${toB64(iv)}.${toB64(ct)}`;
    },

    async decrypt(payload: string): Promise<string> {
      const parts = payload.split(".");
      if (parts.length !== 4) throw new Error("invalid encrypted payload");

      if (parts[0] === "wc1") {
        const [, saltB64, ivB64, ctB64] = parts as [
          string,
          string,
          string,
          string,
        ];
        const salt = fromB64(saltB64);
        const iv = fromB64(ivB64);
        const ct = fromB64(ctB64);
        const key = await deriveHkdfKey(salt, "decrypt");
        const pt = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv },
          key,
          ct,
        );
        return dec.decode(pt);
      }

      if (parts[0] === "gcm1") {
        const [, ivB64, tagB64, ctB64] = parts as [
          string,
          string,
          string,
          string,
        ];
        const iv = fromB64(ivB64);
        const tag = fromB64(tagB64);
        const ct = fromB64(ctB64);
        const combined = new Uint8Array(
          new ArrayBuffer(ct.length + tag.length),
        );
        combined.set(ct, 0);
        combined.set(tag, ct.length);
        const key = await getLegacyKey();
        const pt = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv },
          key,
          combined,
        );
        return dec.decode(pt);
      }

      throw new Error("unsupported encrypted payload format");
    },
  };
}

export async function encryptSecretAsync(
  plaintext: string,
  masterKey: string,
): Promise<string> {
  return createSecretVault(masterKey).encrypt(plaintext);
}

export async function decryptSecretAsync(
  payload: string,
  masterKey: string,
): Promise<string> {
  return createSecretVault(masterKey).decrypt(payload);
}

/** Redact a raw API key for status display (`••••abcd`). */
export function maskSecretHint(secret: string): string {
  if (!secret || secret.length < 4) return "••••";
  return `••••${secret.slice(-4)}`;
}

export { redactCredentialId, redactSecrets, newId, nowIso } from "./redact.js";
