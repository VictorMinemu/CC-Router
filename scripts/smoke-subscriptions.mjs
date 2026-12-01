#!/usr/bin/env node

const baseUrl=(process.env.CC_ROUTER_URL??"http://127.0.0.1:3456").replace(/\/$/,"");
const token=process.env.CC_ROUTER_TOKEN;
const requireAll=process.argv.includes("--require-all");
const testImages=process.argv.includes("--images");
const headers={"content-type":"application/json",...(token?{authorization:`Bearer ${token}`}:{})};

function assert(condition,message){if(!condition)throw new Error(message);}
async function json(path,init){const response=await fetch(`${baseUrl}${path}`,init);const body=await response.json();if(!response.ok)throw new Error(`${path} returned ${response.status}: ${body.error?.message??"unknown error"}`);return body;}
async function chat(model,body){return json("/v1/chat/completions",{method:"POST",headers,body:JSON.stringify({model,...body})});}

async function textSmoke(model,provider){const marker=`${provider.toUpperCase()}_TEXT_OK`;const body=await chat(model,{messages:[{role:"user",content:`Reply with exactly: ${marker}`}],max_completion_tokens:32});assert(body.choices?.[0]?.message?.content?.trim()===marker,`${provider} text marker mismatch`);return{usage:body.usage?.total_tokens??0};}

async function streamSmoke(model,provider){const marker=`${provider.toUpperCase()} STREAM OK`;const response=await fetch(`${baseUrl}/v1/chat/completions`,{method:"POST",headers,body:JSON.stringify({model,stream:true,stream_options:{include_usage:true},messages:[{role:"user",content:`Reply with exactly three words: ${marker}`}],max_completion_tokens:32})});assert(response.ok,`${provider} stream returned ${response.status}`);const raw=await response.text();const events=raw.split(/\r?\n/).filter(line=>line.startsWith("data: ")&&!line.includes("[DONE]")).map(line=>JSON.parse(line.slice(6)));const text=events.map(event=>event.choices?.[0]?.delta?.content??"").join("").trim();assert(text===marker,`${provider} stream marker mismatch`);assert(raw.includes("data: [DONE]"),`${provider} stream omitted DONE`);const usage=events.map(event=>event.usage).find(Boolean);assert(usage?.total_tokens>0,`${provider} stream omitted usage`);return{chunks:events.length,usage:usage.total_tokens};}

async function toolSmoke(model,provider){const body=await chat(model,{messages:[{role:"user",content:"Call get_weather for Bogota. Do not answer directly."}],tools:[{type:"function",function:{name:"get_weather",description:"Get weather",parameters:{type:"object",properties:{city:{type:"string"}},required:["city"]}}}],tool_choice:{type:"function",function:{name:"get_weather"}},max_completion_tokens:64});const call=body.choices?.[0]?.message?.tool_calls?.[0];assert(body.choices?.[0]?.finish_reason==="tool_calls",`${provider} tool finish reason mismatch`);assert(call?.function?.name==="get_weather",`${provider} tool name mismatch`);assert(JSON.parse(call.function.arguments).city.toLowerCase().includes("bogot"),`${provider} tool arguments mismatch`);return{tool:call.function.name};}

async function imageSmoke(){const body=await json("/v1/images/generations",{method:"POST",headers,body:JSON.stringify({model:"gpt-image-2.5-flare",prompt:"A simple solid blue square on a white background",quality:"low",size:"1024x1024"})});const bytes=body.data?.[0]?.b64_json?.length??0;assert(bytes>1000,"image response did not contain base64 image data");return{format:body.output_format,size:body.size,base64Characters:bytes};}

const health=await json("/cc-router/health",{headers});
const models=await json("/v1/models",{headers});
const ids=(models.data??[]).map(model=>model.id);
const selected={anthropic:ids.find(id=>id.startsWith("anthropic/")),openai:ids.find(id=>id.startsWith("openai/"))};
const missing=Object.entries(selected).filter(([,model])=>!model).map(([provider])=>provider);
if(requireAll&&missing.length)throw new Error(`Missing required providers: ${missing.join(", ")}`);

const results={health:health.status,providers:{}};
for(const [provider,model] of Object.entries(selected)){
  if(!model){results.providers[provider]={skipped:"no discovered model"};continue;}
  results.providers[provider]={model,text:await textSmoke(model,provider),stream:await streamSmoke(model,provider),tools:await toolSmoke(model,provider)};
}
if(testImages){assert(selected.openai,"Images require an OpenAI subscription model");results.images=await imageSmoke();}
console.log(JSON.stringify(results,null,2));
