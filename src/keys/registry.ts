import { timingSafeEqual } from "crypto";
import type { ApiKeyRow, KeysRepo } from "../storage/keys-repo.js";
import { hashKeySecret } from "./key-secret.js";
import { checkQuota, limitsOf, type QuotaUsage } from "./quota.js";
import { UsageRing } from "./usage-ring.js";
import { WINDOW_HOURS, WINDOW_NAMES, type WindowName } from "./windows.js";
export type ResolveResult = { kind: "ok"; key: ApiKeyRow } | { kind: "legacy" } | { kind: "unknown" } | { kind: "rejected"; key: ApiKeyRow; reason: "revoked" | "disabled" | "expired" };
export type QuotaCheck = { allowed: true } | { allowed: false; window: WindowName; used: number; limit: number; resetAt: number };
export interface SeedBucket { keyId: string; hourStart: number; tokens: number; }
export interface KeyRegistryOptions { repo: KeysRepo; legacySecret?: string; }
export class KeyRegistry {
  private byHash = new Map<string, ApiKeyRow>(); private byId = new Map<string, ApiKeyRow>();
  private readonly rings = new Map<string, UsageRing>(); private readonly legacyBuf: Buffer | null;
  constructor(private readonly opts: KeyRegistryOptions) { this.legacyBuf = opts.legacySecret ? Buffer.from(opts.legacySecret, "utf-8") : null; }
  reload(): void { const rows = this.opts.repo.listAll(); this.byHash = new Map(rows.map((r) => [r.keyHash, r])); this.byId = new Map(rows.map((r) => [r.id, r])); }
  hasKeys(): boolean { return this.byId.size > 0; }
  seed(buckets: SeedBucket[]): void { for (const b of buckets) if (this.byId.has(b.keyId)) this.ringFor(b.keyId).seed(b.hourStart, b.tokens); }
  resolve(presented: string, now = Date.now()): ResolveResult {
    if (this.legacyBuf) { const buf = Buffer.from(presented, "utf-8"); if (buf.length === this.legacyBuf.length && timingSafeEqual(buf, this.legacyBuf)) return { kind: "legacy" }; }
    const key = this.byHash.get(hashKeySecret(presented)); if (!key) return { kind: "unknown" };
    if (key.revokedAt !== null) return { kind: "rejected", key, reason: "revoked" };
    if (!key.enabled) return { kind: "rejected", key, reason: "disabled" };
    if (key.expiresAt !== null && key.expiresAt <= now) return { kind: "rejected", key, reason: "expired" };
    return { kind: "ok", key };
  }
  usageFor(keyId: string, now: number): QuotaUsage { const ring = this.rings.get(keyId), usage = {} as QuotaUsage; for (const w of WINDOW_NAMES) usage[w] = ring ? ring.sum(now, WINDOW_HOURS[w]) : 0; return usage; }
  quotaFor(keyId: string, now: number): QuotaCheck { const key = this.byId.get(keyId); if (!key) return { allowed: true }; const limits = limitsOf(key), verdict = checkQuota(limits, this.usageFor(keyId, now)); if (verdict.allowed) return verdict; return { ...verdict, resetAt: this.ringFor(keyId).resetAt(now, WINDOW_HOURS[verdict.window], limits[verdict.window] ?? 0) }; }
  recordUsage(keyId: string, ts: number, tokens: number): void { if (tokens > 0) this.ringFor(keyId).add(ts, tokens); }
  private ringFor(keyId: string): UsageRing { let ring = this.rings.get(keyId); if (!ring) { ring = new UsageRing(); this.rings.set(keyId, ring); } return ring; }
}
