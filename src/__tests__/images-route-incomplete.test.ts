import express from "express";
import { createServer } from "http";
import { describe, expect, it } from "vitest";
import { mountImagesRoute } from "../proxy/images-route.js";

const account: any = { id: "o", provider: "openai_subscription", accessToken: "t", refreshToken: "r", expiresAt: Date.now() + 60_000, enabled: true };

function sse(events: unknown[]): globalThis.Response {
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function generate(body: unknown, upstream: () => globalThis.Response) {
  const app = express();
  mountImagesRoute(app, { getOpenAIAccount: () => account, forwardOpenAI: async () => upstream() } as any);
  const server = createServer(app);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

const imageDone = { type: "response.output_item.done", item: { type: "image_generation_call", result: "aGVsbG8=" } };
const incomplete = { type: "response.incomplete", response: { status: "incomplete", usage: { input_tokens: 4, output_tokens: 9 } } };

describe("image generation ended with response.incomplete", () => {
  it("returns the image instead of an error when one was produced", async () => {
    const res = await generate({ prompt: "a square" }, () => sse([imageDone, incomplete]));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).data[0].b64_json).toBe("aGVsbG8=");
  });

  it("streams the completed image instead of an error", async () => {
    const res = await generate({ prompt: "a square", stream: true }, () => sse([imageDone, incomplete]));
    expect(res.text).toContain("image_generation.completed");
    expect(res.text).not.toContain("\"error\"");
  });
});
