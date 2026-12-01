export interface ChatTextPart { type:"text"; text:string; }
export interface ChatImagePart { type:"image_url"; image_url:{url:string;detail?:"auto"|"low"|"high"}; }
export type ChatContentPart = ChatTextPart | ChatImagePart;
export interface ChatMessage { role:"system"|"developer"|"user"|"assistant"|"tool"; content:string|ChatContentPart[]|null; tool_call_id?:string; tool_calls?:Array<{id:string;type:"function";function:{name:string;arguments:string}}>; }
export interface ChatTool { type:"function"; function:{name:string;description?:string;parameters:Record<string,unknown>}; }
export interface ChatCompletionRequest {
  model:string;
  messages:ChatMessage[];
  tools?:ChatTool[];
  tool_choice?:"none"|"auto"|"required"|{type:"function";function:{name:string}};
  parallel_tool_calls?:boolean;
  stream?:boolean;
  stream_options?:{include_usage?:boolean};
  max_tokens?:number;
  max_completion_tokens?:number;
  temperature?:number;
  top_p?:number;
  n?:number;
  response_format?:{type:"text"|"json_object"|"json_schema";json_schema?:{name:string;schema:Record<string,unknown>;strict?:boolean}};
}
export interface ChatCompletion { id:string;object:"chat.completion";created:number;model:string;choices:Array<{index:number;message:ChatMessage;finish_reason:string|null}>;usage:{prompt_tokens:number;completion_tokens:number;total_tokens:number}; }
