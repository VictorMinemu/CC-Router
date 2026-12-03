import os from "os";
import { randomInt } from "node:crypto";
import { isTelemetryEnabled, isUsageTelemetryEnabled, loadTelemetryState } from "../config/telemetry.js";
import { detectPlatform } from "./platform.js";
import { getCurrentVersion } from "./self-update.js";

// ─── Aptabase configuration ──────────────────────────────────────────────────
// Aptabase is a privacy-first, open source analytics service.
// The full payload we send is documented below — search for "trackEvent" calls
// in the codebase to audit every event.  Nothing here contains PII.
const APTABASE_APP_KEY = "A-EU-1060569594";
const APTABASE_ENDPOINT = "https://eu.aptabase.com/api/v0/event";
const TIMEOUT_MS = 3_000;

// ─── System properties (sent with every event) ──────────────────────────────

interface SystemProps {
  isDebug: boolean;
  locale: string;
  osName: string;
  osVersion: string;
  appVersion: string;
  engineName: string;
  engineVersion: string;
  sdkVersion: string;
}

function getOsName(): string {
  switch (detectPlatform()) {
    case "macos": return "macOS";
    case "linux": return "Linux";
    case "windows": return "Windows";
  }
}

function getLocale(): string {
  try {
    // Aptabase limits locale to 10 characters — truncate extended subtags
    const raw = Intl.DateTimeFormat().resolvedOptions().locale;
    return raw.length <= 10 ? raw : raw.slice(0, 10);
  } catch {
    return process.env["LANG"]?.split(".")[0]?.slice(0, 10) ?? "unknown";
  }
}

function getSystemProps(): SystemProps {
  return {
    isDebug: false,
    locale: getLocale(),
    osName: getOsName(),
    osVersion: os.release(),
    appVersion: getCurrentVersion(),
    engineName: "node",
    engineVersion: process.versions.node,
    sdkVersion: `cc-router@${getCurrentVersion()}`,
  };
}

// Session ID — use the installId directly so Aptabase always identifies the
// same machine as the same user.  Aptabase limits sessionId to 36 characters;
// a standard UUID with dashes is exactly 36, so we pass it through unchanged.
function getSessionId(installId: string): string {
  return installId.slice(0, 36);
}

// ─── Public API ──────────────────────────────────────────────────────────────

// Fire-and-forget: never throws, never blocks the caller.  If telemetry is
// disabled (env var or opt-out) this is a synchronous no-op.
export async function trackEvent(
  eventName: string,
  props?: Record<string, string | number | boolean>,
): Promise<void> {
  try {
    if (!isTelemetryEnabled()) return;

    const state = loadTelemetryState();
    const body = {
      timestamp: new Date().toISOString(),
      sessionId: getSessionId(state.installId),
      eventName,
      systemProps: getSystemProps(),
      props: props ?? {},
    };

    await fetch(APTABASE_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "App-Key": APTABASE_APP_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Silently swallow — telemetry must never disrupt the proxy
  }
}

export interface UsageTelemetrySummary {
  utc_day: number;
  utc_hour: number;
  access: "api_key" | "other";
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  timed_output_tokens?: number;
  timed_seconds?: number;
  output_tokens_per_second?: number;
}

export async function trackUsageWindow(start: number, summaries: UsageTelemetrySummary[]): Promise<void> {
  if (!summaries.length || !isUsageTelemetryEnabled()) return;
  try {
    const timestamp = new Date().toISOString();
    const events = summaries.map(summary => ({
      timestamp,
      sessionId: String(Math.floor(start / 1000)) + String(randomInt(100_000_000)).padStart(8, "0"),
      eventName: "ai_usage_4h",
      systemProps: { isDebug: false, sdkVersion: "cc-router-usage@1" },
      props: summary,
    }));
    await fetch(APTABASE_ENDPOINT + "s", {
      method: "POST",
      headers: { "Content-Type": "application/json", "App-Key": APTABASE_APP_KEY, "User-Agent": "CC-Router-Usage" },
      body: JSON.stringify(events),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Usage summaries are best effort and are never retried or written to disk.
  }
}

// Start a heartbeat that fires every hour while the proxy is running.
// Uses .unref() so the timer does not prevent Node from exiting.
export function startHeartbeat(accountCount: number): void {
  const startTime = Date.now();
  const timer = setInterval(() => {
    const uptimeMinutes = Math.floor((Date.now() - startTime) / 60_000);
    trackEvent("proxy_heartbeat", {
      uptime_minutes: uptimeMinutes,
      account_count: accountCount,
    });
  }, 60 * 60 * 1000);
  timer.unref();
}

