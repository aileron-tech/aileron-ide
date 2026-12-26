import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createWriteTool, createEditTool } from "../src/tools.ts";
import type { VfsAutoHealPlan } from "../../aileron-ide/src/vfs-auto-heal.ts";
import { buildVfsForSession, parseCliArgs, type ArchAdmissionEvent } from "../src/cli.ts";
import { IdeBus } from "../src/ide-bus.ts";
import { createInlineCompletion } from "../../aileron-ide/src/inline-completion.ts";

const exported = 'export { charge } from "./cost.ts";\n';
const rawImport = 'import { charge as price } from "./infra/cost.ts";\nexport const total = price;\n';

async function runImport(mode: "repair" | "enforce" | "production" | "advisory", index = exported, target = "check.ts",
  source: "write" | "edit" = "write", entries = "infra/index.ts", proposal = rawImport,
  git?: { ignore: string; respect?: boolean; nested?: string; tracked?: boolean; plain?: boolean },
  originalText="export const total = 0;\n", ...siblings:{path:string;content:string}[]) {
  const cwd = mkdtempSync(join(tmpdir(), "repair-"));
  const modules = new Set(mode === "production" ? ["ts", "shell", "arch"] as const : ["ts", "shell"] as const);
  const bus = new IdeBus(cwd, modules);
  try {
    for (const dir of [".wingbox","infra","core"]) mkdirSync(join(cwd,dir));
    writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({compilerOptions:{
      target:"ES2022",module:"ESNext",moduleResolution:"Bundler",allowImportingTsExtensions:true,noEmit:true,
    }}));
    writeFileSync(join(cwd, ".wingbox/config.yaml"), policy +
      "  public_exports:\n    - module: infra\n      entrypoints: ["+entries+"]\n");
    writeFileSync(join(cwd,"infra/cost.ts"),"export const charge = 10;\nexport interface Receipt { price: number }\n");
    writeFileSync(join(cwd,"infra/other.ts"),"export const charge = 20;\n");
    writeFileSync(join(cwd,"infra/index.ts"),index);
    mkdirSync(join(cwd,"infra/api"));
    mkdirSync(join(cwd,"examples/deep"),{recursive:true});
    writeFileSync(join(cwd,"infra/api/rates.public.ts"),exported.replace("./cost.ts","../cost.ts"));
    writeFileSync(join(cwd,target),originalText);
    for (const sibling of siblings) writeFileSync(join(cwd,sibling.path),sibling.content);
    if (git) {
      if (!git.plain) execFileSync("git", ["init","-q"], {cwd});
      if (git.tracked) execFileSync("git", ["add","-f","infra/index.ts"], {cwd});
      writeFileSync(join(cwd,".gitignore"),git.ignore);
      if (git.nested) writeFileSync(join(cwd,"infra/.gitignore"),git.nested);
    }
    const applied:string[]=[];
    const warnings:string[]=[];
    const seen:string[]=[];
    const admissions:ArchAdmissionEvent[]=[];
    const vfs=buildVfsForSession(cwd,modules,mode==="production" ? undefined : {
      mode:mode==="advisory"?"warn":"enforce",report:event=>admissions.push(event),
      observe:event=>seen.push(readFileSync(join(cwd,target),"utf8")+"|"+event.outcome),
      ...(mode==="advisory"?{onCodeWarning:(message:string)=>warnings.push(message)}:{}),
    });
    if(!vfs) throw new Error("Missing VFS");
    const take=(path:string)=>{
      expect(readFileSync(join(cwd,target),"utf8")).toBe(originalText);
      return bus.consumePendingAutoHeal(path);
    };
    const notify=(plan:VfsAutoHealPlan)=>applied.push(plan.formatted);
    const args=source==="write" ? {path:target,content:proposal} :
      {path:target,oldText:originalText,newText:proposal};
    const decision=bus.beforeToolCall(source,args,{autofix:mode!=="enforce",advisory:mode==="advisory",respect_gitignore:git?.respect});
    if(decision.tag==="Block")throw new Error(decision.reason);
    if(decision.tag==="Warn")warnings.push(decision.reason);
    const result=source==="write"
      ? await createWriteTool(cwd,vfs,take,notify).execute("import",{path:target,content:proposal})
      : await createEditTool(cwd,vfs,take,notify).execute("import",{path:target,oldText:originalText,newText:proposal});
    return {applied,admissions,seen,warnings,feedback:JSON.stringify(result.content),disk:readFileSync(join(cwd,target),"utf8")};
  } finally {bus.dispose();rmSync(cwd,{recursive:true,force:true});}
}

/* REQ-ARCH-P1: Preview against a real edited prefix and never persist a speculative guess. */
it("previews typed, lexical and repeated code without changing ignored or source files",()=>{
  const root=mkdtempSync(join(tmpdir(),"inline-"));
  const bus=new IdeBus(root,new Set(["ts","shell"]));
  try{
    const before="function show(item:{unitPrice:number}){return 0;}\n";
    writeFileSync(join(root,"check.ts"),before);
    writeFileSync(join(root,".gitignore"),"skip.ts\n");
    const cursor=createInlineCompletion(root,p=>bus.getTsEngineForFile(p),p=>readFileSync(p,"utf8"),true);
    const args={path:"check.ts",oldText:"0",newText:"item.unitP"};
    expect(cursor("edit",args,"a")?.insertText).toBe("rice");
    expect(cursor("edit",args,"a")).toBeUndefined();
    expect(cursor("edit",{...args,oldText:"bogus"},"b")).toBeUndefined();
    expect(cursor("write",{path:"skip.ts",content:"item.unitP"},"c")).toBeUndefined();
    expect(cursor("write",{path:"../bad.ts",content:"item.unitP"},"d")).toBeUndefined();
    const prefix="function run(){\n  const price = item.unitPrice;\n  return price;\n}\nfunction run(){";
    expect(cursor("write",{path:"check.ts",content:prefix},"e")?.insertText).toContain("return price;");
    expect(cursor("write",{path:"check.ts",content:"const subtotalCents = 2;\nsubt"},"f")?.insertText).toBe("otalCents");
    writeFileSync(join(root,"totals.ts"),"export const discountedAmount = 10;\n");
    expect(cursor("write",{path:"check.ts",content:"discoun"},"g")?.insertText).toBe("tedAmount");
    const repeated="const one = tool.compute(value);\nconst two = tool.compute(";
    expect(cursor("write",{path:"check.ts",content:repeated},"h")?.insertText).toBe("value);");
    expect(readFileSync(join(root,"check.ts"),"utf8")).toBe(before);
  }finally{bus.dispose();rmSync(root,{recursive:true,force:true});}
},30000);

describe("cursor completion and contracts", () => {
  const run = (input:string, index=exported, path="check.ts", ignore="") =>
    runImport("advisory",index,path,"edit","infra/index.ts",input,{ignore}," ");
  /* REQ-ARCH-P1: Complete a delegated block, then bind a call and a declaration before write. */
  it("fills a return shape and an argument list from matching typed locals", async()=>{
    const input="export function build(price:number, tag:string): {price:number; tag:string} { ___ }\n";
    const result=await run(input);
    expect(result.disk).toContain("return { price, tag };");
    expect(result.applied).toHaveLength(1);
    const call="function cost(price:number, tag:string){return price+tag.length;}\n"+
      "export function total(price:number,tag:string){return cost(___);}\n";
    expect((await run(call)).disk).toBe(call.replace("___","price, tag"));
    const infer="export const settings: ___ = { rate: 3 };\n";
    expect((await run(infer)).disk).toContain("rate: number");
  },30000);

  /* REQ-ARCH-P1: Resolve contracts by calls, including a named import already in scope. */
  it("infers one local interface and extracts an inline contract without duplicate imports", async()=>{
    const entry="export interface Timer { readonly stamp: () => string }\n";
    const input="export function read(timer: ___) { return timer.stamp(); }\n";
    const r=await run(input,entry,"infra/read.ts");
    expect(r.disk).toContain('import type { Timer } from "./index.ts";');
    expect(r.disk).toContain("timer: Timer");
    const inline='import { type Timer } from "./index.ts";\n'+input.replace("___","{readonly stamp: () => string}");
    expect((await run(inline,entry,"infra/read.ts")).disk).toBe(inline.replace("{readonly stamp: () => string}","Timer"));
    const fresh="export function stamp(timer:{ readonly snapshot: () => string }){ return timer.snapshot(); }\n";
    const made=await run(fresh,entry,"infra/read.ts");
    expect(made.disk).toContain("interface StampTimer ");
    expect(made.disk).toContain("timer:StampTimer");
    const bad=entry.replace("() =>","(count: number) =>");
    expect((await run(input,bad,"infra/read.ts")).disk).not.toContain("timer: Timer");
    expect((await run(input,entry,"infra/read.ts","infra/index.ts")).disk).not.toContain("timer: Timer");
  },30000);

  /* REQ-ARCH-P1: Explicit incomplete drafts ask for the remaining decision, ordinary code remains advisory. */
  it("returns ambiguous holes to the agent without writing a placeholder",async()=>{
    const input="export function pick(a:string,b:string):string { return ___; }\n";
    const r=await run(input);
    expect(r.feedback).toContain("___");
    expect(r.feedback).toContain("not saved");
    expect(r.disk).toBe(" ");
    expect(r.applied).toHaveLength(0);
    const ambiguous="export function load(client: ___) { return client.fetch(); }\n";
    const ports="export interface One {fetch():number}\nexport interface Two {fetch():number}\n";
    const maybe=await run(ambiguous,ports,"infra/read.ts");
    expect(maybe.disk).toBe(" ");
    expect(maybe.feedback).toContain("not saved");
    const broken=await run("export function pick(a:string) { const result = ; return ___; }\n");
    expect(broken.disk).toBe(" ");
    expect(broken.feedback).toContain("not saved");
    const valid='export const ___ = 5; export const tag = "___";\n';
    expect((await run(valid)).disk).toBe(valid);
  },30000);

  /* REQ-ARCH-P1: Complete dependent omissions in one transaction only with autofix enabled. */
  it("uses the materialized contract and the local declaration before filling the result",async()=>{
    const entry="export interface Reader { fetch(key:string):number }\n";
    const input="export function read(client: ___, key:string):{amount:number} { const amount = client.fetch(___); return ___; }\n";
    const result=await run(input,entry,"infra/read.ts");
    expect(result.disk).toContain("client: Reader");
    expect(result.disk).toContain("client.fetch(key)");
    expect(result.disk).toContain("return { amount };");
    expect(result.applied).toHaveLength(1);
    const plain="export function read(client:{fetch(key:string):number}, key:string){return client.fetch(key);}\n";
    const c=await runImport("enforce",entry,"infra/read.ts","edit","infra/index.ts",plain,undefined," ");
    expect(c.disk).toBe(plain);
  },30000);

  /* REQ-ARCH-P1: Bind unique sibling contracts using local tools without evaluating source. */
  it("uses Python protocols and Go interfaces from the actual package",async()=>{
    for(const [path,sibling,definition,input,expected] of [
      ["infra/use.py","infra/contracts.py","from typing import Protocol\nclass Reader(Protocol):\n    def fetch(self, key: str) -> str: ...\n",
       "def read(store=None):\n    return store.fetch('key') if store else ''\n","store: Reader | None"],
      ["infra/use.go","infra/contracts.go","package infra\n\ntype Reader interface { Fetch() string }\n",
       "package infra\n\nfunc Read(store interface{ Fetch() string }) string { return store.Fetch() }\n","store Reader"],
    ] as const){
      const check=(ignore:string)=>runImport("advisory",exported,path,"edit","infra/index.ts",input,
        {ignore}," ",{path:sibling,content:definition});
      const r=await check("");
      expect(r.disk).toContain(expected);
      expect(r.applied).toHaveLength(1);
      expect((await check(sibling)).disk).toBe(input);
    }
  },30000);
});

/* REQ-ARCH-P1: Do not add a runtime import for a module with top-level side effects. */
it("leaves ambiguous and executable protocol modules out of Python completion",async()=>{
  const input="def read(store=None):\n    return store.fetch('key') if store else ''\n";
  const definition="from typing import Protocol\nclass Reader(Protocol):\n    def fetch(self, key: str) -> str: ...\n";
  for(const extra of ["open('side_effect','w')\n",definition.replace("Reader","Another")]){
    const r=await runImport("advisory",exported,"infra/use.py","edit","infra/index.ts",input,undefined," ",
      {path:"infra/contracts.py",content:definition+extra});
    expect(r.disk).toBe(input);
  }
},30000);

describe("advisory buffer imports", () => {
  const prior = "from ledger import Total, calculate\n\ndef run(n):\n    return calculate(n)\n";
  const updated = prior.replace("Total, calculate", "stamp");
  const go = 'package api\n\nimport (\n\t"time"\n)\n\nfunc run(t time.Time) bool { return t.IsZero() }\n';
  const proposal = go.replace("t.IsZero()", 'strings.HasSuffix(t.String(), "Z")');

  /* REQ-ARCH-P1: Restore only the global still called after a Python import was replaced. */
  it("recovers a dropped Python binding in the buffer and leaves local bindings alone", async () => {
    const run = (input: string, ignore = "") =>
      runImport("advisory", exported, "app.py", "edit", "infra/index.ts", input, {ignore}, prior);
    const result = await run(updated);
    expect(result.disk).toBe(updated.replace("import stamp", "import stamp, calculate"));
    expect(result.applied).toHaveLength(1);
    expect(result.feedback).toContain("calculate");
    for (const input of [updated.replace("run(n)", "run(n, calculate)"),
      updated.replace("ledger", "other"), updated.replace("calculate(n)", '"calculate(n)"'),
      updated.replace("stamp", "stamp as calculate"), result.disk]) {
      expect((await run(input)).disk).toBe(input);
    }
    const ambiguous = "from tax import calculate\n" + prior;
    const duplicate = await runImport("advisory",exported,"app.py","edit","infra/index.ts",updated,undefined,ambiguous);
    expect(duplicate.disk).toBe(updated);
    expect((await run(updated, "*.py")).applied).toHaveLength(0);
    expect((await runImport("enforce", exported, "app.py", "edit", "infra/index.ts", updated, undefined, prior)).disk).toBe(updated);
  }, 30000);

  /* REQ-ARCH-P1: Complete new Go selectors from installed standard library declarations. */
  it("imports Go packages once without changing calls, aliases or shadowed names", async () => {
    const run = (input: string, ignore = "") =>
      runImport("advisory", exported, "app.go", "write", "infra/index.ts", input, {ignore}, go);
    const result = await run(proposal);
    expect(result.disk).toBe(proposal.replace("import (\n", 'import (\n\t"strings"\n'));
    expect(result.applied).toHaveLength(1);
    expect(result.feedback).toContain("strings");
    const two = proposal.replace("t.String()", "fmt.Sprint(t)");
    expect((await run(two)).disk).toBe(two.replace("import (\n", 'import (\n\t"fmt"\n\t"strings"\n'));
    for (const input of [result.disk, proposal.replace("HasSuffix", "Missing"),
      proposal.replace('"time"', '"time"\n\ts "strings"'), proposal.replace("return", "strings := t; return"),
      go + "// strings.HasSuffix(a,b)\n", go + 'var _ = `strings.HasSuffix(a,b)`\n']) {
      expect((await run(input)).disk).toBe(input);
    }
    const fakeGroup = proposal.replace("import (","/*\nimport (").replace(")\n\nfunc",")\n*/\n\nfunc");
    expect((await run(fakeGroup)).disk).toBe(fakeGroup);
    expect((await run(proposal, "*.go")).applied).toHaveLength(0);
  }, 30000);

  /* REQ-ARCH-P1: Reuse an existing runtime import from a multi-source public entrypoint. */
  it("extends a loaded TS entrypoint without adding another dependency", async () => {
    const index = exported + 'export { charge as other } from "./other.ts";\n';
    const input = 'import { other } from "./infra/index.ts";\nexport const total = charge;\nexport { other };\n';
    const result = await runImport("advisory", index, "check.ts", "edit", "infra/index.ts", input);
    expect(result.disk).toBe(input.replace("{ other }", "{ other, charge }"));
    expect(result.applied).toHaveLength(1);
    const erased = input.replace("export { other };", "export type Cost = typeof other;");
    expect((await runImport("advisory", index, "check.ts", "write", "infra/index.ts", erased)).disk).toBe(erased);
    const cold = "export const total = charge;\n";
    expect((await runImport("advisory", index, "check.ts", "write", "infra/index.ts", cold)).disk).toBe(cold);
  }, 30000);
});

/* REQ-ARCH-P1: A passing full suite can still miss a new public function. */
it("distinguishes an untested Go entrypoint from a referenced one after go test ./...", () => {
  for (const covered of [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), "suite-"));
    const bus = new IdeBus(cwd, new Set(["shell", "inspect"]));
    try {
      const file = "rates.go";
      const before = "package rates\n\nfunc Base() int { return 1 }\n";
      const after = before + "func Quote() int { return Base() }\n";
      writeFileSync(join(cwd,file),after);
      bus.afterEdit(file,{beforeContent:before});
      const test = "package rates\nimport \"testing\"\nfunc TestBase(t *testing.T) { if " +
        (covered ? "Quote" : "Base") + "() != 1 { t.Fail() } }\n";
      writeFileSync(join(cwd,"rates_test.go"),test);
      bus.afterEdit("rates_test.go",{isNewFile:true});
      bus.afterShell("go test ./...",0,"ok\texample/rates\t0.011s\n","");
      const panel = bus.evaluatePreStopProblems()?.panel ?? "";
      if (covered) expect(panel).not.toContain("Quote");
      else {
        expect(panel).toContain("Quote");
        expect(panel).toContain("COV001");
        expect(bus.evaluatePreStopProblems()?.panel ?? "").not.toContain("Quote");
      }
    } finally { bus.dispose(); rmSync(cwd,{recursive:true,force:true}); }
  }
}, 30000);

/* REQ-ARCH-P1: A direct test with injection leaves a raising default branch unchecked. */
it("warns once if injected calls miss a Python default that raises", () => {
  for (const omitted of [false,true]) {
    const cwd=mkdtempSync(join(tmpdir(),"default-"));
    const bus=new IdeBus(cwd,new Set(["shell","inspect"]));
    try {
      writeFileSync(join(cwd,"rates.py"), [
        "def quote(amount, rate=None, fallback=None):",
        "    if rate is not None:",
        "        return amount * rate",
        "    elif fallback is not None:",
        "        return fallback()",
        "    else:",
        "        raise ValueError('rate required')",
      ].join("\n"));
      bus.afterEdit("rates.py",{isNewFile:true});
      const test="from rates import quote\ndef test_quote():\n    assert quote(2, rate=1) == 2\n" +
        (omitted ? "    with pytest.raises(ValueError):\n        quote(2)\n" : "");
      writeFileSync(join(cwd,"test_rates.py"),"import pytest\n"+test);
      bus.afterEdit("test_rates.py",{isNewFile:true});
      bus.afterShell("pytest",0,"1 passed in 0.1s\n","");
      const panel=bus.evaluatePreStopProblems()?.panel ?? "";
      if (omitted) expect(panel).not.toContain("PY_DEFAULT");
      else {
        expect(panel).toContain("PY_DEFAULT");
        expect(panel).toContain("quote");
        expect(bus.evaluatePreStopProblems()?.panel ?? "").not.toContain("PY_DEFAULT");
      }
    } finally {bus.dispose();rmSync(cwd,{recursive:true,force:true});}
  }
},30000);

describe("Mode E public imports",()=>{
  /* REQ-ARCH-P1: Explain a missing export without inventing a public API. */
  it("points to a missing public export instead of suggesting a broken path substitution",async()=>{
    const r=await runImport("advisory","export const fee = 12;\n");
    expect(r.disk).toBe(rawImport);
    expect(r.applied).toHaveLength(0);
    expect(r.warnings.join(" ")).toContain("infra/index.ts does not export charge");
    expect(r.admissions[0]?.mode).toBe("warn");
  });
  /* REQ-ARCH-P1: Replay the constructor grammar error and a legitimate construct signature. */
  it("repairs only a compiler-proven constructor arrow",async()=>{
    const input="export type Factory = { Date: new (): { toISOString(): string } };\n";
    const r=await runImport("advisory",exported,"check.ts","write","infra/index.ts",input);
    expect(r.disk).toBe(input.replace("new ():","new () =>"));
    expect(r.feedback).toContain("TS1005");
    const valid="export type Factory = { new (): { toISOString(): string } };\n";
    expect((await runImport("advisory",exported,"check.ts","write","infra/index.ts",valid)).disk).toBe(valid);
  });
  /* REQ-ARCH-P1: Follow an explicit re-export through a local named import. */
  it("resolves an explicitly requested re-export to its original declaration",async()=>{
    const index='import { charge } from "./cost.ts";\nexport const tax = charge;\n';
    const input='export { tax, charge } from "./index.ts";\n';
    const run=(ignore:string)=>runImport("advisory",index,"infra/sales.ts","edit","infra/index.ts",input,{ignore});
    const result=await run("");
    expect(result.disk).toContain('export { tax } from "./index.ts";');
    expect(result.disk).toContain('export { charge } from "./cost.ts";');
    expect(result.applied).toHaveLength(1);
    expect((await run("infra/cost.ts")).disk).toBe(input);
  });
  /* REQ-ARCH-P1: Recompute types after every completion, with no five-fix cutoff. */
  it("completes a chain beyond five edits before one transaction",async()=>{
    const fields=Array.from({length:8},(_,i)=>"price"+i);
    const input="export function calc(item:{unitPrice:number}) {\n"+
      fields.map(name=>"  const "+name+" = item.unitP;").join("\n")+
      "\n  subtotal = "+fields.join(" + ")+";\n  return subtotal;\n}\n";
    const r=await runImport("advisory",exported,"check.ts","edit","infra/index.ts",input);
    expect(r.disk).toBe(input.replaceAll("item.unitP;","item.unitPrice;").replace("subtotal =", "const subtotal ="));
    expect(r.applied).toHaveLength(1);
    expect(r.seen).toEqual([original+"|pass"]);
  },30000);
  /* REQ-ARCH-P1: Preserve verified progress even if one hole cannot be resolved. */
  it("keeps a safe prefix of fixes and reports the remaining uncertainty",async()=>{
    const input="export function calc(item:{unitPrice:number;taxRate:number;taxRule:string}) { return [item.unitP,item.taxR]; }\n";
    const r=await runImport("advisory",exported,"check.ts","edit","infra/index.ts",input);
    expect(r.disk).toBe(input.replace("item.unitP,", "item.unitPrice,"));
    expect(r.applied).toHaveLength(1);
    expect(r.warnings.join(" ")).toContain("taxR");
    expect(r.warnings.join(" ")).not.toContain("'unitP'");
  },30000);
  /* REQ-ARCH-P1: Do not lose one repair when the next stage sees a new type. */
  it("chains architecture repair, declaration and member completion before flush",async()=>{
    const input=rawImport+"export function calc(item:{unitPrice:number}) { subtotal = item.unitP * price; return subtotal; }\n";
    const r=await runImport("advisory",exported,"check.ts","write","infra/index.ts",input);
    expect(r.disk).toBe(input.replace("cost.ts","index.ts").replace("item.unitP ","item.unitPrice ").replace("subtotal =", "const subtotal ="));
    expect(r.seen).toEqual([original+"|pass"]);
    expect(r.applied).toHaveLength(1);
  },30000);
  /* REQ-ARCH-P1: Complete a typed expression before the write reaches disk. */
  it("uses the receiver and inferred result type to complete code during edit and write",async()=>{
    for(const method of ["edit","write"] as const) {
      const input="export function price(item: { unitPrice: number }) { subtotal = item.unitP * 2; return subtotal; }\n";
      const r=await runImport("advisory",exported,"check.ts",method,"infra/index.ts",input);
      expect(r.disk).toBe(input.replace("subtotal =", "const subtotal =").replace("item.unitP ", "item.unitPrice "));
      expect(r.applied).toHaveLength(1);
      expect(r.feedback).toContain("number");
      expect(r.feedback).toContain("unitPrice");
      const unchanged=await runImport("advisory",exported,"check.ts",method,"infra/index.ts",r.disk);
      expect(unchanged.applied).toHaveLength(0);
    }
  },30000);
  /* REQ-ARCH-P1: Fill explicit type holes and required bindings, preserving optional fields. */
  it("infers types from initializers and completes a typed return from local parameters",async()=>{
    const input="export function bill(price: number, tag: string): { total: number; tag: string; note?: string } { const total: ___ = price * 2; return { tag }; }\n";
    const r=await runImport("advisory",exported,"check.ts","write","infra/index.ts",input);
    expect(r.disk).toBe(input.replace("___","number").replace("{ tag }","{ tag, total }"));
    expect(r.feedback).toContain("number");
    expect(r.feedback).toContain("total");
  },30000);
  /* REQ-ARCH-P1: No guess when more than one field fits or an assignment is repeated. */
  it("declines ambiguous members, unsafe declarations and missing values",async()=>{
    for(const proposal of [
      "export function get(item:{unitPrice:number;unitPercent:number}){return item.unitP;}\n",
      "export function get(x:number){ subtotal=x; subtotal=x+1; return subtotal; }\n",
    ]) {
      const result=await runImport("advisory",exported,"check.ts","edit","infra/index.ts",proposal);
      expect(result.applied).toHaveLength(0);
      expect(result.disk).toBe(proposal);
      expect(result.warnings.join(" ")).toContain("TS");
      expect(result.warnings.join(" ")).not.toContain("BLOCKED");
    }
    for(const proposal of [
      "export function get():{tag:string}{ return {}; }\n",
      "export function get(total:string):{total:number}{ return {}; }\n",
    ]) {
      const result=await runImport("advisory",exported,"check.ts","edit","infra/index.ts",proposal);
      expect(result.applied).toHaveLength(0);
      expect(result.disk).toBe(proposal);
    }
  },30000);
  /* REQ-ARCH-P1: Use the public export, including type-only bindings, and respect ignore rules. */
  it("imports a unique public type and value without picking an internal path",async()=>{
    const entry='export { charge, type Receipt } from "./cost.ts";\n';
    const input="export const order: Receipt = { price: charge };\n";
    const run=(ignore:string)=>runImport("advisory",entry,"check.ts","write","infra/index.ts",input,{ignore});
    const result=await run("");
    expect(result.disk).toContain('import type { Receipt } from "./infra/index.ts";');
    expect(result.disk).toContain('import { charge } from "./infra/index.ts";');
    expect(result.disk.endsWith(input)).toBe(true);
    for(const ignore of ["infra/index.ts","infra/cost.ts","check.ts"]) {
      const skipped=await run(ignore);
      expect(skipped.disk).toBe(input);
      expect(skipped.warnings.length).toBeGreaterThan(0);
    }
  },30000);
  /* REQ-ARCH-P1: Preserve a type-only export when adding another name in the same list. */
  it("restores a dropped type marker only for a proven type binding", async()=>{
    const before='export { type Receipt } from "./cost.ts";\n';
    const proposal='export { Receipt, charge } from "./cost.ts";\n';
    const result=await runImport("repair",exported,"infra/index.ts","edit","infra/index.ts",proposal,undefined,before);
    expect(result.disk).toBe(proposal.replace("Receipt","type Receipt"));
    expect(result.applied.join(" ")).toContain("Receipt");
    const noFix=await runImport("enforce",exported,"infra/index.ts","edit","infra/index.ts",proposal,undefined,before);
    expect(noFix.disk).toBe(proposal);
    const value=await runImport("repair",exported,"infra/index.ts","edit","infra/index.ts",exported,undefined,
      'export { type charge } from "./cost.ts";\n');
    expect(value.disk).toBe(exported);
  },30000);

  /* REQ-ARCH-P1: Determine relative depth from one declared public entrypoint. */
  it("repairs an unresolved relative import only when the policy and compiler agree", async()=>{
    const text=rawImport.replace("./infra/cost.ts","../infra/index.ts");
    const result=await runImport("repair",exported,"examples/deep/page.ts","write","infra/index.ts",text);
    expect(result.disk).toBe(text.replace("../infra","../../infra"));
    expect(result.applied.join(" ")).toContain("TS2307");
    for (const [index,entries,ignore] of [
      [exported,"infra/index.ts","infra/index.ts\n"],
      ["export {};\n","infra/index.ts",""],
      [exported,"infra/index.ts, infra/second.ts",""],
    ] as const) {
      await expect(runImport("repair",index,"examples/deep/page.ts","write",entries,text,{ignore})).rejects.toThrow("2307");
    }
  },30000);
  /* REQ-ARCH-P1: Opt in without weakening the matched admission controls. */
  it("requires the TS engine and guarded shell for repair",()=>{
    for(const modules of ["ts","shell","shell,ts,arch","shell,ts,refactor"])
      expect(parseCliArgs(["--modules",modules,"--arch-admission","enforce","--autofix","true"]).tag).toBe("Err");
    expect(parseCliArgs(["--modules","ts,shell","--arch-admission","enforce","--autofix","true"]).tag).toBe("Ok");
  });
  /* REQ-ARCH-P1: E repairs verified imports and warns on unresolved proposals like C. */
  it("supports warning plus autofix and keeps ambiguous writes on disk",async()=>{
    const args=["--arch-admission","warn","--modules","ts,shell","--autofix","true"];
    const parsed=parseCliArgs(args);
    expect(parsed.tag==="Ok" && parsed.value.archAdmission).toBe("warn");
    expect(parsed.tag==="Ok" && parsed.value.autofix).toBe(true);
    expect(parseCliArgs(["--modules","ts,shell","--autofix","true"]).tag).toBe("Err");
    for(const method of ["edit","write"] as const) {
      const fixed=await runImport("advisory",exported,"check.ts",method);
      expect(fixed.disk).toBe(rawImport.replace("cost.ts","index.ts"));
      expect(fixed.applied).toHaveLength(1);
      expect(fixed.seen).toEqual([original+"|pass"]);
      expect(fixed.feedback).toContain("ARCH004");
      expect(fixed.admissions).toHaveLength(0);
      const ambiguous=await runImport("advisory",exported,"check.ts",method,"infra/index.ts, infra/second.ts");
      expect(ambiguous.disk).toBe(rawImport);
      expect(ambiguous.seen).toEqual([original+"|violation"]);
      expect(ambiguous.applied).toHaveLength(0);
      expect(ambiguous.admissions.map(e=>e.mode)).toEqual(["warn"]);
      expect(ambiguous.admissions[0]?.diagnostic).toContain("ARCH004");
    }
  },30000);
  /* REQ-ARCH-P1: E warns before committing even when syntax has no conclusive fix. */
  it("reports invalid syntax from the transaction without discarding the edit",async()=>{
    const input="export const total = ;\n";
    const r=await runImport("advisory",exported,"check.ts","edit","infra/index.ts",input);
    expect(r.disk).toBe(input);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("TS");
    expect(r.seen).toEqual([original+"|pass"]);
    await expect(runImport("enforce",exported,"check.ts","edit","infra/index.ts",input)).rejects.toThrow();
  });
  /* REQ-ARCH-P1: Enable the same repair in the guarded IDE without changing enforcement. */
  it("supports autofix in the regular architecture gate and leaves D unchanged",async()=>{
    for (const args of [[],["--autofix","false"],["--autofix","true"]]) {
      const result=parseCliArgs(args);
      expect(result.tag==="Ok" && result.value.autofix).toBe(args[1]==="true");
    }
    expect(parseCliArgs(["--autofix","maybe"]).tag).toBe("Err");
    expect(parseCliArgs(["--arch-admission","warn","--modules","shell","--autofix","true"]).tag).toBe("Err");
    expect((await runImport("production")).disk).toBe(rawImport.replace("cost.ts","index.ts"));
    await expect(runImport("production",exported.replace("cost","other"))).rejects.toThrow("ARCH004");
  },30000);
  for (const source of ["edit","write"] as const) {
    /* REQ-ARCH-P1: A single committed rewrite gives the agent the reason and actual path. */
    it("repairs a named "+source+" and reports after commit",async()=>{
      const result=await runImport("repair",exported,"check.ts",source);
      expect(result.disk).toBe(rawImport.replace("cost.ts","index.ts"));
      expect(result.applied).toHaveLength(1);
      expect(result.feedback).toContain("ARCH004");
      expect(result.feedback).toContain("infra/index.ts");
      expect(result.feedback).toContain("infra/cost.ts");
    });
  }
  /* REQ-ARCH-P1: Policy alone selects the entry even with a competing index.ts. */
  it("derives a nested non-index entry from policy and the importing file",async()=>{
    const source=rawImport.replace("./infra/","../../infra/");
    const result=await runImport("repair",exported,"examples/deep/page.ts","edit","infra/api/rates.public.ts",source);
    expect(result.disk).toBe(source.replace("cost.ts","api/rates.public.ts"));
    expect(result.feedback).toContain("../../infra/api/rates.public.ts");
  });
  /* REQ-ARCH-P1: Use Git's exclusion rules and keep enforcement independent of them. */
  it("defaults respect_gitignore to true with an explicit false override",async()=>{
    for(const args of [[],["--respect_gitignore","true"],["--respect_gitignore","false"]]){
      const parsed=parseCliArgs(["--modules","ts,shell","--arch-admission","enforce","--autofix","true",...args]);
      expect(parsed.tag==="Ok" && parsed.value.respect_gitignore).toBe(args[1]!=="false");
    }
    expect(parseCliArgs(["--respect_gitignore","no"]).tag).toBe("Err");
    const trial=(ignore:string,options:{respect?:boolean;nested?:string;tracked?:boolean;plain?:boolean}={})=>
      runImport("repair",exported,"check.ts","write","infra/index.ts",rawImport,{ignore,...options});
    for(const file of ["infra/index.ts","infra/cost.ts","check.ts"]){
      await expect(trial(file)).rejects.toThrow("ARCH004");
    }
    await expect(trial("",{nested:"index.ts"})).rejects.toThrow("ARCH004");
    await expect(trial("infra/index.ts",{plain:true})).rejects.toThrow("ARCH004");
    expect((await trial("infra/index.ts",{respect:false})).applied).toHaveLength(1);
    expect((await trial("infra/index.ts",{tracked:true})).applied).toHaveLength(1);
    expect((await trial("infra/*.ts",{nested:"!index.ts\n!cost.ts\n"})).applied).toHaveLength(1);
    await expect(runImport("repair",exported,"core/use.ts","write","infra/index.ts",
      rawImport.replace("./infra","../infra"),{ignore:"infra/",respect:false})).rejects.toThrow("core-no-infra");
  },60000);
  /* REQ-ARCH-P1: A forbidden dependency or an unsafe barrel is still rejected. */
  it("preserves enforcement and rejects ambiguity and side effects",async()=>{
    await expect(runImport("enforce")).rejects.toThrow("ARCH004");
    await expect(runImport("repair",exported,"core/use.ts","write","infra/index.ts",
      rawImport.replace("./infra","../infra"))).rejects.toThrow("core-no-infra");
    await expect(runImport("repair",exported,"check.ts","write","infra/index.ts, infra/second.ts")).rejects.toThrow("ARCH004");
    for(const index of [exported.replace("cost","other"),"export {};\n",
      exported+"console.log(1);\n",exported+"import './other.ts';\n",exported.replace("export {","export type {")])
      await expect(runImport("repair",index)).rejects.toThrow("ARCH004");
  }, 60000);
});

const policy = `version: 2
arch:
  default_policy: closed
  modules:
    - id: core
      root: core
      globs: ["core/**"]
    - id: infra
      root: infra
      globs: ["infra/**"]
  forbid:
    - id: core-no-infra
      from: [core]
      to: [infra]
`;
const original = "export const total = 0;\n";
const violation = 'import { charge } from "../infra/index.ts";\nexport const total = charge;\n';

function exercise(mode: "warn" | "enforce", source: "write" | "bash", content: string, checks: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "admission-"));
  try {
    for (const name of [".wingbox", "infra", "core"]) mkdirSync(join(dir, name));
    writeFileSync(join(dir, ".wingbox/config.yaml"), policy);
    writeFileSync(join(dir, "infra/index.ts"), "export const charge = 10;\n");
    const path = "core/index.ts";
    writeFileSync(join(dir, path), original);
    const events: ArchAdmissionEvent[] = [];
    const vfs = buildVfsForSession(dir, new Set(["ts", "shell"]), {
      mode,
      report: (event) => events.push(event),
      observe: (event) => checks.push([event.source, event.path, event.outcome].join("/")),
    });
    if (!vfs) throw new Error("Missing VFS");
    const apply = () => {
      if (source === "write") {
        return vfs.stageAndCommit([{ kind: "write", path, content }], undefined, { source });
      }
      const tx = vfs.beginBashTransaction();
      writeFileSync(join(dir, path), content);
      return vfs.commitOrRollbackDiskChanges(undefined, { preBashHead: tx.preBashHead });
    };
    const result = apply();
    return { tag: result.tag, events, disk: readFileSync(join(dir, path), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ArchBench transaction admission", () => {
  /* REQ-ARCH-P1: Existing production gates cannot be downgraded by the comparison. */
  it("accepts only explicit matched modes with the protected shell", () => {
    for (const mode of ["warn", "enforce"] as const) {
      const parsed = parseCliArgs(["--modules", "shell,ts", "--arch-admission", mode]);
      expect(parsed.tag === "Ok" && parsed.value.archAdmission).toBe(mode);
    }
    for (const modules of ["all", "none", "shell,arch", "shell,refactor", "ts"]) {
      expect(parseCliArgs(["--modules", modules, "--arch-admission", "warn"]).tag).toBe("Err");
    }
    expect(parseCliArgs(["--modules", "shell", "--arch-admission", "other"]).tag).toBe("Err");
  });
  for (const source of ["write", "bash"] as const) {
    /* REQ-ARCH-R1: Distinguish an accepted transaction from one never evaluated. */
    it(`records pass and violation outcomes for ${source}`, () => {
      const observed: string[] = [];
      exercise("warn", source, violation, observed);
      exercise("enforce", source, "export const total = 3;\n", observed);
      expect(observed).toEqual([`${source}/core/index.ts/violation`, `${source}/core/index.ts/pass`]);
    });
    /* REQ-ARCH-P1: Compare the same decision on the same mutation, including shell rollback. */
    it(`reports the same evidence for ${source} while only enforce rejects`, () => {
      const c = exercise("warn", source, violation);
      const d = exercise("enforce", source, violation);
      expect(c.tag).toBe("Ok");
      expect(c.disk).toBe(violation);
      expect(d.tag).toBe("Err");
      expect(d.disk).toBe(original);
      expect(c.events).toHaveLength(1);
      expect(d.events).toHaveLength(1);
      expect(c.events[0]?.diagnostic).toContain("core-no-infra");
      expect(c.events[0]?.diagnostic).toContain("default and injected");
      expect(c.events[0]?.diagnostic).not.toContain("BLOCKED");
      expect(c.events[0]?.diagnostic).toEqual(d.events[0]?.diagnostic);
      expect(c.events[0]?.source).toBe(source);
      expect(d.events[0]?.mode).toBe("enforce");
    });
    /* REQ-ARCH-P1: Both modes retain the ordinary syntax validator and admit valid changes. */
    it(`preserves non-architecture checks for ${source}`, () => {
      for (const mode of ["warn", "enforce"] as const) {
        const good = "export const total = 42;\n";
        expect(exercise(mode, source, good)).toEqual({ tag: "Ok", events: [], disk: good });
        expect(exercise(mode, source, "export const x = ;")).toEqual({
          tag: "Err", events: [], disk: original,
        });
      }
    });
  }
});

describe("advisory inference", () => {
  /* REQ-ARCH-P1: Infer a local returned as a shorthand or explicit property, including after a spread. */
  it("declares the local in a returned invoice without shadowing existing names", async () => {
    const input = "interface ClockPort {nowIso():string}\nexport function invoice(clock?: ClockPort) {\n" +
      "  issuedAtIso = clock ? clock.nowIso() : new Date().toISOString();\n" +
      "  return { ...{total: 1}, issuedAtIso };\n}\n";
    for (const [source, body] of [["edit", input], ["write", input.replace(", issuedAtIso", ", stamp: issuedAtIso")]] as const) {
      const result = await runImport("advisory", exported, "check.ts", source, "infra/index.ts", body);
      expect(result.disk).toBe(body.replace("issuedAtIso =", "const issuedAtIso ="));
      expect(result.applied).toHaveLength(1);
      expect(result.feedback).toContain("string");
    }
    for (const text of [
      "let issuedAtIso = '';\n" + input,
      input.replace("return", "issuedAtIso = 'again'; return"),
      input.replace(", issuedAtIso", ", issuedAtIso: 'fixed'"),
    ]) {
      expect((await runImport("advisory", exported, "check.ts", "edit", "infra/index.ts", text)).disk).toBe(text);
    }
  }, 30000);

  /* REQ-ARCH-P1: Match a call argument against the parameter and public module before committing. */
  it("imports a compatible clock from the public entry even with another re-export", async () => {
    const input = "declare function issue(n:number, clock?: { nowIso(): string }): string;\n" +
      "export function handle(){ return issue(1, systemClock); }\n";
    const clock = {path:"infra/clock.ts", content:"export const systemClock = {nowIso: () => 'now'};\n"};
    const barrel = 'export { systemClock } from "./clock.ts";\n';
    const index = barrel + 'export { charge } from "./other.ts";\n';
    const run = (text:string, entry:string, ignore="", target="check.ts") =>
      runImport("advisory",entry,target,"write","infra/index.ts",text,{ignore},original,clock);
    for(const entry of [barrel,index]) {
      const result=await run(input,entry);
      expect(result.disk).toBe('import { systemClock } from "./infra/index.ts";\n'+input);
      expect(result.applied).toHaveLength(1);
    }
    for(const text of [input.replace("nowIso(): string", "nowIso(): number"),
      input.replace("{ nowIso(): string }","any"),input.replace("issue(1,","unknownFn(1,")]){
      expect((await run(text,barrel)).disk).toBe(text);
    }
    expect((await run(input,index,"infra/clock.ts")).disk).toBe(input);
    expect((await run(input,index,"infra/other.ts")).disk).toBe(input);
    expect((await run(input,index,"","core/check.ts")).disk).toBe(input);
    expect((await run(input,index+"console.log(1);\n")).disk).toBe(input);
    const withCache = (content:string) => runImport("advisory",
      barrel + 'export { Cache } from "./cache.ts";\n',"check.ts","edit","infra/index.ts",
      input,undefined,original,clock,{path:"infra/cache.ts",content});
    expect((await withCache("export class Cache { entries = new Map(); }")).disk)
      .toBe('import { systemClock } from "./infra/index.ts";\n'+input);
    expect((await withCache("export class Cache { static { console.log(1); } }")).disk).toBe(input);
  }, 60000);

  /* REQ-ARCH-P1: A literal Python package export names the requested API, including existing exports. */
  it("restores explicit Python re-exports from a unique sibling without importing the project", async () => {
    const sibling={path:"infra/sales.py",content:"def checkout(): return 1\ndef preview(): return 2\n"};
    const before="from .sales import checkout\n\n__all__ = ['checkout']\n";
    const body="__all__ = ['checkout', 'preview']\n";
    const run=(source:string,ignore="",content=sibling.content)=>
      runImport("advisory",exported,"infra/__init__.py","edit","infra/index.ts",source,{ignore},before,{...sibling,content});
    const result=await run(body);
    expect(result.disk).toContain("from .sales import checkout, preview");
    expect(result.applied).toHaveLength(1);
    expect(result.feedback).toContain("preview");
    const extended=await run("from .sales import checkout\n"+body);
    expect(extended.disk).toBe("from .sales import checkout, preview\n"+body);
    expect((await run(extended.disk)).applied).toHaveLength(0);
    for(const code of ["__all__ = names\n",body+"__all__.append('extra')\n","from .x import *\n"+body,
      "from .x import checkout, preview\n"+body]) expect((await run(code)).disk).toBe(code);
    expect((await run(body,"infra/sales.py")).disk).toBe(body);
    expect((await run(body,"",sibling.content+"def preview(): return 3\n")).disk).not.toContain("import checkout, preview");
  },30000);

  /* REQ-ARCH-P1: Absent, duplicate and dynamic Python exports must not guess a module. */
  it("skips duplicate providers and leaves undeclared Python exports alone", async () => {
    const body = "__all__ = ['preview']\n";
    const run = (text:string, code:string) => runImport("advisory",exported,"infra/__init__.py",
      "write","infra/index.ts",text,undefined," ",{path:"infra/pricing.py",content:code});
    const impl = "def preview(): return 42\n";
    expect((await run(body,impl)).disk).toBe("from .pricing import preview\n"+body);
    expect((await run(body,impl+impl)).disk).toBe(body);
    expect((await run(body,"if True:\n    "+impl)).disk).toBe(body);
    expect((await run("__all__ = []\n",impl)).disk).toBe("__all__ = []\n");
    expect((await run(body,"print('side effect')\n"+impl)).disk).toBe(body);
    const ambiguous = await runImport("advisory",exported,"infra/__init__.py",
      "write","infra/index.ts",body,undefined," ",
      {path:"infra/pricing.py",content:impl},{path:"infra/other.py",content:impl});
    expect(ambiguous.disk).toBe(body);
    expect((await run(body,"def preview(x: load()): return x\n")).disk).toBe(body);
  },30000);

  /* REQ-ARCH-P1: A new function must not displace a type on the same removed import line. */
  it("restores a previously exported class alongside a new function", async () => {
    const before = "from .types import Currency\nfrom .pricing import Quote\n\n__all__ = ['Quote']\n";
    const body = "from .types import Currency\n\n__all__ = ['Quote', 'preview']\n";
    const result = await runImport("advisory",exported,"infra/__init__.py","edit","infra/index.ts",
      body,undefined,before,{path:"infra/pricing.py",content:"class Quote: pass\ndef preview(): return Quote()\n"});
    expect(result.disk).toBe(body.replace("\n\n","\nfrom .pricing import Quote, preview\n\n"));
  },30000);

  /* REQ-ARCH-P1: Trace a nested function through an already imported sibling without loading modules. */
  it("finds the defining module in a child package and skips unsafe initializers and ambiguity", async () => {
    const body="from .sales import quote\n\n__all__ = ['quote','preview']\n";
    const run=(init:string, child:string, sibling:string, ignore="")=>
      runImport("advisory",exported,"infra/__init__.py","edit","infra/index.ts",body,{ignore}," ",
        {path:"infra/sales.py",content:sibling},{path:"infra/api/__init__.py",content:init},
        {path:"infra/api/pricing.py",content:child});
    const child="from core import Region\ndef preview(region: Region): return 1\n";
    const loads="from .api.pricing import preview\ndef quote(): return preview('FR')\n";
    const plain="def preview(): return 42\n";
    const expected=body.replace("\n\n","\nfrom .api.pricing import preview\n\n");
    expect((await run("",child,loads)).disk).toBe(expected);
    expect((await run("",plain,"def quote(): return 1\n")).disk).toBe(expected);
    expect((await run("",plain,plain)).disk).toBe(body);
    expect((await run("start()\n",plain,"")).disk).toBe(body);
    expect((await run("",plain,"","infra/api/pricing.py")).disk).toBe(body);
    expect((await run("",child,"")).disk).toBe(body);
  },30000);
});

/* REQ-ARCH-P1: Normalize model Markdown before committing the advisory buffer. */
it("formats one wrapped code block for write and edit before touching disk",async()=>{
  for(const source of ["edit","write"] as const){
    const proposal="Here is the change:\n```ts\nexport const total=1+2;\n```\nDone.";
    const r=await runImport("advisory",exported,"check.ts",source,"infra/index.ts",proposal);
    expect(r.disk.trim()).toBe("export const total = 1 + 2;");
    expect(r.applied.join(" ")).toContain("Markdown");
    expect(r.disk).not.toContain("Done.");
  }
});

/* REQ-ARCH-P1: Avoid persisting Markdown ambiguity or rewriting comment examples. */
it("keeps conflicting blocks in the draft and preserves source comments",async()=>{
  const first="```ts\nexport const total=1;\n```";
  const conflict=await runImport("advisory",exported,"check.ts","write","infra/index.ts",
    first+"\n"+first.replace("1","2"));
  expect(conflict.disk).toBe("export const total = 0;\n");
  expect(conflict.feedback).toContain("one complete TypeScript block");
  const docs="/*\n"+first+"\n*/\nexport const total=3;\n";
  const comment=await runImport("advisory",exported,"check.ts","write","infra/index.ts",docs);
  expect(comment.disk).toBe(docs);
});

/* REQ-ARCH-P1: A failed import repair must retain clean code and its warning. */
it("retains the architecture warning on an unwrapped ambiguous import",async()=>{
  const result=await runImport("advisory",exported,"check.ts","write","infra/index.ts, infra/second.ts",
    "```ts\n"+rawImport+"```");
  expect(result.disk).toContain("./infra/cost.ts");
  expect(result.disk).not.toContain("```");
  expect(result.admissions[0]?.diagnostic).toContain("ARCH004");
});
