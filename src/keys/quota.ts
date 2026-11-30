import type { ApiKeyRow } from "../storage/keys-repo.js";
import { WINDOW_NAMES, type WindowName } from "./windows.js";
export type QuotaLimits = Record<WindowName, number | null>;
export type QuotaUsage = Record<WindowName, number>;
export type QuotaVerdict = { allowed: true } | { allowed: false; window: WindowName; used: number; limit: number };
export function limitsOf(key: ApiKeyRow): QuotaLimits { return { "5h": key.limit5h, "7d": key.limit7d, month: key.limitMonth }; }
export function checkQuota(limits: QuotaLimits, usage: QuotaUsage): QuotaVerdict {
  for (const window of WINDOW_NAMES) { const limit = limits[window]; if (limit !== null && usage[window] >= limit) return { allowed: false, window, used: usage[window], limit }; }
  return { allowed: true };
}
