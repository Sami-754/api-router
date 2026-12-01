// Runtime-agnostic redaction and ID helpers (Node + Cloudflare Workers).

/** Redact a credential id / secret for logs and API responses. */
export function redactCredentialId(id: string): string {
  if (id.length <= 6) return "***";
  return `${id.slice(0, 3)}…${id.slice(-3)}`;
}

/** Remove exact secret values (including URL-encoded echoes) from upstream errors. */
export function redactSecrets(message: string, secrets: string[]): string {
  let safe = message;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const value of new Set([secret, encodeURIComponent(secret)])) {
      safe = safe.split(value).join("[redacted]");
    }
  }
  return safe;
}

const webCrypto = (
  globalThis as unknown as {
    crypto: { getRandomValues(arr: Uint8Array): Uint8Array };
  }
).crypto;

export function newId(prefix: string): string {
  const bytes = new Uint8Array(8);
  webCrypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${prefix}_${hex}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
