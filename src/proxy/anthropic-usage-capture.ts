import type { Readable, Transform } from "stream";
import { StringDecoder } from "string_decoder";
import { createBrotliDecompress, createGunzip, createInflate } from "zlib";

export interface UsageCaptureHandlers {
  /** message_start usage (SSE) or the full usage object (JSON). Called at most once. */
  onInput(usage: Record<string, number>): void;
  /** message_delta usage (SSE) or the full usage object (JSON). Called at most once. */
  onOutput(usage: Record<string, number>): void;
  /** Called exactly once: when the body ends, or when the connection closes early. */
  onFinish(): void;
}

type UpstreamResponse = Readable & { headers: Record<string, unknown> };

function decompressorFor(encoding: string): Transform | null {
  if (/\bgzip\b/.test(encoding)) return createGunzip();
  if (/\bbr\b/.test(encoding)) return createBrotliDecompress();
  if (/\bdeflate\b/.test(encoding)) return createInflate();
  return null;
}

interface BodyParser { push(text: string): void; end(): void; }

function sseParser(h: UsageCaptureHandlers): BodyParser {
  let pending = "";
  let gotInput = false;
  let gotOutput = false;
  const handleLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    try {
      const evt = JSON.parse(line.slice(5).trim()) as {
        type?: string;
        message?: { usage?: Record<string, number> };
        usage?: Record<string, number>;
      };
      if (!gotInput && evt.type === "message_start" && evt.message?.usage) {
        gotInput = true;
        h.onInput(evt.message.usage);
      }
      if (!gotOutput && evt.type === "message_delta" && evt.usage) {
        gotOutput = true;
        h.onOutput(evt.usage);
      }
    } catch { /* not a usage event */ }
  };
  return {
    push(text) {
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(handleLine);
    },
    end() {
      if (pending) handleLine(pending);
      pending = "";
    },
  };
}

function jsonParser(h: UsageCaptureHandlers): BodyParser {
  let body = "";
  return {
    push(text) { body += text; },
    end() {
      try {
        const parsed = JSON.parse(body) as { usage?: Record<string, number> };
        if (parsed.usage) {
          h.onInput(parsed.usage);
          h.onOutput(parsed.usage);
        }
      } catch { /* error bodies and non-JSON are not billable */ }
    },
  };
}

/**
 * Observe an Anthropic response (without consuming it for the client) and
 * report token usage for quota accounting. Compressed bodies are decoded on a
 * side branch, so a client asking for gzip cannot hide its usage, and an early
 * disconnect still reports what was seen so far.
 */
export function captureAnthropicUsage(res: UpstreamResponse, h: UsageCaptureHandlers): void {
  let finished = false;
  let ended = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    h.onFinish();
  };

  const contentType = String(res.headers["content-type"] ?? "");
  const parser = contentType.includes("text/event-stream")
    ? sseParser(h)
    : contentType.includes("application/json") ? jsonParser(h) : null;

  if (!parser) {
    res.on("end", finish);
    res.on("close", finish);
    return;
  }

  const decoder = new StringDecoder("utf8");
  const decompressor = decompressorFor(String(res.headers["content-encoding"] ?? "").toLowerCase());
  const complete = () => {
    parser.push(decoder.end());
    parser.end();
    finish();
  };

  if (decompressor) {
    decompressor.on("data", (chunk: Buffer) => parser.push(decoder.write(chunk)));
    decompressor.on("end", complete);
    decompressor.on("error", complete);
  }

  res.on("data", (chunk: Buffer) => {
    if (decompressor) decompressor.write(chunk);
    else parser.push(decoder.write(chunk));
  });
  res.on("end", () => {
    ended = true;
    if (decompressor) decompressor.end();
    else complete();
  });
  res.on("close", () => {
    if (ended) return; // normal completion is reported by the end path
    decompressor?.destroy();
    complete();
  });
}
