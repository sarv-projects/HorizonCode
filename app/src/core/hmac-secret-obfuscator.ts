/**
 * hmac-secret-obfuscator.ts — cache-idempotent reversible HMAC-SHA256 secret
 * obfuscation (Pass 29). Identical secrets map to identical deterministic
 * tokens within a session key so prompt caches stay stable while plaintext
 * secrets never leave the host.
 */

import { createHmac, randomBytes } from "node:crypto";

const TOKEN_RE = /\[SECRET:([0-9a-f]{12})\]/g;

export class HmacSecretObfuscator {
  private readonly key: Buffer;
  private readonly tokenToSecret = new Map<string, string>();
  private readonly secretToToken = new Map<string, string>();

  constructor(key?: Buffer | string) {
    this.key =
      key === undefined
        ? randomBytes(32)
        : typeof key === "string"
          ? Buffer.from(key, "utf8")
          : key;
  }

  /** Deterministically obfuscate a single secret into `[SECRET:<12-hex>]`. */
  obfuscate(secret: string): string {
    if (!secret) return "";
    const existing = this.secretToToken.get(secret);
    if (existing) return existing;
    const digest = createHmac("sha256", this.key).update(secret, "utf8").digest("hex").slice(0, 12);
    const token = `[SECRET:${digest}]`;
    this.secretToToken.set(secret, token);
    this.tokenToSecret.set(token, secret);
    return token;
  }

  /** Replace all occurrences of any known `secrets` inside `text` with stable tokens. */
  obfuscateInText(text: string, secrets: readonly string[]): string {
    let out = text;
    // Longest-first avoids partial-prefix collisions when one secret is a prefix of another.
    const sorted = [...new Set(secrets.filter((s) => s.length > 0))].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (!out.includes(secret)) continue;
      const token = this.obfuscate(secret);
      out = out.split(secret).join(token);
    }
    return out;
  }

  /** Reverse any `[SECRET:<12-hex>]` tokens created by this instance back to plaintext. */
  restoreInText(text: string): string {
    return text.replace(TOKEN_RE, (full) => this.tokenToSecret.get(full) ?? full);
  }

  size(): number {
    return this.tokenToSecret.size;
  }
}
