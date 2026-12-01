import { readFileSync } from "fs";
import { describe,expect,it } from "vitest";
describe("CLI bootstrap",()=>{
 it("checks Node before dynamically loading application modules",()=>{const source=readFileSync(new URL("../cli/index.ts",import.meta.url),"utf8");expect(source).not.toMatch(/^import\s/m);expect(source).toContain('await import("./main.js")');});
});
