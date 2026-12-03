import { describe,expect,it } from "vitest";
import { readOpenAIUsage } from "../proxy/openai-usage.js";
describe("readOpenAIUsage",()=>{
 it("reads non-streaming JSON usage",async()=>expect(await readOpenAIUsage(new Response(JSON.stringify({usage:{input_tokens:7,output_tokens:3}}),{headers:{"content-type":"application/json"}}))).toEqual({inputTokens:7,outputTokens:3,cacheReadTokens:0}));
 it("reads streaming response.completed usage",async()=>expect(await readOpenAIUsage(new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n',{headers:{"content-type":"text/event-stream"}}))).toEqual({inputTokens:4,outputTokens:2,cacheReadTokens:0}));
 it("keeps usage from a failed response without marking it complete", async () => {
   const response = new Response('data: {"type":"response.failed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n', {
     headers: { "content-type": "text/event-stream" },
   });
   expect(await readOpenAIUsage(response)).toEqual({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, incomplete: true });
 });
});
