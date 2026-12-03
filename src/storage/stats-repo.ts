import type { DatabaseSync } from "node:sqlite";
import { HOUR_MS, hourStart } from "../keys/windows.js";

/** How far back the weekday × hour activity grid looks. */
export const ACTIVITY_DAYS = 28;
const RECENT_LIMIT = 30;
const BREAKDOWN_LIMIT = 12;

export interface UsageTotals {
  requests: number;
  errors: number;
  tokens: number;
}

export interface UsageBreakdownRow extends UsageTotals {
  id: string;
  name?: string;
}

export interface RecentRequest {
  ts: number;
  keyName: string;
  accountId: string;
  model: string;
  path: string;
  statusCode: number;
  durationMs: number;
  tokens: number;
  error: string | null;
}

export interface UsageStatsReport {
  /** Start of the oldest included hour. */
  since: number;
  until: number;
  /** Start of the oldest hour with any traffic, or null on an empty store. */
  firstEventAt: number | null;
  totals: UsageTotals & {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    p50Ms: number | null;
    p95Ms: number | null;
  };
  /** The same-length window just before `since`; null when `since` is the beginning. */
  previous: UsageTotals | null;
  allTime: UsageTotals;
  /** Aggregate across all service keys. No request or key identifiers. */
  apiKeyTelemetry: { requests: number; tokens: number; outputTokensPerSecond: number | null };
  /** Number of retained request details in this range. */
  detailRequests: number;
  /** Sparse hourly series: [hourStart, requests, errors, tokens]. */
  hourly: Array<[number, number, number, number]>;
  /** Hourly requests for the last ACTIVITY_DAYS days: [hourStart, requests]. */
  activity: Array<[number, number]>;
  accounts: UsageBreakdownRow[];
  models: UsageBreakdownRow[];
  keys: UsageBreakdownRow[];
  endpoints: UsageBreakdownRow[];
  recent: RecentRequest[];
}

interface TotalsRow { requests: number | null; errors: number | null; tokens: number | null }

function totals(row: TotalsRow | undefined): UsageTotals {
  return { requests: row?.requests ?? 0, errors: row?.errors ?? 0, tokens: row?.tokens ?? 0 };
}

/**
 * Reads the dashboard numbers. Counts, tokens and time series come from the
 * hourly rollup, which is kept forever; the token split, latency, endpoints and
 * recent requests come from raw events, which are pruned after the retention window.
 */
export function queryUsageStats(db: DatabaseSync, opts: { since: number; until: number }): UsageStatsReport {
  const until = opts.until;
  const first = db.prepare("SELECT MIN(hour_start) AS t FROM usage_hourly WHERE hour_start < ?").get(until) as { t: number | null } | undefined;
  const firstEventAt = first?.t ?? null;
  const since = hourStart(Math.max(0, opts.since));

  const sumHourly = db.prepare(
    "SELECT SUM(requests) AS requests, SUM(errors) AS errors, SUM(tokens) AS tokens FROM usage_hourly WHERE hour_start >= ? AND hour_start < ?",
  );
  const rangeTotals = totals(sumHourly.get(since, until) as TotalsRow | undefined);
  const span = Math.ceil((until - since) / HOUR_MS) * HOUR_MS;
  const previous = since > 0 && firstEventAt !== null && firstEventAt < since
    ? totals(sumHourly.get(since - span, since) as TotalsRow | undefined)
    : null;
  const allTime = since === 0 ? rangeTotals : totals(sumHourly.get(0, until) as TotalsRow | undefined);
  const apiKeyTotals = db.prepare(
    "SELECT SUM(requests) AS requests, SUM(tokens) AS tokens FROM usage_hourly WHERE hour_start >= ? AND hour_start < ? AND key_id <> ''",
  ).get(since, until) as { requests: number | null; tokens: number | null };
  const measuredThroughput = db.prepare(
    `SELECT SUM(output_tokens) AS tokens, SUM(completed_duration_ms) AS elapsed
       FROM usage_events WHERE ts >= ? AND ts < ? AND key_id IS NOT NULL
        AND status_code BETWEEN 200 AND 299 AND output_tokens > 0 AND completed_duration_ms > 0`,
  ).get(since, until) as { tokens: number | null; elapsed: number | null };

  const hourly = (db.prepare(
    `SELECT hour_start AS t, SUM(requests) AS r, SUM(errors) AS e, SUM(tokens) AS k
       FROM usage_hourly WHERE hour_start >= ? AND hour_start < ? GROUP BY hour_start ORDER BY hour_start`,
  ).all(since, until) as Array<{ t: number; r: number; e: number; k: number }>).map(r => [r.t, r.r, r.e, r.k] as [number, number, number, number]);

  const activity = (db.prepare(
    "SELECT hour_start AS t, SUM(requests) AS r FROM usage_hourly WHERE hour_start >= ? AND hour_start < ? GROUP BY hour_start ORDER BY hour_start",
  ).all(hourStart(until - 1) - (ACTIVITY_DAYS * 24 - 1) * HOUR_MS, until) as Array<{ t: number; r: number }>).map(r => [r.t, r.r] as [number, number]);

  const breakdown = (column: "account_id" | "model" | "key_id"): UsageBreakdownRow[] =>
    (db.prepare(
      `SELECT ${column} AS id, SUM(requests) AS requests, SUM(errors) AS errors, SUM(tokens) AS tokens
         FROM usage_hourly WHERE hour_start >= ? AND hour_start < ?
        GROUP BY ${column} ORDER BY requests DESC, tokens DESC, id LIMIT ?`,
    ).all(since, until, column === "account_id" ? -1 : BREAKDOWN_LIMIT) as unknown as UsageBreakdownRow[]);

  const keyNames = new Map(
    (db.prepare("SELECT id, name, owner FROM api_keys").all() as Array<{ id: string; name: string; owner: string }>)
      .map(k => [k.id, k.owner ? `${k.name} (${k.owner})` : k.name]),
  );
  const keyName = (id: string | null) => (!id ? "admin secret" : keyNames.get(id) ?? "deleted key");

  const detail = db.prepare(
    `SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS cr, SUM(cache_creation_tokens) AS cc,
            COUNT(*) AS events, COUNT(completed_duration_ms) FILTER (WHERE status_code BETWEEN 200 AND 299) AS timed
       FROM usage_events WHERE ts >= ? AND ts < ?`,
  ).get(since, until) as { i: number | null; o: number | null; cr: number | null; cc: number | null; events: number; timed: number } | undefined;

  const okCount = detail?.timed ?? 0;
  const percentile = (p: number): number | null => {
    if (okCount === 0) return null;
    const offset = Math.ceil(okCount * p) - 1;
    const row = db.prepare(
      `SELECT completed_duration_ms AS d FROM usage_events
        WHERE ts >= ? AND ts < ? AND status_code BETWEEN 200 AND 299 AND completed_duration_ms IS NOT NULL
        ORDER BY completed_duration_ms LIMIT 1 OFFSET ?`,
    ).get(since, until, offset) as { d: number } | undefined;
    return row?.d ?? null;
  };

  const endpoints = (db.prepare(
    `SELECT LOWER(path) AS id, COUNT(*) AS requests, SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errors,
            SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) AS tokens
       FROM usage_events WHERE ts >= ? AND ts < ? GROUP BY LOWER(path) ORDER BY requests DESC LIMIT ${BREAKDOWN_LIMIT}`,
  ).all(since, until) as unknown as UsageBreakdownRow[]).map(r => ({ id: r.id || "(unknown)", requests: r.requests, errors: r.errors, tokens: r.tokens }));

  const recent = (db.prepare(
    `SELECT ts, key_id AS keyId, account_id AS accountId, model, path, status_code AS statusCode, duration_ms AS durationMs,
            input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens AS tokens, error
       FROM usage_events WHERE ts >= ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT ${RECENT_LIMIT}`,
  ).all(since, until) as Array<Omit<RecentRequest, "keyName"> & { keyId: string | null }>).map(({ keyId, ...r }) => ({ ...r, keyName: keyName(keyId) }));

  return {
    since,
    until,
    firstEventAt,
    totals: {
      ...rangeTotals,
      inputTokens: detail?.i ?? 0,
      outputTokens: detail?.o ?? 0,
      cacheReadTokens: detail?.cr ?? 0,
      cacheCreationTokens: detail?.cc ?? 0,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
    },
    previous,
    allTime,
    apiKeyTelemetry: {
      requests: apiKeyTotals.requests ?? 0,
      tokens: apiKeyTotals.tokens ?? 0,
      outputTokensPerSecond: measuredThroughput.elapsed ? (measuredThroughput.tokens ?? 0) * 1000 / measuredThroughput.elapsed : null,
    },
    detailRequests: detail?.events ?? 0,
    hourly,
    activity,
    accounts: breakdown("account_id").map(r => ({ ...r, id: r.id || "(none)" })),
    models: breakdown("model").map(r => ({ ...r, id: r.id || "(unknown)" })),
    keys: breakdown("key_id").map(r => ({ ...r, name: keyName(r.id || null) })),
    endpoints,
    recent,
  };
}
