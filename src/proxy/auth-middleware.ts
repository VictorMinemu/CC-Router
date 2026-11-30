import { timingSafeEqual } from "crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { KeyRegistry } from "../keys/registry.js";
declare module "express-serve-static-core" { interface Request { _ccKeyId?: string | null; } }
export interface KeyAuthOptions { registry: KeyRegistry | null; legacySecret?: string; exemptPaths?: string[]; now?: () => number; }
export function extractPresentedSecret(headers: Record<string, unknown>): string { const auth=String(headers["authorization"]??""); if(auth.startsWith("Bearer "))return auth.slice(7); return typeof headers["x-api-key"]==="string" ? headers["x-api-key"] : ""; }
function isOpenAI(req: Request): boolean { return req.path === "/v1/chat/completions"; }
function unauthorized(req: Request, res: Response, message: string): void {
  if (isOpenAI(req)) res.status(401).json({error:{message,type:"authentication_error",param:null,code:"authentication_error"}});
  else res.status(401).json({type:"error",error:{type:"authentication_error",message}});
}
function matches(a:string,b:string):boolean { const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y); }
export function createKeyAuthMiddleware(opts: KeyAuthOptions): RequestHandler {
  const exempt=new Set(opts.exemptPaths??["/cc-router/health"]), now=opts.now??Date.now;
  return (req:Request,res:Response,next:NextFunction):void=>{
    if(exempt.has(req.path))return next(); const secret=extractPresentedSecret(req.headers as Record<string,unknown>);
    if(!opts.legacySecret && opts.registry && !opts.registry.hasKeys()) return next();
    if(!opts.registry){if(!opts.legacySecret)return next();if(matches(secret,opts.legacySecret)){req._ccKeyId=null;return next();}return unauthorized(req,res,"Invalid or missing proxy authentication token");}
    const found=opts.registry.resolve(secret,now());
    if(found.kind==="legacy"){req._ccKeyId=null;return next();}
    if(found.kind==="unknown")return unauthorized(req,res,"Invalid or missing proxy authentication token");
    if(found.kind==="rejected")return unauthorized(req,res,`API key ${found.reason}`);
    const quota=opts.registry.quotaFor(found.key.id,now());
    if(!quota.allowed){const retry=Math.max(1,Math.ceil((quota.resetAt-now())/1000)),message=`Key quota exhausted for the ${quota.window} window (${quota.used}/${quota.limit} tokens). Retry in ${retry}s.`;res.set("retry-after",String(retry));res.set("x-ccrouter-quota-window",quota.window);res.set("x-ccrouter-quota-used",String(quota.used));res.set("x-ccrouter-quota-limit",String(quota.limit));res.set("x-ccrouter-quota-reset",String(Math.ceil(quota.resetAt/1000)));if(isOpenAI(req))res.status(429).json({error:{message,type:"rate_limit_error",param:null,code:"rate_limit_exceeded"}});else res.status(429).json({type:"error",error:{type:"rate_limit_error",message}});return;}
    req._ccKeyId=found.key.id;next();
  };
}
