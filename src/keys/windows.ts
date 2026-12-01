export const HOUR_MS = 3_600_000;

export type WindowName = "5h" | "7d" | "month";

export const WINDOW_NAMES: WindowName[] = ["5h", "7d", "month"];

export const WINDOW_HOURS: Record<WindowName, number> = {
  "5h": 5,
  "7d": 7 * 24,
  month: 30 * 24,
};

export const RETENTION_HOURS = 35 * 24;

export function hourStart(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

export function windowStart(now: number, hours: number): number {
  return hourStart(now) - hours * HOUR_MS;
}
