import { describe,expect,it } from "vitest";
import { chatToAnthropic,chatToResponses,anthropicToChat,responsesToChat } from "../protocol/chat-completions.js";
const request={model:"anthropic/claude-sonnet",messages:[{role:"system" as const,content:"Be terse"},{role:"user" as const,content:"Hi"}],tools:[{type:"function" as const,function:{name:"clock",description:"time",parameters:{type:"object"}}}]};
describe("chatToAnthropic",()=>{
 it("prepends mandatory subscription identity",()=>{const out=chatToAnthropic(request);expect(out.system).toEqual([{type:"text",text:"You are a Claude agent, built on Anthropic's Claude Agent SDK."},{type:"text",text:"Be terse"}]);expect(out.messages).toEqual([{role:"user",content:"Hi"}]);});
 it("maps tools",()=>expect(chatToAnthropic(request).tools?.[0]).toMatchObject({name:"clock",input_schema:{type:"object"}}));
});
describe("chatToResponses",()=>{
 it("maps system to instructions and messages to input",()=>expect(chatToResponses({...request,model:"openai/gpt-5"})).toMatchObject({model:"gpt-5",instructions:"Be terse",input:[{role:"user",content:[{type:"input_text",text:"Hi"}]}]}));
});
describe("provider responses",()=>{
 it("normalizes Anthropic text and usage",()=>expect(anthropicToChat({id:"m1",model:"claude",content:[{type:"text",text:"Hello"}],stop_reason:"end_turn",usage:{input_tokens:2,output_tokens:1}})).toMatchObject({id:"m1",object:"chat.completion",choices:[{message:{role:"assistant",content:"Hello"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}}));
 it("normalizes Codex text",()=>expect(responsesToChat({id:"r1",model:"gpt",output:[{type:"message",content:[{type:"output_text",text:"Hello"}]}],usage:{input_tokens:2,output_tokens:1}})).toMatchObject({id:"r1",choices:[{message:{content:"Hello"}}],usage:{total_tokens:3}}));
});
