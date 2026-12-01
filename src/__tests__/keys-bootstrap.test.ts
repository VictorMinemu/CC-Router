import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs"; import { tmpdir } from "os"; import { join } from "path";
import { createKeysSubsystem } from "../keys/bootstrap.js"; import { generateKeySecret } from "../keys/key-secret.js"; import { HOUR_MS } from "../keys/windows.js";
import { openDatabase, runMigrations } from "../storage/db.js"; import { KeysRepo } from "../storage/keys-repo.js"; import { UsageRepo } from "../storage/usage-repo.js";
const NOW=Date.UTC(2026,7,31,12,30),dirs:string[]=[];function path(){const d=mkdtempSync(join(tmpdir(),"ccr-boot-"));dirs.push(d);return join(d,"router.db");}
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});vi.restoreAllMocks();});
describe("healthy",()=>{
  it("comes up",()=>{const s=createKeysSubsystem({dbPath:path(),now:()=>NOW});expect(s.degraded).toBe(false);expect(s.registry).not.toBeNull();s.shutdown();});
  it("migrates",()=>{const p=path(),s=createKeysSubsystem({dbPath:p,now:()=>NOW});s.shutdown();const db=openDatabase(p);expect(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get()).toMatchObject({n:1});db.close();});
  it("loads keys",()=>{const p=path(),db=openDatabase(p);runMigrations(db);const k=generateKeySecret();new KeysRepo(db).create({name:"k",owner:"v"},k,NOW);db.close();const s=createKeysSubsystem({dbPath:p,now:()=>NOW});expect(s.registry!.resolve(k.secret,NOW)).toMatchObject({kind:"ok"});s.shutdown();});
  it("rebuilds usage",()=>{const p=path(),db=openDatabase(p);runMigrations(db);const k=generateKeySecret(),row=new KeysRepo(db).create({name:"k",owner:"v",limit5h:100},k,NOW);new UsageRepo(db).insertBatch([{ts:NOW-HOUR_MS,keyId:row.id,accountId:"a",model:"m",inputTokens:150,outputTokens:0,cacheReadTokens:0,cacheCreationTokens:0,statusCode:200,durationMs:1,path:"/v1/messages",source:"cli"}]);db.close();const s=createKeysSubsystem({dbPath:p,now:()=>NOW});expect(s.registry!.quotaFor(row.id,NOW).allowed).toBe(false);s.shutdown();});
  it("prunes old events",()=>{const p=path(),db=openDatabase(p);runMigrations(db);new UsageRepo(db).insertBatch([{ts:NOW-40*24*HOUR_MS,keyId:null,accountId:"a",model:"m",inputTokens:1,outputTokens:0,cacheReadTokens:0,cacheCreationTokens:0,statusCode:200,durationMs:1,path:"/v1/messages",source:"cli"}]);db.close();const s=createKeysSubsystem({dbPath:p,now:()=>NOW});expect(s.usageRepo!.countEvents()).toBe(0);s.shutdown();});
});
describe("degraded",()=>{
  function broken(){const p=path();writeFileSync(p,"not sqlite");return p;}
  it("degrades without throwing",()=>{const s=createKeysSubsystem({dbPath:broken(),now:()=>NOW});expect(s.degraded).toBe(true);expect(s.registry).toBeNull();});
  it("explains why",()=>expect(createKeysSubsystem({dbPath:broken()}).degradedReason).toBeTruthy());
  it("reports onError",()=>{const onError=vi.fn();expect(()=>createKeysSubsystem({dbPath:broken(),onError})).not.toThrow();expect(onError).toHaveBeenCalled();});
  it("shuts down cleanly",()=>expect(()=>createKeysSubsystem({dbPath:broken()}).shutdown()).not.toThrow());
});
