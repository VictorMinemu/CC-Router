import { describe, expect, it } from "vitest";
import {
  anthropicToChat,
  chatToAnthropic,
  chatToResponses,
  claudeEmulatedParams,
  responsesToChat,
  validateChatCompletionRequest,
} from "../protocol/chat-completions.js";
import type { ChatCompletionRequest } from "../protocol/chat-completions-types.js";

const clockTool = { type: "function" as const, function: { name: "clock", parameters: { type: "object" } } };
const hi = [{ role: "user" as const, content: "Hi" }];

function systemText(req: ChatCompletionRequest): string {
  return (chatToAnthropic(req).system as Array<{ text: string }>).map(b => b.text).join("\n");
}

describe("model aliases on /v1/chat/completions", () => {
  it("resolves openai/default to the configured default model", () => {
    const out = chatToResponses({ model: "openai/default", messages: hi }, { openAIDefaultModel: "gpt-5.5" });
    expect(out.model).toBe("gpt-5.5");
  });

  it("resolves a configured Anthropic alias", () => {
    const out = chatToAnthropic({ model: "anthropic/fast", messages: hi }, { anthropicAliases: { "anthropic/fast": "claude-haiku-5-5" } });
    expect(out.model).toBe("claude-haiku-5-5");
  });
});

describe("tool_choice on Claude subscriptions (forced choice is rejected upstream)", () => {
  it("never sends a forced tool_choice type", () => {
    for (const tool_choice of ["required", { type: "function", function: { name: "clock" } }] as const) {
      const out = chatToAnthropic({ model: "anthropic/claude-sonnet", messages: hi, tools: [clockTool], tool_choice });
      expect(out.tool_choice).toMatchObject({ type: "auto" });
    }
  });

  it("emulates required with an instruction", () => {
    expect(systemText({ model: "anthropic/claude-sonnet", messages: hi, tools: [clockTool], tool_choice: "required" }))
      .toMatch(/must call one of the provided tools/i);
  });

  it("emulates a named function with an instruction naming it", () => {
    const req: ChatCompletionRequest = { model: "anthropic/claude-sonnet", messages: hi, tools: [clockTool], tool_choice: { type: "function", function: { name: "clock" } } };
    expect(systemText(req)).toContain("`clock`");
  });

  it("maps parallel_tool_calls:false to disable_parallel_tool_use", () => {
    const out = chatToAnthropic({ model: "anthropic/claude-sonnet", messages: hi, tools: [clockTool], parallel_tool_calls: false });
    expect(out.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
  });

  it("reports which parameters were emulated", () => {
    expect(claudeEmulatedParams({ model: "anthropic/x", messages: hi, tools: [clockTool], tool_choice: "required", response_format: { type: "json_object" } }))
      .toEqual(["tool_choice", "response_format"]);
    expect(claudeEmulatedParams({ model: "anthropic/x", messages: hi })).toEqual([]);
  });
});

describe("response_format on Claude", () => {
  it("adds a JSON-only instruction for json_object", () => {
    expect(systemText({ model: "anthropic/x", messages: hi, response_format: { type: "json_object" } })).toMatch(/valid JSON object/i);
  });

  it("includes the schema for json_schema", () => {
    const schema = { type: "object", properties: { saludo: { type: "string" } }, required: ["saludo"] };
    const text = systemText({ model: "anthropic/x", messages: hi, response_format: { type: "json_schema", json_schema: { name: "s", schema } } });
    expect(text).toContain(JSON.stringify(schema));
  });

  it("keeps the subscription identity line first", () => {
    const out = chatToAnthropic({ model: "anthropic/x", messages: hi, response_format: { type: "json_object" } });
    expect((out.system as Array<{ text: string }>)[0].text).toBe("You are a Claude agent, built on Anthropic's Claude Agent SDK.");
  });
});

describe("request validation for tools and tool_choice", () => {
  it("accepts tool_choice null as absent", () => {
    const req = { model: "openai/gpt-5", messages: hi, tool_choice: null } as unknown as ChatCompletionRequest;
    expect(validateChatCompletionRequest(req)).toBeNull();
    expect(() => chatToResponses(req)).not.toThrow();
    expect(() => chatToAnthropic(req)).not.toThrow();
  });

  it("rejects a tool without a function name", () => {
    const req = { model: "openai/gpt-5", messages: hi, tools: [{ type: "function" }] } as unknown as ChatCompletionRequest;
    expect(validateChatCompletionRequest(req)).toMatch(/tools/);
  });

  it("rejects an unknown tool_choice value", () => {
    const req = { model: "openai/gpt-5", messages: hi, tools: [clockTool], tool_choice: "sometimes" } as unknown as ChatCompletionRequest;
    expect(validateChatCompletionRequest(req)).toMatch(/tool_choice/);
  });

  it("rejects a named tool_choice for a tool that was not provided", () => {
    const req: ChatCompletionRequest = { model: "openai/gpt-5", messages: hi, tools: [clockTool], tool_choice: { type: "function", function: { name: "weather" } } };
    expect(validateChatCompletionRequest(req)).toMatch(/weather/);
  });
});

describe("image URL safety", () => {
  const check = (url: string) =>
    validateChatCompletionRequest({ model: "openai/gpt-5", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] });

  it("accepts public hostnames that begin with fc or fd", () => {
    for (const url of ["https://www.fda.gov/logo.png", "https://fcc.gov/x.jpg", "https://fd.example.com/a.png", "https://fe80.example.com/a.png"]) {
      expect(check(url), url).toBeNull();
    }
  });

  it("rejects private and mapped IPv6 literals", () => {
    for (const url of ["http://[::ffff:127.0.0.1]/a.png", "http://[::ffff:a00:1]/a.png", "http://[::]/a.png", "http://[fd00::1]/a.png", "http://[fe80::1]/a.png", "http://100.64.0.1/a.png"]) {
      expect(check(url), url).toContain("safe public http");
    }
  });
});

describe("finish_reason for non-streaming replies", () => {
  it("maps Anthropic max_tokens to length", () => {
    const out = anthropicToChat({ id: "m", model: "c", content: [{ type: "text", text: "Hel" }], stop_reason: "max_tokens", usage: {} });
    expect(out.choices[0].finish_reason).toBe("length");
  });

  it("maps an incomplete Codex response to length", () => {
    const out = responsesToChat({ id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "Hel" }] }] } as never);
    expect(out.choices[0].finish_reason).toBe("length");
  });
});
