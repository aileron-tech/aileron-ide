import {test,expect} from "bun:test";
import {assemble,inspect,runGraph,type Contract,type Fn,type Step} from "../src/behavior-graph.ts";
import {emit} from "../src/emit-graph.ts";

const contract:Contract={inputs:["request"],output:"response",effects:[],allowed:["read","core"]};
const catalog:Fn[]=[
  {name:"decode",inputs:["request"],output:"item",layer:"read",effects:[]},
  {name:"policy",inputs:["item"],output:"flag",layer:"core",effects:[]},
  {name:"format",inputs:["item","flag"],output:"response",layer:"core",effects:[]},
  {name:"publish",inputs:["item"],output:"response",layer:"read",effects:["send"]},
  {name:"guess",inputs:["item"],output:"response",layer:"external",effects:[]},
  {name:"cycle",inputs:["item"],output:"item",layer:"core",effects:[]}
];
const path:Step[]=[{fn:"decode",args:[0]},{fn:"policy",args:[1]},{fn:"format",args:[1,2]}];

/* REQ-ARCH-P1: Inspect each partial graph before appending the next function. */
test("preserve incomplete work and reject type, ancestry, layer and effect violations",()=>{
  const check=(steps:Step[])=>inspect(contract,catalog,steps);
  expect(check(path.slice(0,1)).kind).toBe("partial");
  expect(check(path).kind).toBe("complete");
  for(const [fn,args,reason] of [["publish",[1],"effect"],["guess",[1],"layer"],
    ["policy",[0],"signature"],["policy",[2],"reference"],["other",[0],"unknown"]] as const){
    expect(check([path[0]!,{fn,args}])).toMatchObject({kind:"invalid",reason});
  }
  expect(check([...path.slice(0,2),{fn:"cycle",args:[1]},{fn:"format",args:[3,2]}]).kind).toBe("complete");
  expect(check([...path.slice(0,2),{fn:"policy",args:[1]},{fn:"format",args:[1,3]}])).toMatchObject({kind:"invalid",reason:"unused"});
});

/* REQ-ARCH-P1: Use existing calls, share intermediate results and lower only complete graphs. */
test("compile one behavior into two languages after input sharing",()=>{
  const results=assemble(contract,catalog);
  const graph=results.find(g=>g.steps.length===3)!;
  expect(graph.steps).toEqual(path);
  const result=runGraph(graph,["test"],(fn,args)=>({value:fn+"("+args.join(",")+")",effects:[]}));
  expect(result).toMatchObject({ok:true,value:"format(decode(test),policy(decode(test)))",effects:[]});
  expect(emit(graph,"work","ts")).toContain("format(v1, v2)");
  expect(emit(graph,"work","py")).toContain("format(v1, v2)");
  expect(emit(graph,"bad();","ts")).toBeUndefined();
  expect(assemble(contract,catalog.filter(f=>f.name!=="policy"))).toHaveLength(0);
});

/* REQ-ARCH-P1: An undeclared observed effect or a missing input invalidates a run. */
test("compare observed effects to each function declaration",()=>{
  const graph=assemble(contract,catalog)[0]!;
  expect(runGraph(graph,["test"],()=>({value:"ok",effects:["send"]}))).toMatchObject({ok:false,reason:"effect"});
  expect(runGraph(graph,[],()=>({value:"ok",effects:[]}))).toMatchObject({ok:false,reason:"input"});
  const [send]=assemble({...contract,effects:["send"]},catalog).filter(g=>g.steps.at(-1)?.fn==="publish");
  expect(runGraph(send!,["x"],fn=>({value:"ok",effects:fn==="publish"?["send"]:[]}))).toMatchObject({ok:true,effects:["send"]});
});

/* REQ-ARCH-P1: Equal outputs cannot hide missing, duplicated or reordered effects. */
test("require the expected effect trace in addition to the value",()=>{
  const io={...contract,effects:["write","notify"]};
  const action={name:"persist",inputs:["request"],output:"response",layer:"core",effects:io.effects};
  const graph=assemble(io,[action])[0]!;
  const expected={effects:["write","notify"],accept:(v:unknown)=>v==="ok"};
  const observe=(effects:string[],value="ok")=>runGraph(graph,["x"],()=>({value,effects}),expected);
  expect(observe(["write","notify"])).toMatchObject({ok:true});
  for(const trace of [[],["notify","write"],["write","write","notify"]]){
    expect(observe(trace)).toMatchObject({ok:false,reason:"trace"});
  }
  expect(observe(["write","notify"],"fail")).toMatchObject({ok:false,reason:"output"});
});

/* REQ-ARCH-P1: Function arguments retain their actual type in emitted TypeScript. */
test("lower a non-string input through the matching parameter type",()=>{
  const spec={...contract,inputs:["reading"]};
  const graph=assemble(spec,[{name:"normalize",inputs:["reading"],output:"response",layer:"core",effects:[]}])[0]!;
  expect(emit(graph,"adapt","ts")).toContain("v0: Parameters<typeof normalize>[0]");
  expect(emit(graph,"return","py")).toBeUndefined();
});
