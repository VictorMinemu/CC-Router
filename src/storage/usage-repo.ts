import type { DatabaseSync } from "node:sqlite";
import { HOUR_MS } from "../keys/windows.js";
export interface UsageEventInput {
  ts: number;
  keyId: string | null;
  accountId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  statusCode: number;
  durationMs: number;
  /** End-to-end duration. Older events may only have a time to response headers. */
  completedDurationMs?: number;
  path: string;
  source: string;
  error?: string | null;
}
export interface UsageBucket { keyId: string; hourStart: number; tokens: number; }
export function billableTokens(e: UsageEventInput): number { return e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheCreationTokens; }
export class UsageRepo {
  constructor(private readonly db: DatabaseSync) {}
  rawDb(): DatabaseSync { return this.db; }
  insertBatch(events: UsageEventInput[]): void {
    if (!events.length) return;
    const event = this.db.prepare(`INSERT INTO usage_events
      (ts,key_id,account_id,model,input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens,status_code,duration_ms,completed_duration_ms,path,source,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const hourly = this.db.prepare(`INSERT INTO usage_hourly (hour_start,key_id,account_id,model,tokens,requests,errors) VALUES (?,?,?,?,?,1,?) ON CONFLICT (hour_start,key_id,account_id,model) DO UPDATE SET tokens=tokens+excluded.tokens, requests=requests+1, errors=errors+excluded.errors`);
    const touch = this.db.prepare("UPDATE api_keys SET last_used_at = MAX(COALESCE(last_used_at, 0), ?) WHERE id = ?");
    const lastUsed = new Map<string, number>();
    for (const e of events) if (e.keyId) lastUsed.set(e.keyId, Math.max(lastUsed.get(e.keyId) ?? 0, e.ts));
    this.db.exec("BEGIN");
    try {
      for (const [keyId, ts] of lastUsed) touch.run(ts, keyId);
      for (const e of events) {
        event.run(e.ts, e.keyId, e.accountId, e.model, e.inputTokens, e.outputTokens, e.cacheReadTokens,
          e.cacheCreationTokens, e.statusCode, e.durationMs, e.completedDurationMs ?? null, e.path, e.source, e.error ?? null);
        hourly.run(Math.floor(e.ts / HOUR_MS) * HOUR_MS, e.keyId ?? "", e.accountId, e.model, billableTokens(e), e.statusCode >= 400 ? 1 : 0);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  bucketsSince(sinceTs: number): UsageBucket[] {
    const rows = this.db.prepare(`SELECT key_id AS keyId,(ts / ${HOUR_MS}) * ${HOUR_MS} AS hourStart,SUM(input_tokens+output_tokens+cache_read_tokens+cache_creation_tokens) AS tokens FROM usage_events WHERE ts>=? AND key_id IS NOT NULL GROUP BY key_id,hourStart ORDER BY hourStart ASC`).all(sinceTs) as unknown as UsageBucket[];
    return rows.map((r) => ({ keyId: r.keyId, hourStart: r.hourStart, tokens: r.tokens }));
  }
  pruneBefore(ts: number): number { const before = this.countEvents(); this.db.prepare("DELETE FROM usage_events WHERE ts < ?").run(ts); return before - this.countEvents(); }
  countEvents(): number { return (this.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as unknown as { n: number }).n; }
}
