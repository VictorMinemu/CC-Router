import { describe,expect,it } from "vitest";
import { chatToAnthropic,chatToResponses,anthropicToChat,responsesToChat,validateChatCompletionRequest } from "../protocol/chat-completions.js";
const request={model:"anthropic/claude-sonnet",messages:[{role:"system" as const,content:"Be terse"},{role:"user" as const,content:"Hi"}],tools:[{type:"function" as const,function:{name:"clock",description:"time",parameters:{type:"object"}}}]};
describe("chatToAnthropic",()=>{
 it("prepends mandatory subscription identity",()=>{const out=chatToAnthropic(request);expect(out.system).toEqual([{type:"text",text:"You are a Claude agent, built on Anthropic's Claude Agent SDK."},{type:"text",text:"Be terse"}]);expect(out.messages).toEqual([{role:"user",content:"Hi"}]);});
 it("maps tools",()=>expect(chatToAnthropic(request).tools?.[0]).toMatchObject({name:"clock",input_schema:{type:"object"}}));
 it("maps remote and base64 image inputs without changing their bytes",()=>{
  const out=chatToAnthropic({model:"anthropic/claude-sonnet",messages:[{role:"user",content:[
   {type:"text",text:"compare"},
   {type:"image_url",image_url:{url:"https://example.com/cat.png",detail:"high"}},
   {type:"image_url",image_url:{url:"data:image/png;base64,AQID"}},
  ]}]});
  expect(out.messages[0]).toEqual({role:"user",content:[
   {type:"text",text:"compare"},
   {type:"image",source:{type:"url",url:"https://example.com/cat.png"}},
   {type:"image",source:{type:"base64",media_type:"image/png",data:"AQID"}},
  ]});
 });
});
describe("chatToResponses",()=>{
 it("maps system to instructions and messages to input",()=>expect(chatToResponses({...request,model:"openai/gpt-5"})).toMatchObject({model:"gpt-5",instructions:"Be terse",input:[{role:"user",content:[{type:"input_text",text:"Hi"}]}]}));
 it("maps image inputs to Responses input_image parts",()=>expect(chatToResponses({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"https://example.com/cat.png",detail:"low"}}]}]}).input).toEqual([
  {role:"user",content:[{type:"input_image",image_url:"https://example.com/cat.png",detail:"low"}]},
 ]));
});
describe("validateChatCompletionRequest",()=>{
 it("rejects unsupported image URL schemes before forwarding",()=>expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"file:///etc/passwd"}}]}]})).toContain("http, https, or base64 data URL"));
 it("rejects malformed base64 image data",()=>expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,%%%"}}]}]})).toContain("valid base64"));
 it("rejects image parts in assistant messages",()=>expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"assistant",content:[{type:"image_url",image_url:{url:"https://example.com/cat.png"}}]}]})).toContain("user messages"));
 it("accepts remote and supported base64 user images",()=>expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"https://example.com/cat.png"}},{type:"image_url",image_url:{url:"data:image/webp;base64,AQID"}}]}]})).toBeNull());
 it("rejects empty messages and unknown runtime roles",()=>{expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[]})).toContain("at least one");expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"root",content:"hi"} as any]})).toContain("role");});
 it("rejects invalid runtime content before translation",()=>expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:{text:"hi"} as any}]})).toContain("content"));
 it("rejects non-canonical base64 and unsafe remote image URLs",()=>{expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url:"data:image/png;base64,A"}}]}]})).toContain("valid base64");for(const url of ["http://","http://user:pass@example.com/a.png","http://127.0.0.1/a.png","http://169.254.169.254/latest/meta-data","http://10.0.0.1/a.png","http://[::1]/a.png"]){expect(validateChatCompletionRequest({model:"openai/gpt-5",messages:[{role:"user",content:[{type:"image_url",image_url:{url}}]}]}),url).toContain("safe public http");}});
});
describe("provider responses",()=>{
 it("normalizes Anthropic text and usage",()=>expect(anthropicToChat({id:"m1",model:"claude",content:[{type:"text",text:"Hello"}],stop_reason:"end_turn",usage:{input_tokens:2,output_tokens:1}})).toMatchObject({id:"m1",object:"chat.completion",choices:[{message:{role:"assistant",content:"Hello"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}}));
 it("normalizes Codex text",()=>expect(responsesToChat({id:"r1",model:"gpt",output:[{type:"message",content:[{type:"output_text",text:"Hello"}]}],usage:{input_tokens:2,output_tokens:1}})).toMatchObject({id:"r1",choices:[{message:{content:"Hello"}}],usage:{total_tokens:3}}));
});
