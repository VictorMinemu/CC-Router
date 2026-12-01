import { describe, expect, it, vi } from "vitest";
import { generateKeySecret } from "../keys/key-secret.js";
import { KeyRegistry } from "../keys/registry.js";
import { createKeyAuthMiddleware, extractPresentedSecret } from "../proxy/auth-middleware.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo } from "../storage/keys-repo.js";
const NOW = Date.UTC(2026,7,31,12,30);
function res() { const r: any = { statusCode: 0, body: undefined, headers: {}, status(n:number){r.statusCode=n;return r;}, json(v:unknown){r.body=v;return r;}, set(k:string,v:string|number){r.headers[k.toLowerCase()]=v;return r;} }; return r; }
function req(headers: Record<string,string>, path="/v1/messages") { return { headers, path } as any; }
function setup(o:{legacySecret?:string;limit5h?:number|null}={}) { const db=openDatabase(":memory:");runMigrations(db);const repo=new KeysRepo(db), secret=generateKeySecret(), row=repo.create({name:"k",owner:"v",limit5h:o.limit5h??null},secret,NOW), registry=new KeyRegistry({repo,legacySecret:o.legacySecret});registry.reload();return {repo,registry,row,secret:secret.secret,mw:createKeyAuthMiddleware({registry,now:()=>NOW})}; }
describe("extractPresentedSecret",()=>{
  it("reads bearer",()=>expect(extractPresentedSecret({authorization:"Bearer abc"})).toBe("abc"));
  it("reads x-api-key",()=>expect(extractPresentedSecret({"x-api-key":"abc"})).toBe("abc"));
  it("prefers bearer",()=>expect(extractPresentedSecret({authorization:"Bearer a","x-api-key":"b"})).toBe("a"));
  it("returns empty",()=>expect(extractPresentedSecret({})).toBe(""));
  it("ignores basic",()=>expect(extractPresentedSecret({authorization:"Basic abc"})).toBe(""));
});
describe("accepting",()=>{
  it("calls next",()=>{const {mw,secret}=setup(),n=vi.fn();mw(req({authorization:`Bearer ${secret}`}),res(),n);expect(n).toHaveBeenCalledOnce();});
  it("attaches id",()=>{const {mw,secret,row}=setup(),q=req({authorization:`Bearer ${secret}`});mw(q,res(),vi.fn());expect(q._ccKeyId).toBe(row.id);});
  it("accepts x-api-key",()=>{const {mw,secret}=setup(),n=vi.fn();mw(req({"x-api-key":secret}),res(),n);expect(n).toHaveBeenCalledOnce();});
  it("exempts health",()=>{const {mw}=setup(),n=vi.fn();mw(req({},"/cc-router/health"),res(),n);expect(n).toHaveBeenCalledOnce();});
});
describe("legacy",()=>{
  it("accepts old secret",()=>{const {mw}=setup({legacySecret:"old"}),n=vi.fn();mw(req({authorization:"Bearer old"}),res(),n);expect(n).toHaveBeenCalledOnce();});
  it("sets null id",()=>{const {mw}=setup({legacySecret:"old"}),q=req({authorization:"Bearer old"});mw(q,res(),vi.fn());expect(q._ccKeyId).toBeNull();});
  it("never quotas legacy",()=>{const {mw}=setup({legacySecret:"old",limit5h:0}),n=vi.fn();mw(req({authorization:"Bearer old"}),res(),n);expect(n).toHaveBeenCalledOnce();});
});
describe("401",()=>{
  it("rejects unknown",()=>{const {mw}=setup(),r=res(),n=vi.fn();mw(req({authorization:"Bearer nope"}),r,n);expect(r.statusCode).toBe(401);expect(n).not.toHaveBeenCalled();});
  it("rejects missing",()=>{const {mw}=setup(),r=res();mw(req({}),r,vi.fn());expect(r.statusCode).toBe(401);});
  it("uses anthropic envelope",()=>{const {mw}=setup(),r=res();mw(req({authorization:"Bearer nope"}),r,vi.fn());expect(r.body).toMatchObject({type:"error",error:{type:"authentication_error"}});});
  it("uses OpenAI envelope for chat completions",()=>{const {mw}=setup(),r=res();mw(req({authorization:"Bearer nope"},"/v1/chat/completions"),r,vi.fn());expect(r.body).toEqual({error:{message:"Invalid or missing proxy authentication token",type:"authentication_error",param:null,code:401,metadata:{reason:"authentication_error"}}});});
  it("rejects revoked",()=>{const {repo,registry,mw,secret,row}=setup();repo.revoke(row.id,NOW);registry.reload();const r=res();mw(req({authorization:`Bearer ${secret}`}),r,vi.fn());expect(r.statusCode).toBe(401);});
});
describe("429",()=>{
  function blocked(){const x=setup({limit5h:100});x.registry.recordUsage(x.row.id,NOW,120);const r=res();x.mw(req({authorization:`Bearer ${x.secret}`}),r,vi.fn());return r;}
  it("blocks exhausted",()=>expect(blocked().statusCode).toBe(429));
  it("uses envelope",()=>expect(blocked().body).toMatchObject({type:"error",error:{type:"rate_limit_error"}}));
  it("uses OpenAI envelope for chat completions",()=>{const x=setup({limit5h:100});x.registry.recordUsage(x.row.id,NOW,120);const r=res();x.mw(req({authorization:`Bearer ${x.secret}`},"/v1/chat/completions"),r,vi.fn());expect(r.body).toMatchObject({error:{type:"rate_limit_error",code:429,param:null,metadata:{reason:"rate_limit_exceeded"}}});expect(r.body.type).toBeUndefined();});
  it("sets retry-after",()=>expect(Number(blocked().headers["retry-after"])).toBeGreaterThanOrEqual(1));
  it("reports quota headers as HTTP strings",()=>{const r=blocked();expect(r.headers["x-ccrouter-quota-window"]).toBe("5h");expect(r.headers["x-ccrouter-quota-used"]).toBe("120");expect(r.headers["x-ccrouter-quota-limit"]).toBe("100");expect(r.headers["x-ccrouter-quota-reset"]).toMatch(/^\d+$/);});
});
describe("degraded",()=>{
  it("accepts legacy",()=>{const m=createKeyAuthMiddleware({registry:null,legacySecret:"old"}),n=vi.fn();m(req({authorization:"Bearer old"}),res(),n);expect(n).toHaveBeenCalledOnce();});
  it("rejects wrong",()=>{const m=createKeyAuthMiddleware({registry:null,legacySecret:"old"}),r=res();m(req({authorization:"Bearer no"}),r,vi.fn());expect(r.statusCode).toBe(401);});
  it("allows all without secret",()=>{const m=createKeyAuthMiddleware({registry:null}),n=vi.fn();m(req({}),res(),n);expect(n).toHaveBeenCalledOnce();});
});
describe("healthy open mode",()=>{
  it("allows requests when no legacy secret and no API keys exist",()=>{const db=openDatabase(":memory:");runMigrations(db);const registry=new KeyRegistry({repo:new KeysRepo(db)});registry.reload();const mw=createKeyAuthMiddleware({registry}),next=vi.fn();mw(req({}),res(),next);expect(next).toHaveBeenCalledOnce();});
});
