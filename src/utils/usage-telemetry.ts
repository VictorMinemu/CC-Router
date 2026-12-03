import { isUsageTelemetryEnabled } from "../config/telemetry.js";
import { trackUsageWindow, type UsageTelemetrySummary } from "./telemetry.js";

const WINDOW_MS = 4 * 3_600_000;
const MIN_REQUESTS = 20;

interface UsageSample {
  keyed: boolean;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  completedMs?: number;
}

interface Totals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  measured: number;
  timedOutput: number;
  elapsedMs: number;
}

function totals(): Totals {
  return { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, measured: 0, timedOutput: 0, elapsedMs: 0 };
}

function summary(start: number, t: Totals, access: UsageTelemetrySummary["access"]): UsageTelemetrySummary[] {
  if (t.requests < MIN_REQUESTS) return [];
  const date = new Date(start);
  const roundTokens = (value: number) => Math.round(value / 100) * 100;
  const timedSeconds = Math.round(t.elapsedMs / 1000);
  return [{
    utc_day: date.getUTCDay(),
    utc_hour: date.getUTCHours(),
    access,
    requests: t.requests,
    input_tokens: roundTokens(t.input),
    output_tokens: roundTokens(t.output),
    cache_read_tokens: roundTokens(t.cacheRead),
    total_tokens: roundTokens(t.input + t.output + t.cacheRead + t.cacheWrite),
    ...(t.measured >= MIN_REQUESTS && timedSeconds > 0 ? {
      timed_output_tokens: roundTokens(t.timedOutput),
      timed_seconds: timedSeconds,
      output_tokens_per_second: Math.round(t.timedOutput * 1000 / t.elapsedMs),
    } : {}),
  }];
}

/** Holds one coarse UTC time window in memory. No request identifiers are accepted. */
export function startUsageTelemetry(): (sample: UsageSample) => void {
  let enabled = isUsageTelemetryEnabled();
  let windowStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
  let keyed = totals();
  let other = totals();

  const advance = () => {
    const now = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
    if (now === windowStart && enabled) return;
    if (enabled && now > windowStart) {
      void trackUsageWindow(windowStart, [...summary(windowStart, keyed, "api_key"), ...summary(windowStart, other, "other")]);
    }
    windowStart = now;
    keyed = totals();
    other = totals();
  };

  setInterval(() => {
    enabled = isUsageTelemetryEnabled();
    advance();
  }, 60_000).unref();

  return sample => {
    if (!enabled) return;
    advance();
    const t = sample.keyed ? keyed : other;
    t.requests++;
    t.input += sample.input;
    t.output += sample.output;
    t.cacheRead += sample.cacheRead;
    t.cacheWrite += sample.cacheWrite;
    if (sample.completedMs && sample.completedMs > 0 && sample.output > 0) {
      t.measured++;
      t.timedOutput += sample.output;
      t.elapsedMs += sample.completedMs;
    }
  };
}
