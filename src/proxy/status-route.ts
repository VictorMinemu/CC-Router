import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Express, Request, RequestHandler, Response } from "express";
import type { CodexUsageLimits } from "../providers/openai/token-refresher.js";
import type { UsageStatsReport } from "../storage/stats-repo.js";
import type { HealthAccountView } from "./server.js";
import { STATUS_LOGIN_HTML, STATUS_LOGIN_SCRIPT, STATUS_PAGE_HTML, STATUS_SCRIPT } from "./status-page/index.js";

const DAY_MS = 24 * 3_600_000;
const SESSION_TTL_MS = 7 * DAY_MS;
const SESSION_COOKIE_PREFIX = "cc_router_status_";
const COOKIE_PATH = "/cc-router";
const STATUS_RANGES = {
  "24h": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
  all: null,
};

export interface StatusLiveView {
  status: "ok" | "degraded";
  version: string;
  mode: string;
  uptime: number;
  accounts: Array<HealthAccountView & { usageLimits?: CodexUsageLimits }>;
}

export interface StatusRouteOptions {
  /** Null when the usage store is unavailable (the page still shows live account health). */
  getUsage: (since: number, until: number) => UsageStatsReport | null | Promise<UsageStatsReport | null>;
  getLive: () => StatusLiveView;
  /** Present only when a proxy admin secret is configured. Browser sessions are dashboard-only. */
  authorizeAdmin?: RequestHandler;
  secureCookie?: boolean;
  /** Port distinguishes instances that share a hostname. */
  port?: number;
  now?: () => number;
  /** Fixed dashboard token (at least 32 URL-safe characters). Random per start when omitted or invalid. */
  token?: string;
}

const FIXED_TOKEN = /^[A-Za-z0-9_-]{32,}$/;

/** Resolves `?since=<ms>` or `?range=24h|7d|30d|all` (default 24h). Aggregation starts at the containing hour. */
export function resolveSince(query: Request["query"], now: number): number | null {
  if (query.since !== undefined) {
    if (typeof query.since !== "string" || !/^\d+$/.test(query.since)) return null;
    const since = Number(query.since);
    return Number.isSafeInteger(since) && since <= now ? since : null;
  }
  const range = query.range ?? "24h";
  if (typeof range !== "string" || !Object.hasOwn(STATUS_RANGES, range)) return null;
  const span = STATUS_RANGES[range as keyof typeof STATUS_RANGES];
  return span === null ? 0 : Math.max(0, now - span);
}

// The page is inline-only: nothing loads from another origin and only this server is fetched.
const scriptHash = (script: string) => createHash("sha256").update(script).digest("base64");
const PAGE_CSP = [
  "default-src 'none'",
  `script-src 'sha256-${scriptHash(STATUS_SCRIPT)}' 'sha256-${scriptHash(STATUS_LOGIN_SCRIPT)}'`,
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const stripDashboardCookie: RequestHandler = (req, _res, next) => {
  const cookies = req.headers.cookie;
  if (cookies?.includes(SESSION_COOKIE_PREFIX)) {
    const remaining = cookies.split(";").map(cookie => cookie.trim())
      .filter(cookie => cookie && !cookie.startsWith(SESSION_COOKIE_PREFIX));
    if (remaining.length) req.headers.cookie = remaining.join("; ");
    else delete req.headers.cookie;
  }
  next();
};

function browserSession(req: Request, cookieName: string): string | undefined {
  const prefix = cookieName + "=";
  const session = req.headers.cookie?.split(";").map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(prefix))?.slice(prefix.length);
  return session && /^[A-Za-z0-9_-]{43}$/.test(session) ? session : undefined;
}

function unauthorized(res: Response): void {
  res.status(401).json({ error: "Dashboard authentication required" });
}

/** Mount before proxy auth. Only the stats API accepts the existing admin credential. */
export function mountStatusRoutes(app: Express, opts: StatusRouteOptions): { token: string } {
  const now = opts.now ?? Date.now;
  const token = opts.token && FIXED_TOKEN.test(opts.token) ? opts.token : randomBytes(32).toString("base64url");
  const tokenBytes = Buffer.from(token);
  const sessions = new Map<string, number>();
  const cookieName = SESSION_COOKIE_PREFIX + (opts.port ?? 3456);

  const authorized = (req: Request): boolean => {
    const session = browserSession(req, cookieName);
    if (!session) return false;
    const expiresAt = sessions.get(session);
    if (expiresAt === undefined) return false;
    if (now() < expiresAt) return true;
    sessions.delete(session);
    return false;
  };
  const cookieOptions = (req: Request): CookieOptions => ({
    path: COOKIE_PATH,
    httpOnly: true,
    sameSite: "strict",
    // A forwarded HTTPS marker can only make the cookie more restrictive.
    secure: Boolean(opts.secureCookie) || req.secure || req.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https",
  });

  app.get("/cc-router/status", (req: Request, res: Response) => {
    res.set({
      "content-security-policy": PAGE_CSP,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    res.type("html").send(authorized(req) ? STATUS_PAGE_HTML : STATUS_LOGIN_HTML);
  });

  app.post("/cc-router/status/session", (req: Request, res: Response) => {
    res.set("cache-control", "no-store");
    const presented = Buffer.from(req.get("x-cc-router-status-token") ?? "");
    if (presented.length !== tokenBytes.length || !timingSafeEqual(presented, tokenBytes)) {
      unauthorized(res);
      return;
    }
    const time = now();
    for (const [session, expiresAt] of sessions) {
      if (expiresAt <= time) sessions.delete(session);
    }
    const oldSession = browserSession(req, cookieName);
    if (oldSession) sessions.delete(oldSession);
    const session = randomBytes(32).toString("base64url");
    sessions.set(session, time + SESSION_TTL_MS);
    res.cookie(cookieName, session, { ...cookieOptions(req), maxAge: SESSION_TTL_MS });
    res.status(204).end();
  });

  app.delete("/cc-router/status/session", (req: Request, res: Response) => {
    res.set("cache-control", "no-store");
    const session = browserSession(req, cookieName);
    if (session) sessions.delete(session);
    res.clearCookie(cookieName, cookieOptions(req));
    res.status(204).end();
  });

  app.get("/cc-router/stats", (req, res, next) => {
    res.set("cache-control", "no-store");
    if (authorized(req)) return next();
    if (opts.authorizeAdmin) return opts.authorizeAdmin(req, res, next);
    unauthorized(res);
  }, async (req: Request, res: Response, next) => {
    const until = now();
    const since = resolveSince(req.query, until);
    if (since === null) {
      res.status(400).json({ error: "range must be 24h, 7d, 30d or all, or since a past Unix time in ms" });
      return;
    }
    try {
      const usage = await opts.getUsage(since, until);
      res.json({ generatedAt: until, live: opts.getLive(), usage });
    } catch (error) {
      next(error);
    }
  });
  return { token };
}
