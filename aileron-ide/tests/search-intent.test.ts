import {test, expect} from "bun:test";
import {searchIntent,choose} from "../src/search-intent.ts";

const owners=new Set(["clean","select","isCloudFastModelName","isCloudTinyModelName","Payload"]);
const propose=(source:string,task:string)=>searchIntent(source,owners,new Map(),task);

/* REQ-ARCH-P1: Retain alternatives until execution disambiguates them. */
test("enumerate only replacements supported by the report",()=>{
  const text='function clean(x:string){return x.replace(/:+/g,":").replace(/_+/g,"_")}';
  const options=propose(text,"Change `:` into `_` in `a:b`.");
  expect(options.map(o=>o.source)).toEqual([text.replace('":"','"_"')]);
  expect(propose(text,"Remove characters")).toHaveLength(0);
  expect(choose(options.map(option=>({option,passed:false,added:0})))).toBeUndefined();
});

/* REQ-ARCH-P1: False and missing flags must not widen a filter. */
test("the new flag must exist and be strictly true",()=>{
  const text="function select(rows:Row[]){return rows.filter(r=>{return r.owner===me;});}";
  const [option]=propose(text,"Include rows with `listed`: true");
  expect(option?.source).toContain('"listed" in r && r.listed === true');
  expect(propose(text,"Exclude rows with `listed`: true")).toHaveLength(0);
});

/* REQ-ARCH-P1: Infer a new predicate from a family and neighboring declarations. */
test("an inferred predicate has an existing naming convention and positive evidence",()=>{
  const signatures=["Fast","Tiny"].map(n=>"export function isCloud"+n+"ModelName(name:string):boolean{return false}").join("\n");
  const task="Cloud routing when the backing model is Zeta.";
  const options=propose(signatures,task);
  expect(options[0]?.source).toContain("export function isCloudZetaModelName");
  expect(propose(signatures.split("\n")[0]!,task)).toHaveLength(0);
  expect(propose(signatures,"Route according to an alias.")).toHaveLength(0);
});

/* REQ-ARCH-P1: Resolve sibling ambiguity by behavior before compatibility. */
test("a failing compatible peer loses to the peer that preserves the field",()=>{
  const base='import {z} from "zod";export const Payload=z.object(';
  const peers=new Map(["alpha","beta"].map(k=>[k+"___model.ts",base+"{size:z.number().optional()});"]));
  const options=searchIntent("// Alpha-compatible\n"+base+"{});",owners,peers,"Keep size");
  expect(options.length).toBe(2);
  const runs=options.map(option=>({option,passed:true,added:0}));
  expect(choose(runs)?.preferred).toBe(true);
  expect(choose(runs.map(r=>({...r,passed:!r.option.preferred})))?.preferred).toBe(false);
  expect(choose(runs.map(r=>({...r,added:1})))).toBeUndefined();
});
