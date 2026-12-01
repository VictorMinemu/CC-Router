import { HOUR_MS, RETENTION_HOURS, hourStart, windowStart } from "./windows.js";

export class UsageRing {
  private readonly buckets = new Map<number, number>();

  constructor(private readonly retentionHours: number = RETENTION_HOURS) {}

  add(ts: number, tokens: number): void {
    this.seed(hourStart(ts), tokens);
    this.prune(ts);
  }

  seed(bucketStart: number, tokens: number): void {
    this.buckets.set(bucketStart, (this.buckets.get(bucketStart) ?? 0) + tokens);
  }

  sum(now: number, hours: number): number {
    const from = windowStart(now, hours);
    let total = 0;
    for (const [start, tokens] of this.buckets) {
      if (start >= from) total += tokens;
    }
    return total;
  }

  resetAt(now: number, hours: number, limit: number): number {
    if (this.sum(now, hours) < limit) return now;
    const from = windowStart(now, hours);
    const live = [...this.buckets.entries()]
      .filter(([start]) => start >= from)
      .sort((a, b) => a[0] - b[0]);
    let remaining = live.reduce((total, [, tokens]) => total + tokens, 0);
    for (const [start, tokens] of live) {
      remaining -= tokens;
      const leavesAt = start + (hours + 1) * HOUR_MS;
      if (remaining < limit) return leavesAt;
    }
    return hourStart(now) + HOUR_MS;
  }

  prune(now: number): void {
    const cutoff = hourStart(now) - this.retentionHours * HOUR_MS;
    for (const start of this.buckets.keys()) {
      if (start < cutoff) this.buckets.delete(start);
    }
  }

  size(): number {
    return this.buckets.size;
  }
}
