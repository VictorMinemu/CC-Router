import type { UsageEventInput } from "../storage/usage-repo.js";
export interface UsageSink { insertBatch(events: UsageEventInput[]): void; }
export interface UsageWriterOptions { flushIntervalMs?: number; maxBuffered?: number; onError?: (err: Error) => void; }
export class UsageWriter {
  private buffer: UsageEventInput[] = []; private timer: NodeJS.Timeout | null = null; private droppedCount = 0;
  private readonly flushIntervalMs: number; private readonly maxBuffered: number; private readonly onError: (e: Error) => void;
  constructor(private readonly sink: UsageSink, opts: UsageWriterOptions = {}) { this.flushIntervalMs = opts.flushIntervalMs ?? 5000; this.maxBuffered = opts.maxBuffered ?? 5000; this.onError = opts.onError ?? (() => {}); }
  enqueue(e: UsageEventInput): void { this.buffer.push(e); this.trim(); }
  flush(): void { if (!this.buffer.length) return; const batch = this.buffer; this.buffer = []; try { this.sink.insertBatch(batch); } catch (e) { this.buffer = [...batch, ...this.buffer]; this.trim(); this.onError(e as Error); } }
  start(): void { if (!this.timer) { this.timer = setInterval(() => this.flush(), this.flushIntervalMs); this.timer.unref?.(); } }
  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  buffered(): number { return this.buffer.length; } dropped(): number { return this.droppedCount; }
  private trim(): void { const overflow = this.buffer.length - this.maxBuffered; if (overflow > 0) { this.buffer.splice(0, overflow); this.droppedCount += overflow; } }
}
