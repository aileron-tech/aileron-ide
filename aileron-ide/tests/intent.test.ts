import {test, expect} from "bun:test";
import {editGraph} from "../src/graph-edit.ts";
import {planIntent} from "../src/intent.ts";

const source='function clean(s:string){return s.replace(/:+/g,":");}';
const behavior={goal:"turn colons into underscores",given:"abc:def",expected:"abc_def"};
const build=(src:string,task:string)=>editGraph(src,new Set(["clean"]),new Map(),task);

/* REQ-ARCH-P1: Only ground one transformation in the report and the graph. */
test("project a behavioral example without providing a target",()=>{
  const task="Use underscores instead of colons";
  const graph=build(source,task);
  const plan=planIntent(graph,behavior,task);
  expect(plan.kind).toBe("planned");
  if(plan.kind==="planned")expect(graph.apply(plan.action)).toEqual({ok:true,source:source.replace('":"','"_"')});
  expect(planIntent(graph,behavior,"fix formatting").kind).toBe("unresolved");
  expect(planIntent(graph,{...behavior,node:"n1"},task).kind).toBe("unresolved");
  expect(planIntent(graph,{...behavior,expected:"call()"},task).kind).toBe("unresolved");
  const duplicate=source.replace(');',').replace(/:+/g,":");');
  expect(planIntent(build(duplicate,task),behavior,task)).toMatchObject({kind:"unresolved",reason:"ambiguous"});
});

/* REQ-ARCH-P1: No model-selected identifiers or arbitrary field access. */
test("ground a filter in an explicit true flag",()=>{
  const src="function clean(rows:Row[]){return rows.filter(row=>{return row.owner===me;});}";
  const task="Include rows when `listed`: true";
  const intent={goal:"include listed",given:"",expected:""};
  expect(planIntent(build(src,task),intent,task).kind).toBe("planned");
  for(const other of ["listed: false","show other","never include listed"]){
    expect(planIntent(build(src,other),intent,other).kind).toBe("unresolved");
  }
});

/* REQ-ARCH-P1: A matching field alone cannot select among sibling contracts. */
test("only disambiguate by a declared compatible peer",()=>{
  const head='import {z} from "zod";export const Request=z.object(';
  const peer=head+'{size:z.number().optional()});';
  const peers=new Map([["alpha___model.ts",peer],["beta___model.ts",peer.replace("number","string")]]);
  const task="preserve size";
  const intent={goal:task,given:"",expected:""};
  const graph=(comment:string)=>editGraph(comment+head+'{});',new Set(["Request"]),peers,task);
  expect(planIntent(graph(""),intent,task)).toMatchObject({kind:"unresolved",reason:"ambiguous"});
  const compatible=graph("// Alpha-compatible\n");
  const plan=planIntent(compatible,intent,task);
  expect(plan.kind).toBe("planned");
  if(plan.kind==="planned")expect(compatible.apply(plan.action)).toMatchObject({ok:true,source:expect.stringContaining("size: z.number()")});
  expect(planIntent(compatible,{goal:"drop size",given:"",expected:""},task).kind).toBe("unresolved");
});

/* REQ-ARCH-P1: Ground prose in both the observed example and the original requirement. */
test("infer a replacement from the expected behavior with a matching example",()=>{
  const task="Change `:` into `_` in `a:b`";
  const graph=build(source,task);
  const intent={goal:"portable names",given:"Observed `a:b`.",expected:"Replace colons with underscores."};
  expect(planIntent(graph,intent,task)).toMatchObject({kind:"planned",action:{value:"_"}});
  for(const other of [{...intent,given:"Observed `x:y`."},
    {...intent,expected:"Do not replace colons with underscores."},
    {...intent,expected:"Replace colons with dashes."}]){
    expect(planIntent(graph,other,task).kind).toBe("unresolved");
  }
});
