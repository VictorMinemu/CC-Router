import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "stream";
import { gzipSync } from "zlib";
import { captureAnthropicUsage } from "../proxy/anthropic-usage-capture.js";

function makeUpstream(headers: Record<string, string>) {
  const stream = new PassThrough() as PassThrough & { headers: Record<string, string> };
  stream.headers = headers;
  return stream;
}

function sse(events: unknown[]): string {
  return events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("");
}

const START = { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 7 } } };
const DELTA = { type: "message_delta", usage: { output_tokens: 40 } };

describe("captureAnthropicUsage", () => {
  it("reads usage from a plain JSON response", async () => {
    const upstream = makeUpstream({ "content-type": "application/json" });
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput: vi.fn(), onOutput: vi.fn(), onFinish });
    upstream.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5 } }));
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalledExactlyOnceWith(true));
  });

  it("reads usage from a gzip-compressed JSON response (no free requests)", async () => {
    const upstream = makeUpstream({ "content-type": "application/json", "content-encoding": "gzip" });
    const onInput = vi.fn();
    const onOutput = vi.fn();
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput, onOutput, onFinish });
    upstream.end(gzipSync(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5 } })));
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalledOnce());
    expect(onInput).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 10 }));
    expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ output_tokens: 5 }));
  });

  it("reads usage from a gzip-compressed SSE stream", async () => {
    const upstream = makeUpstream({ "content-type": "text/event-stream", "content-encoding": "gzip" });
    const onInput = vi.fn();
    const onOutput = vi.fn();
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput, onOutput, onFinish });
    upstream.end(gzipSync(sse([START, DELTA, { type: "message_stop" }])));
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalledExactlyOnceWith(true));
    expect(onInput).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 100 }));
    expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ output_tokens: 40 }));
  });

  it("still finishes (and charges what was seen) when the client aborts mid-stream", async () => {
    const upstream = makeUpstream({ "content-type": "text/event-stream" });
    const onInput = vi.fn();
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput, onOutput: vi.fn(), onFinish });
    upstream.write(sse([START]));
    upstream.destroy();
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalledExactlyOnceWith(false));
    expect(onInput).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 100 }));
  });

  it("finishes exactly once even when both end and close fire", async () => {
    const upstream = makeUpstream({ "content-type": "text/event-stream" });
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput: vi.fn(), onOutput: vi.fn(), onFinish });
    upstream.end(sse([START, DELTA]));
    upstream.resume();
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalled());
    upstream.destroy();
    await new Promise(r => setTimeout(r, 20));
    expect(onFinish).toHaveBeenCalledOnce();
  });

  it("finishes for responses it does not parse", async () => {
    const upstream = makeUpstream({ "content-type": "text/html" });
    const onFinish = vi.fn();
    captureAnthropicUsage(upstream, { onInput: vi.fn(), onOutput: vi.fn(), onFinish });
    upstream.end("<html></html>");
    upstream.resume();
    await vi.waitFor(() => expect(onFinish).toHaveBeenCalledOnce());
  });
});
