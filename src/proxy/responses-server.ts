import express from "express";
import type { Express, Request, Response } from "express";
import { selectRoute } from "../providers/route-selector.js";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { OpenAIResponsesRequest } from "../protocol/openai-responses-types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { ModelCatalog } from "../providers/model-catalog.js";
import { readOpenAIUsage, type OpenAIUsage } from "./openai-usage.js";

type ForwardOpenAI = typeof forwardOpenAICodexResponse;

export interface ResponsesRoutesOptions {
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardOpenAI?: ForwardOpenAI;
  modelRouting?: ModelRoutingConfig;
  /** When set, unknown model ids are rejected before reaching Codex. */
  catalog?: ModelCatalog;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
}

function isResponsesRequest(value: unknown): value is OpenAIResponsesRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { model?: unknown }).model === "string" &&
    Array.isArray((value as { input?: unknown }).input)
  );
}

async function sendUpstreamResponse(upstream: globalThis.Response, res: Response): Promise<void> {
  const contentType = upstream.headers.get("content-type");
  if (contentType) res.setHeader("content-type", contentType);

  res.status(upstream.status);
  if (!upstream.body) {
    res.end();
    return;
  }

  if (contentType?.includes("text/event-stream")) {
    res.setHeader("cache-control", "no-cache");
    res.flushHeaders?.();
  }

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}

export function mountResponsesRoutes(app: Express, opts: ResponsesRoutesOptions): void {
  const forwardOpenAI = opts.forwardOpenAI ?? forwardOpenAICodexResponse;
  const prepareOpenAIAccount = opts.prepareOpenAIAccount ?? (async () => true);

  app.post("/v1/responses", express.json({ limit: "10mb" }), async (req: Request, res: Response) => {
    if (!isResponsesRequest(req.body)) {
      res.status(400).json({
        error: {
          type: "invalid_request_error",
          message: "Expected Responses request with string model and input array",
        },
      });
      return;
    }

    const route = selectRoute(req.body.model, opts.modelRouting);
    if (opts.catalog) {
      const resolved = await opts.catalog.resolve(req.body.model);
      if (!resolved.ok) {
        res.status(resolved.status).json({ error: { type: "invalid_request_error", code: resolved.code, message: resolved.message } });
        return;
      }
      route.provider = resolved.provider;
      route.upstreamModel = resolved.upstreamModel;
    }
    if (route.provider !== "openai_subscription") {
      res.status(501).json({
        error: {
          type: "unsupported_provider",
          message: `Responses ingress for ${route.provider} is not implemented yet`,
        },
      });
      return;
    }

    const account = opts.getOpenAIAccount();
    if (!account) {
      res.status(503).json({
        error: {
          type: "no_accounts",
          message: "No OpenAI subscription accounts are configured",
        },
      });
      return;
    }

    const ready = await prepareOpenAIAccount(account);
    if (!ready) {
      res.status(401).json({
        error: {
          type: "authentication_error",
          message: "OpenAI subscription token refresh failed",
        },
      });
      return;
    }

    const body: OpenAIResponsesRequest = {
      ...req.body,
      model: route.upstreamModel,
    };
    const upstream = await forwardOpenAI({
      account,
      body,
      stream: body.stream === true,
    });
    const usage = readOpenAIUsage(upstream.clone());
    await sendUpstreamResponse(upstream, res);
    opts.onUsage?.(req, { accountId: account.id, model: route.upstreamModel, statusCode: upstream.status, usage: await usage });
  });
}
