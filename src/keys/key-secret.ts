import { createHash, randomBytes } from "crypto";

export const KEY_PREFIX = "ccr_";
const SECRET_BYTES = 32;

export interface GeneratedKeySecret {
  /** Full plaintext secret — shown to the user exactly once, never persisted. */
  secret: string;
  /** SHA-256 hex of the secret — this is what goes in the database. */
  hash: string;
  /** First 8 characters, for display. */
  prefix: string;
  /** Last 4 characters, for display. */
  last4: string;
}

export function hashKeySecret(secret: string): string {
  return createHash("sha256").update(secret, "utf-8").digest("hex");
}

export function generateKeySecret(): GeneratedKeySecret {
  const secret = KEY_PREFIX + randomBytes(SECRET_BYTES).toString("base64url");
  return {
    secret,
    hash: hashKeySecret(secret),
    prefix: secret.slice(0, 8),
    last4: secret.slice(-4),
  };
}

export function formatKeyDisplay(prefix: string, last4: string): string {
  return `${prefix}…${last4}`;
}
