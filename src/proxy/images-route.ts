import express, { type Express, type Request, type Response } from "express";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelCatalog } from "../providers/model-catalog.js";
import { DEFAULT_IMAGE_DRIVER_MODEL, DEFAULT_IMAGE_MODEL } from "../protocol/image-defaults.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { OpenAIUsage } from "./openai-usage.js";
import { parseSseJsonEvents } from "./sse-events.js";
import { ProviderStreamError } from "./provider-stream-error.js";

interface ImageGenerationRequest {
  prompt?: string;
  model?: string;
  n?: number;
  quality?: "auto" | "low" | "medium" | "high";
  size?: string;
  background?: "auto" | "opaque" | "transparent";
  output_format?: "png" | "jpeg" | "webp";
  stream?: boolean;
  partial_images?: number;
}

type Forward = (args: { account: OpenAISubscriptionAccount; body: any; stream: boolean }) => Promise<globalThis.Response>;

export interface ImagesRouteOptions {
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardOpenAI?: Forward;
  modelRouting?: ModelRoutingConfig;
  /** When set, the image model must be one the catalog knows. */
  catalog?: ModelCatalog;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
}

export function mountImagesRoute(app: Express, opts: ImagesRouteOptions): void {
  const forward = opts.forwardOpenAI ?? (args => forwardOpenAICodexResponse(args));
  app.post("/v1/images/generations", express.json({ limit: "10mb" }), async (req, res) => {
    try {
      let request = req.body as ImageGenerationRequest;
      const validation = validate(request);
      if (validation) return error(res, 400, validation, "invalid_request_error", "invalid_request");
      if (opts.catalog) {
        const resolved = opts.catalog.resolveImage(request.model);
        if (!resolved.ok) return error(res, resolved.status, resolved.message, "invalid_request_error", resolved.code);
        request = { ...request, model: resolved.upstreamModel };
      }
      const account = opts.getOpenAIAccount();
      if (!account) return error(res, 501, "Image generation requires a connected OpenAI subscription account", "unsupported_capability", "image_generation_unavailable");
      if (opts.prepareOpenAIAccount && !await opts.prepareOpenAIAccount(account)) return error(res, 401, "OpenAI subscription token refresh failed", "authentication_error", "authentication_error");

      const responseModel = opts.catalog
        ? await opts.catalog.imageDriverModel()
        : opts.modelRouting?.openAIDefaultModel ?? DEFAULT_IMAGE_DRIVER_MODEL;
      const body = toResponsesRequest(request, responseModel);
      const upstream = await forward({ account, body, stream: true });
      if (!upstream.ok) return error(res, upstream.status, await upstreamMessage(upstream), "upstream_error", "image_generation_failed");
      try {
        const result = req.body.stream === true
          ? await streamImageResponse(upstream, res)
          : await collectImageResponse(upstream, res);
        opts.onUsage?.(req, { accountId: account.id, model: responseModel, statusCode: upstream.status, usage: result.usage });
      } catch (cause) {
        const usage = cause instanceof ProviderStreamError ? cause.usage : emptyUsage();
        opts.onUsage?.(req, { accountId: account.id, model: responseModel, statusCode: 502, usage });
        throw cause;
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Image generation failed";
      if (!res.headersSent) error(res, 502, message, "upstream_error", "image_generation_failed");
      else { res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { message, type: "upstream_error", code: "image_generation_failed" } })}\n\n`); res.write("data: [DONE]\n\n"); res.end(); }
    }
  });
}

function validate(request: ImageGenerationRequest): string | null {
  if (!request || typeof request.prompt !== "string" || !request.prompt.trim()) return "prompt is required";
  if (request.model !== undefined && (typeof request.model !== "string" || !request.model.trim())) return "model must be a non-empty string";
  if (request.n !== undefined && request.n !== 1) return "Only n=1 is supported by the subscription image backend";
  if (request.partial_images !== undefined && (!Number.isInteger(request.partial_images) || request.partial_images < 0 || request.partial_images > 3)) return "partial_images must be an integer from 0 to 3";
  return null;
}

function toResponsesRequest(request: ImageGenerationRequest, responseModel: string): any {
  return {
    model: responseModel,
    input: [{ role: "user", content: [{ type: "input_text", text: request.prompt!.trim() }] }],
    tools: [{
      type: "image_generation",
      model: request.model ?? DEFAULT_IMAGE_MODEL,
      quality: request.quality ?? "auto",
      size: request.size ?? "auto",
      background: request.background ?? "auto",
      output_format: request.output_format ?? "png",
      partial_images: request.partial_images ?? 0,
    }],
    tool_choice: { type: "image_generation" },
    stream: true,
  };
}

async function collectImageResponse(upstream: globalThis.Response, res: Response): Promise<{ usage: OpenAIUsage }> {
  if (!upstream.body) throw new Error("Image provider returned no body");
  let image: any;
  let created = Math.floor(Date.now() / 1000);
  let usage = emptyUsage();
  let completed = false;
  try { for await (const event of parseSseJsonEvents(upstream.body)) {
    if (event.response?.usage) usage = usageFrom(event.response.usage);
    if (event.type === "response.output_item.done" && event.item?.type === "image_generation_call") image = event.item;
    // response.incomplete is terminal too; the image may already be complete.
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      completed = true;
      created = event.response?.created_at ?? created;
      usage = usageFrom(event.response?.usage);
    }
    if (event.type === "error" || event.type === "response.failed") throw new ProviderStreamError(event.error?.message ?? event.response?.error?.message ?? "Image generation failed", usage);
  }} catch (error) { throw error instanceof ProviderStreamError ? error : new ProviderStreamError((error as Error).message, usage); }
  if (!completed) throw new ProviderStreamError("Image stream ended before completion", usage);
  if (!image?.result) throw new ProviderStreamError("Image provider completed without image data", usage);
  res.json({ created, data: [{ b64_json: image.result, ...(image.revised_prompt ? { revised_prompt: image.revised_prompt } : {}) }], output_format: image.output_format ?? "png", quality: image.quality, size: image.size, usage: publicUsage(usage) });
  return { usage };
}

async function streamImageResponse(upstream: globalThis.Response, res: Response): Promise<{ usage: OpenAIUsage }> {
  if (!upstream.body) throw new Error("Image provider returned no body");
  res.status(200);res.setHeader("content-type", "text/event-stream; charset=utf-8");res.setHeader("cache-control", "no-cache");res.flushHeaders();
  let image: any;
  let usage = emptyUsage();
  let completed = false;
  try { for await (const event of parseSseJsonEvents(upstream.body)) {
    if (event.response?.usage) usage = usageFrom(event.response.usage);
    if (event.type === "response.image_generation_call.partial_image") {
      const b64 = event.b64_json ?? event.partial_image_b64 ?? event.partial_image;
      if (b64) writeEvent(res, "image_generation.partial_image", { type: "image_generation.partial_image", b64_json: b64, partial_image_index: event.partial_image_index ?? 0 });
    } else if (event.type === "response.output_item.done" && event.item?.type === "image_generation_call") image = event.item;
    else if (event.type === "response.completed" || event.type === "response.incomplete") {
      completed = true;
      usage = usageFrom(event.response?.usage);
      if (!image?.result) throw new Error("Image provider completed without image data");
      writeEvent(res, "image_generation.completed", { type: "image_generation.completed", b64_json: image.result, ...(image.revised_prompt ? { revised_prompt: image.revised_prompt } : {}), usage: publicUsage(usage) });
    } else if (event.type === "error" || event.type === "response.failed") throw new ProviderStreamError(event.error?.message ?? event.response?.error?.message ?? "Image generation failed", usage);
  }} catch (error) { throw error instanceof ProviderStreamError ? error : new ProviderStreamError((error as Error).message, usage); }
  if (!completed) throw new ProviderStreamError("Image stream ended before completion", usage);
  res.write("data: [DONE]\n\n");
  res.end();
  return { usage };
}

function writeEvent(res: Response, name: string, data: unknown): void { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); }
function usageFrom(value: any): OpenAIUsage { return { inputTokens: value?.input_tokens ?? 0, outputTokens: value?.output_tokens ?? 0 }; }
function publicUsage(value: OpenAIUsage): { input_tokens:number;output_tokens:number;total_tokens:number } { return { input_tokens:value.inputTokens, output_tokens:value.outputTokens, total_tokens:value.inputTokens+value.outputTokens }; }
function emptyUsage(): OpenAIUsage { return { inputTokens:0, outputTokens:0 }; }
function error(res: Response,status:number,message:string,type:string,code:string):void{res.status(status).json({error:{message,type,param:null,code}});}
async function upstreamMessage(response:globalThis.Response):Promise<string>{const text=await response.text();try{const body=JSON.parse(text);return body.error?.message??body.message??`Upstream returned ${response.status}`;}catch{return text.slice(0,500)||`Upstream returned ${response.status}`;}}
