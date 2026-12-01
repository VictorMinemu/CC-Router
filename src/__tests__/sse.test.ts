import { describe, expect, it } from "vitest";
import { encodeSseEvent, parseSseLines } from "../protocol/sse.js";

describe("SSE helpers", () => {
  it("parses complete data events and keeps partial line remainder", () => {
    const parsed = parseSseLines("data: {\"type\":\"one\"}\n\ndata: {\"type\"");

    expect(parsed.events).toEqual([{ type: "one" }]);
    expect(parsed.remainder).toBe("data: {\"type\"");
  });

  it("names the SSE event after the payload type, as Anthropic SDKs require", () => {
    expect(encodeSseEvent({ type: "message_start" })).toBe(
      "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
    );
    expect(encodeSseEvent({ value: 1 })).toBe("data: {\"value\":1}\n\n");
  });
});
