import { parseModelRef } from "./model-ref.js";
import type { AnthropicMessagesRequest } from "./anthropic-types.js";
import type { OpenAIResponseCompleted,OpenAIResponsesRequest } from "./openai-responses-types.js";
import type { ChatCompletion,ChatCompletionRequest,ChatMessage } from "./chat-completions-types.js";
export const CLAUDE_SUBSCRIPTION_SYSTEM="You are a Claude agent, built on Anthropic's Claude Agent SDK.";
export function chatToAnthropic(req:ChatCompletionRequest):AnthropicMessagesRequest{
 const system=req.messages.filter(m=>m.role==="system"||m.role==="developer").map(m=>({type:"text" as const,text:m.content??""}));
 const messages=req.messages.filter(m=>!(["system","developer"] as string[]).includes(m.role)).map(m=>{
  if(m.role==="tool")return{role:"user" as const,content:[{type:"tool_result" as const,tool_use_id:m.tool_call_id??"",content:m.content??""}]};
  const blocks:any[]=[];if(m.content)blocks.push({type:"text",text:m.content});for(const c of m.tool_calls??[])blocks.push({type:"tool_use",id:c.id,name:c.function.name,input:parseArgs(c.function.arguments)});
  return{role:m.role==="assistant"?"assistant" as const:"user" as const,content:blocks.length===1&&blocks[0].type==="text"?blocks[0].text:blocks};
 });
 const toolChoice=req.tool_choice==="required"?{type:"any" as const}:req.tool_choice==="none"?{type:"none" as const}:req.tool_choice&&typeof req.tool_choice==="object"?{type:"tool" as const,name:req.tool_choice.function.name}:{type:"auto" as const};
 return{model:parseModelRef(req.model).upstreamModel,system:[{type:"text",text:CLAUDE_SUBSCRIPTION_SYSTEM},...system],messages,tools:req.tools?.map(t=>({name:t.function.name,description:t.function.description,input_schema:t.function.parameters})),max_tokens:req.max_completion_tokens??req.max_tokens??4096,stream:req.stream,temperature:req.temperature,top_p:req.top_p,...(req.tools?.length?{tool_choice:toolChoice}:{})};
}
function parseArgs(value:string):unknown{try{return JSON.parse(value);}catch{return{};}}
export function chatToResponses(req:ChatCompletionRequest):OpenAIResponsesRequest{
 const instructions=req.messages.filter(m=>m.role==="system"||m.role==="developer").map(m=>m.content??"").join("\n")||"You are a helpful assistant.";
 const input:any[]=[];for(const m of req.messages.filter(m=>!(["system","developer"] as string[]).includes(m.role))){if(m.role==="tool"){input.push({type:"function_call_output",call_id:m.tool_call_id??"",output:m.content??""});continue;}input.push({role:m.role,content:[{type:m.role==="assistant"?"output_text":"input_text",text:m.content??""}]});for(const c of m.tool_calls??[])input.push({type:"function_call",call_id:c.id,name:c.function.name,arguments:c.function.arguments});}
 const toolChoice=typeof req.tool_choice==="object"?{type:"function" as const,name:req.tool_choice.function.name}:req.tool_choice;
 const format=req.response_format?.type==="json_schema"?{type:"json_schema" as const,name:req.response_format.json_schema?.name,schema:req.response_format.json_schema?.schema,strict:req.response_format.json_schema?.strict}:req.response_format?{type:req.response_format.type}:undefined;
 return{model:parseModelRef(req.model).upstreamModel,instructions,input,tools:req.tools?.map(t=>({type:"function",name:t.function.name,description:t.function.description,parameters:t.function.parameters})),max_output_tokens:req.max_completion_tokens??req.max_tokens,stream:req.stream,tool_choice:toolChoice,parallel_tool_calls:req.parallel_tool_calls,...(format?{text:{format}}:{})};
}
export function anthropicToChat(body:any):ChatCompletion{const text=(body.content??[]).filter((b:any)=>b.type==="text").map((b:any)=>b.text).join("");const calls=(body.content??[]).filter((b:any)=>b.type==="tool_use").map((b:any)=>({id:b.id,type:"function" as const,function:{name:b.name,arguments:JSON.stringify(b.input??{})}}));return completion(body.id,body.model,{role:"assistant",content:text||null,...(calls.length?{tool_calls:calls}:{})},body.stop_reason==="tool_use"?"tool_calls":"stop",body.usage?.input_tokens??0,body.usage?.output_tokens??0);}
export function responsesToChat(body:OpenAIResponseCompleted):ChatCompletion{const text=(body.output??[]).flatMap((o:any)=>o.type==="message"?o.content:[]).filter((c:any)=>c.type==="output_text").map((c:any)=>c.text).join("");const calls=(body.output??[]).filter((o:any)=>o.type==="function_call").map((o:any)=>({id:o.call_id,type:"function" as const,function:{name:o.name,arguments:o.arguments}}));return completion(body.id,body.model??"",{role:"assistant",content:text||null,...(calls.length?{tool_calls:calls}:{})},calls.length?"tool_calls":"stop",body.usage?.input_tokens??0,body.usage?.output_tokens??0);}
function completion(id:string,model:string,message:ChatMessage,finish:string,prompt:number,output:number):ChatCompletion{return{id,object:"chat.completion",created:Math.floor(Date.now()/1000),model,choices:[{index:0,message,finish_reason:finish}],usage:{prompt_tokens:prompt,completion_tokens:output,total_tokens:prompt+output}};}
