import { randomUUID } from "crypto";
import type { DatabaseSync } from "node:sqlite";
import type { GeneratedKeySecret } from "../keys/key-secret.js";

export interface ApiKeyRow {
  id: string; name: string; owner: string; keyHash: string; keyPrefix: string; keyLast4: string;
  enabled: boolean; createdAt: number; lastUsedAt: number | null; expiresAt: number | null;
  revokedAt: number | null; limit5h: number | null; limit7d: number | null; limitMonth: number | null;
}
export interface CreateApiKeyInput { name: string; owner: string; expiresAt?: number | null; limit5h?: number | null; limit7d?: number | null; limitMonth?: number | null; }
export interface UpdateApiKeyInput { name?: string; owner?: string; enabled?: boolean; expiresAt?: number | null; limit5h?: number | null; limit7d?: number | null; limitMonth?: number | null; }
interface RawRow { id: string; name: string; owner: string; key_hash: string; key_prefix: string; key_last4: string; enabled: number; created_at: number; last_used_at: number | null; expires_at: number | null; revoked_at: number | null; limit_5h: number | null; limit_7d: number | null; limit_month: number | null; }

function toRow(row: RawRow): ApiKeyRow {
  return { id: row.id, name: row.name, owner: row.owner, keyHash: row.key_hash, keyPrefix: row.key_prefix, keyLast4: row.key_last4, enabled: row.enabled === 1, createdAt: row.created_at, lastUsedAt: row.last_used_at, expiresAt: row.expires_at, revokedAt: row.revoked_at, limit5h: row.limit_5h, limit7d: row.limit_7d, limitMonth: row.limit_month };
}
const SELECT_ALL = `SELECT id, name, owner, key_hash, key_prefix, key_last4, enabled, created_at, last_used_at, expires_at, revoked_at, limit_5h, limit_7d, limit_month FROM api_keys`;

export class KeysRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: CreateApiKeyInput, secret: GeneratedKeySecret, now: number): ApiKeyRow {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO api_keys (id, name, owner, key_hash, key_prefix, key_last4, enabled, created_at, expires_at, limit_5h, limit_7d, limit_month) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(id, input.name, input.owner, secret.hash, secret.prefix, secret.last4, now, input.expiresAt ?? null, input.limit5h ?? null, input.limit7d ?? null, input.limitMonth ?? null);
    return this.findById(id)!;
  }
  listAll(): ApiKeyRow[] { return (this.db.prepare(`${SELECT_ALL} ORDER BY created_at ASC`).all() as unknown as RawRow[]).map(toRow); }
  findById(id: string): ApiKeyRow | null { const row = this.db.prepare(`${SELECT_ALL} WHERE id = ?`).get(id) as unknown as RawRow | undefined; return row ? toRow(row) : null; }
  findByHash(hash: string): ApiKeyRow | null { const row = this.db.prepare(`${SELECT_ALL} WHERE key_hash = ?`).get(hash) as unknown as RawRow | undefined; return row ? toRow(row) : null; }
  update(id: string, patch: UpdateApiKeyInput): ApiKeyRow | null {
    const current = this.findById(id); if (!current) return null;
    const next = { name: patch.name ?? current.name, owner: patch.owner ?? current.owner, enabled: patch.enabled ?? current.enabled, expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : current.expiresAt, limit5h: patch.limit5h !== undefined ? patch.limit5h : current.limit5h, limit7d: patch.limit7d !== undefined ? patch.limit7d : current.limit7d, limitMonth: patch.limitMonth !== undefined ? patch.limitMonth : current.limitMonth };
    this.db.prepare(`UPDATE api_keys SET name = ?, owner = ?, enabled = ?, expires_at = ?, limit_5h = ?, limit_7d = ?, limit_month = ? WHERE id = ?`).run(next.name, next.owner, next.enabled ? 1 : 0, next.expiresAt, next.limit5h, next.limit7d, next.limitMonth, id);
    return this.findById(id);
  }
  revoke(id: string, now: number): boolean { if (!this.findById(id)) return false; this.db.prepare("UPDATE api_keys SET revoked_at = ?, enabled = 0 WHERE id = ?").run(now, id); return true; }
  touchLastUsed(id: string, now: number): void { this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now, id); }
}
