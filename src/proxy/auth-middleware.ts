import { timingSafeEqual } from "crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { KeyRegistry } from "../keys/registry.js";

declare module "express-serve-static-core" {
  interface Request {
    _ccKeyId?: string | null;
  }
}

export interface KeyAuthOptions {
  registry: KeyRegistry | null;
  /** The operator's proxySecret. It is the admin credential and never has a quota. */
  legacySecret?: string;
  /**
   * When the keys store failed to open but keys may exist, refuse requests
   * (503) instead of serving them unauthenticated. Only the admin secret passes.
   */
  failClosed?: boolean;
  exemptPaths?: string[];
  now?: () => number;
}

const DEFAULT_EXEMPT = ["/cc-router/health"];
const OPENAI_PATHS = ["/v1/chat/completions", "/v1/images/", "/v1/responses", "/v1/models"];
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function extractPresentedSecret(headers: Record<string, unknown>): string {
  const auth = String(headers["authorization"] ?? "");
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return typeof headers["x-api-key"] === "string" ? headers["x-api-key"] : "";
}

/** Express routes case-insensitively, so every path decision uses the lowercased path. */
function normalizePath(path: string): string {
  return path.toLowerCase();
}

function isOpenAIPath(path: string): boolean {
  const p = normalizePath(path);
  return OPENAI_PATHS.some(prefix => p === prefix || p.startsWith(prefix));
}

function isAdminPath(path: string): boolean {
  return normalizePath(path).startsWith("/cc-router/");
}

function isLoopback(req: Request): boolean {
  return LOOPBACK.has(req.socket?.remoteAddress ?? "");
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendError(req: Request, res: Response, status: number, type: string, code: string, message: string): void {
  if (isOpenAIPath(req.path)) {
    res.status(status).json({ error: { message, type, param: null, code } });
  } else {
    res.status(status).json({ type: "error", error: { type, message } });
  }
}

const unauthorized = (req: Request, res: Response, message = "Invalid or missing proxy authentication token") =>
  sendError(req, res, 401, "authentication_error", "authentication_error", message);

export function createKeyAuthMiddleware(opts: KeyAuthOptions): RequestHandler {
  const exempt = new Set((opts.exemptPaths ?? DEFAULT_EXEMPT).map(normalizePath));
  const now = opts.now ?? Date.now;
  const { registry, legacySecret } = opts;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (exempt.has(normalizePath(req.path))) return next();
    const presented = extractPresentedSecret(req.headers as Record<string, unknown>);

    // The admin secret is accepted everywhere, including when the store is down.
    if (legacySecret && presented && sameSecret(presented, legacySecret)) {
      req._ccKeyId = null;
      return next();
    }

    if (!registry) {
      if (opts.failClosed) {
        sendError(req, res, 503, "service_unavailable", "keys_unavailable",
          "API key store is unavailable; refusing unauthenticated access");
        return;
      }
      if (!legacySecret) return next(); // nothing configured: historical open mode
      return unauthorized(req, res);
    }

    // No admin secret and no keys at all: historical open mode.
    if (!legacySecret && !registry.hasKeys()) return next();

    const admin = isAdminPath(req.path);
    if (!presented) {
      // Without an admin secret, the local dashboard reaches admin routes by loopback.
      if (admin && !legacySecret && isLoopback(req)) {
        req._ccKeyId = null;
        return next();
      }
      return unauthorized(req, res);
    }

    const found = registry.resolve(presented, now());
    if (found.kind === "legacy") {
      req._ccKeyId = null;
      return next();
    }
    if (found.kind === "unknown") return unauthorized(req, res);
    if (found.kind === "rejected") return unauthorized(req, res, `API key ${found.reason}`);

    if (admin) {
      sendError(req, res, 403, "permission_error", "forbidden",
        "API keys cannot use admin endpoints; use the proxy admin secret");
      return;
    }

    const quota = registry.quotaFor(found.key.id, now());
    if (!quota.allowed) {
      const retry = Math.max(1, Math.ceil((quota.resetAt - now()) / 1000));
      res.set("retry-after", String(retry));
      res.set("x-ccrouter-quota-window", quota.window);
      res.set("x-ccrouter-quota-used", String(quota.used));
      res.set("x-ccrouter-quota-limit", String(quota.limit));
      res.set("x-ccrouter-quota-reset", String(Math.ceil(quota.resetAt / 1000)));
      const message = `Key quota exhausted for the ${quota.window} window (${quota.used}/${quota.limit} tokens). Retry in ${retry}s.`;
      sendError(req, res, 429, "rate_limit_error", "rate_limit_exceeded", message);
      return;
    }

    req._ccKeyId = found.key.id;
    next();
  };
}
