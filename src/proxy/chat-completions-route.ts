import express,{type Express,type Request,type Response} from "express";
import {selectRoute} from "../providers/route-selector.js";import {forwardOpenAICodexResponse} from "../providers/openai/codex-transport.js";
import type {Account} from "./types.js";import type {OpenAISubscriptionAccount} from "../providers/openai/token-refresher.js";import type {ModelRoutingConfig} from "../protocol/model-ref.js";
import {anthropicToChat,chatToAnthropic,chatToResponses,responsesToChat} from "../protocol/chat-completions.js";import type {ChatCompletionRequest} from "../protocol/chat-completions-types.js";import {readOpenAIUsage,type OpenAIUsage} from "./openai-usage.js";
type ForwardArgs={body:any;headers:Record<string,string>;account:any;stream:boolean};type Forward=(args:ForwardArgs)=>Promise<globalThis.Response>;
export interface ChatCompletionsOptions{getAnthropicAccount:()=>Account|null;getOpenAIAccount:()=>OpenAISubscriptionAccount|null;prepareOpenAIAccount?:(a:OpenAISubscriptionAccount)=>Promise<boolean>;forwardAnthropic?:Forward;forwardOpenAI?:Forward;modelRouting?:ModelRoutingConfig;onUsage?:(req:Request,d:{accountId:string;model:string;statusCode:number;usage:OpenAIUsage})=>void;}
const claudeHeaders=(token:string)=>({authorization:`Bearer ${token}`,"content-type":"application/json","anthropic-version":"2023-06-01","anthropic-beta":"claude-code-20250219,oauth-2025-04-20","x-app":"cli","user-agent":"claude-cli/2.1.332 (external, sdk-cli)","anthropic-dangerous-direct-browser-access":"true"});
const codexHeaders=(account:OpenAISubscriptionAccount)=>{const accountId=chatGptAccountId(account.accessToken);return{authorization:`Bearer ${account.accessToken}`,"content-type":"application/json",accept:"text/event-stream",originator:"codex_exec","user-agent":"codex_exec/0.172.0",version:"0.172.0",...(accountId?{"chatgpt-account-id":accountId}:{})};};
function chatGptAccountId(token:string):string|undefined{try{const payload=JSON.parse(Buffer.from(token.split(".")[1]??"","base64url").toString()) as Record<string,any>;return payload["https://api.openai.com/auth"]?.chatgpt_account_id;}catch{return undefined;}}
const defaultAnthropic:Forward=({body,headers})=>fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers,body:JSON.stringify(body)});
const defaultOpenAI:Forward=({body,account,stream,headers})=>forwardOpenAICodexResponse({body,account,stream,headers});
export function mountChatCompletionsRoute(app:Express,opts:ChatCompletionsOptions):void{
 app.post("/v1/chat/completions",express.json({limit:"50mb"}),async(req:Request,res:Response)=>{try{
  const body=req.body as ChatCompletionRequest;if(!body||typeof body.model!=="string"||!Array.isArray(body.messages)){res.status(400).json({error:{message:"model and messages are required",type:"invalid_request_error",param:null,code:"invalid_request"}});return;}
  const route=selectRoute(body.model,opts.modelRouting);
  if(route.provider==="anthropic_subscription"){
   const account=opts.getAnthropicAccount();if(!account){noAccounts(res,"Anthropic");return;}const providerBody=chatToAnthropic(body),upstream=await(opts.forwardAnthropic??defaultAnthropic)({body:providerBody,headers:claudeHeaders(account.tokens.accessToken),account,stream:body.stream===true});await finish(upstream,req,res,body,account.id,route.upstreamModel,"anthropic",opts);
  }else{
   const account=opts.getOpenAIAccount();if(!account){noAccounts(res,"OpenAI");return;}if(opts.prepareOpenAIAccount&&!await opts.prepareOpenAIAccount(account)){res.status(401).json({error:{message:"OpenAI token refresh failed",type:"authentication_error",param:null,code:"authentication_error"}});return;}const providerBody=chatToResponses(body),upstream=await(opts.forwardOpenAI??defaultOpenAI)({body:providerBody,headers:codexHeaders(account),account,stream:body.stream===true});await finish(upstream,req,res,body,account.id,route.upstreamModel,"openai",opts);
  }
 }catch(e){res.status(502).json({error:{message:(e as Error).message,type:"upstream_error",param:null,code:"upstream_error"}});}});
}
function noAccounts(res:Response,name:string){res.status(503).json({error:{message:`No ${name} subscription accounts configured`,type:"service_unavailable",param:null,code:"no_accounts"}});}
async function finish(upstream:globalThis.Response,req:Request,res:Response,request:ChatCompletionRequest,accountId:string,model:string,provider:"anthropic"|"openai",opts:ChatCompletionsOptions){
 const usage=provider==="openai"?readOpenAIUsage(upstream.clone()):readAnthropicUsage(upstream.clone());if(!upstream.ok){res.status(upstream.status).send(await upstream.text());return;}
 if(request.stream){await streamAsChat(upstream,res,model,provider);}else{const result=provider==="anthropic"?anthropicToChat(await upstream.json()):responsesToChat(await collectCodex(upstream));res.json(result);}
 opts.onUsage?.(req,{accountId,model,statusCode:upstream.status,usage:await usage});
}
async function readAnthropicUsage(r:globalThis.Response):Promise<OpenAIUsage>{try{const b:any=await r.json();return{inputTokens:b.usage?.input_tokens??0,outputTokens:b.usage?.output_tokens??0};}catch{return{inputTokens:0,outputTokens:0};}}
async function collectCodex(r:globalThis.Response):Promise<any>{const text=await r.text();for(const line of text.split("\n").reverse()){if(!line.startsWith("data: "))continue;try{const e=JSON.parse(line.slice(6));if(e.type==="response.completed")return e.response;}catch{}}throw new Error("Codex stream ended without response.completed");}
async function streamAsChat(upstream:globalThis.Response,res:Response,model:string,provider:"anthropic"|"openai"){
 res.status(upstream.status);res.setHeader("content-type","text/event-stream");const text=await upstream.text();const id=`chatcmpl-${Date.now()}`,created=Math.floor(Date.now()/1000);
 const emit=(delta:Record<string,unknown>,finish:string|null=null)=>res.write(`data: ${JSON.stringify({id,object:"chat.completion.chunk",created,model,choices:[{index:0,delta,finish_reason:finish}]})}\n\n`);
 for(const line of text.split("\n")){if(!line.startsWith("data: "))continue;try{const e=JSON.parse(line.slice(6));
  if(provider==="anthropic"&&e.type==="content_block_delta"&&e.delta?.type==="text_delta")emit({content:e.delta.text});
  else if(provider==="openai"&&e.type==="response.output_text.delta")emit({content:e.delta});
  else if(provider==="anthropic"&&e.type==="content_block_start"&&e.content_block?.type==="tool_use")emit({tool_calls:[{index:e.index??0,id:e.content_block.id,type:"function",function:{name:e.content_block.name,arguments:""}}]});
  else if(provider==="anthropic"&&e.type==="content_block_delta"&&e.delta?.type==="input_json_delta")emit({tool_calls:[{index:e.index??0,function:{arguments:e.delta.partial_json??""}}]});
  else if(provider==="openai"&&e.type==="response.output_item.added"&&e.item?.type==="function_call")emit({tool_calls:[{index:e.output_index??0,id:e.item.call_id,type:"function",function:{name:e.item.name,arguments:e.item.arguments??""}}]});
  else if(provider==="openai"&&e.type==="response.function_call_arguments.delta")emit({tool_calls:[{index:e.output_index??0,function:{arguments:e.delta??""}}]});
 }catch{}}
 emit({},text.includes('"tool_use"')||text.includes('"function_call"')?"tool_calls":"stop");res.write("data: [DONE]\n\n");res.end();
}
