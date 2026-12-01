import express from "express";
import { createServer } from "http";
import { describe, expect, it, vi } from "vitest";
import { mountImagesRoute } from "../proxy/images-route.js";

const account:any={id:"o",provider:"openai_subscription",accessToken:"token",refreshToken:"refresh",expiresAt:Date.now()+60_000,enabled:true};

async function request(options:any,body:any){
  const app=express();mountImagesRoute(app,options);const server=createServer(app);await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address() as any;
  try{return await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
}

describe("images generations route",()=>{
  it("maps an Image API request to a forced Responses image tool and returns b64_json",async()=>{
    const forward=vi.fn(async({body}:any)=>{
      expect(body).toMatchObject({model:"gpt-6.2-sol",input:[{role:"user",content:[{type:"input_text",text:"a blue square"}]}],tool_choice:{type:"image_generation"},stream:true});
      expect(body.tools[0]).toMatchObject({type:"image_generation",model:"gpt-image-2.5-flare",quality:"low",size:"1024x1024"});
      expect(body.tools[0]).not.toHaveProperty("n");
      return new Response([
        'data: {"type":"response.output_item.done","item":{"type":"image_generation_call","result":"AQID","revised_prompt":"A solid blue square","output_format":"png","size":"1024x1024","quality":"low"}}',
        'data: {"type":"response.completed","response":{"created_at":123,"usage":{"input_tokens":4,"output_tokens":6,"total_tokens":10}}}',
        "",
      ].join("\n\n"),{headers:{"content-type":"text/event-stream"}});
    });
    const res=await request({getOpenAIAccount:()=>account,forwardOpenAI:forward},{model:"gpt-image-2.5-flare",prompt:"a blue square",quality:"low",size:"1024x1024"});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({created:123,data:[{b64_json:"AQID",revised_prompt:"A solid blue square"}],output_format:"png",quality:"low",size:"1024x1024",usage:{input_tokens:4,output_tokens:6,total_tokens:10}});
  });

  it("streams Image API partial and completed events",async()=>{
    const forward=async()=>new Response([
      'data: {"type":"response.image_generation_call.partial_image","partial_image_b64":"PART","partial_image_index":0}',
      'data: {"type":"response.output_item.done","item":{"type":"image_generation_call","result":"FINAL","output_format":"png"}}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}',
      "",
    ].join("\n\n"),{headers:{"content-type":"text/event-stream"}});
    const res=await request({getOpenAIAccount:()=>account,forwardOpenAI:forward},{prompt:"a blue square",stream:true,partial_images:1});
    const text=await res.text();
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain("event: image_generation.partial_image");
    expect(text).toContain('"b64_json":"PART"');
    expect(text).toContain("event: image_generation.completed");
    expect(text).toContain('"b64_json":"FINAL"');
    expect(text).toContain('"total_tokens":3');
    expect(text).toContain("data: [DONE]");
  });

  it("rejects missing prompts without calling a provider",async()=>{const forward=vi.fn();const res=await request({getOpenAIAccount:()=>account,forwardOpenAI:forward},{prompt:""});expect(res.status).toBe(400);expect(await res.json()).toMatchObject({error:{type:"invalid_request_error"}});expect(forward).not.toHaveBeenCalled();});
  it("returns a clear capability error when no OpenAI subscription exists",async()=>{const res=await request({getOpenAIAccount:()=>null},{prompt:"a blue square"});expect(res.status).toBe(501);expect(await res.json()).toMatchObject({error:{type:"unsupported_capability",code:"image_generation_unavailable"}});});
  it("terminates midstream provider failures with an error and DONE",async()=>{const onUsage=vi.fn();const forward=async()=>new Response('data: {"type":"response.in_progress","response":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\ndata: {"type":"error","error":{"message":"image failed"}}\n\n',{headers:{"content-type":"text/event-stream"}});const res=await request({getOpenAIAccount:()=>account,forwardOpenAI:forward,onUsage},{prompt:"a blue square",stream:true});const text=await res.text();expect(text).toContain("event: error");expect(text).toContain("image failed");expect(text).toContain("data: [DONE]");expect(onUsage).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({statusCode:502,usage:{inputTokens:5,outputTokens:1}}));});
  it("turns truncated image streams into an error event",async()=>{const forward=async()=>new Response('data: {"type":"response.in_progress"}\n\n',{headers:{"content-type":"text/event-stream"}});const res=await request({getOpenAIAccount:()=>account,forwardOpenAI:forward},{prompt:"a blue square",stream:true});const text=await res.text();expect(text).toContain("ended before completion");expect(text).toContain("data: [DONE]");});
});
