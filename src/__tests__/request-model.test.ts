import { describe, expect, it } from "vitest";
import { requestedModelName } from "../proxy/request-model.js";

describe("requestedModelName", () => {
  it("returns the model named in the request body", () => {
    expect(requestedModelName({ model: "claude-sonnet-5-5", messages: [] })).toBe("claude-sonnet-5-5");
    expect(requestedModelName({ model: "  claude-haiku-4-5  " })).toBe("claude-haiku-4-5");
  });

  it("falls back to '-' when there is no usable model", () => {
    expect(requestedModelName(undefined)).toBe("-");
    expect(requestedModelName(null)).toBe("-");
    expect(requestedModelName({})).toBe("-");
    expect(requestedModelName({ model: "   " })).toBe("-");
    expect(requestedModelName({ model: 42 })).toBe("-");
  });
});
