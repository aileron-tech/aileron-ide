// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

// Ports are semantic types. A call points only to inputs or earlier results.
type Signature={inputs:readonly string[];output:string;effects:readonly string[]};
export type Contract=Signature & {allowed:readonly string[]};
export type Fn=Signature & {name:string;layer:string};
export type Step={fn:string;args:readonly number[]};
type Bound=Step & {effects:readonly string[]};
type Complete={kind:"complete";contract:Contract;steps:readonly Step[];calls:readonly Bound[]};
type State=Complete|{kind:"partial";ports:readonly string[]}|
  {kind:"invalid";reason:"reference"|"signature"|"unknown"|"effect"|"layer"|"unused"};

export function inspect(contract:Contract,catalog:readonly Fn[],steps:readonly Step[]):State{
  const ports=[...contract.inputs];
  const calls:Bound[]=[];
  for(const step of steps){
    const choices=catalog.filter(f=>f.name===step.fn);
    const fn=choices[0];
    if(!fn||choices.length!==1)return {kind:"invalid",reason:"unknown"};
    if(!contract.allowed.includes(fn.layer))return {kind:"invalid",reason:"layer"};
    if(fn.effects.some(effect=>!contract.effects.includes(effect)))return {kind:"invalid",reason:"effect"};
    if(step.args.some(i=>!Number.isInteger(i)||i<0||i>=ports.length))return {kind:"invalid",reason:"reference"};
    if(step.args.length!==fn.inputs.length||step.args.some((i,j)=>ports[i]!==fn.inputs[j]))
      return {kind:"invalid",reason:"signature"};
    ports.push(fn.output);
    calls.push({...step,effects:fn.effects});
  }
  if(!steps.length||ports.at(-1)!==contract.output)return {kind:"partial",ports};
  const needed=new Set([ports.length-1]);
  for(let i=steps.length-1;i>=0;i--){
    if(!needed.has(i+contract.inputs.length))return {kind:"invalid",reason:"unused"};
    for(const ref of steps[i]!.args)needed.add(ref);
  }
  return {kind:"complete",steps,calls,contract};
}

type Fragment={steps:readonly Step[];ports:readonly string[];refs:readonly number[]};

// Demand-driven search. Share computed ports. No recursive type expansion.
export function assemble(contract:Contract,catalog:readonly Fn[]):Complete[]{
  function fill(type:string,state:Fragment,stack:readonly string[]):Fragment[]{
    const available=state.ports.flatMap((port,i)=>port===type?[{...state,refs:[...state.refs,i]}]:[]);
    if(available.length||stack.includes(type))return available;
    return catalog.filter(f=>f.output===type).flatMap(fn=>{
      let work:Fragment[]=[{...state,refs:[]}];
      for(const input of fn.inputs){
        work=work.flatMap(part=>fill(input,part,[...stack,type]));
      }
      return work.flatMap(part=>{
        const steps=[...part.steps,{fn:fn.name,args:part.refs}];
        if(inspect(contract,catalog,steps).kind==="invalid")return [];
        return [{steps,ports:[...part.ports,type],refs:[...state.refs,part.ports.length]}];
      });
    });
  }
  return fill(contract.output,{steps:[],ports:contract.inputs,refs:[]},[]).flatMap(part=>{
    const checked=inspect(contract,catalog,part.steps);
    return checked.kind==="complete"?[checked]:[];
  });
}

type Observation={value:unknown;effects:readonly string[]};
type Execution=({ok:true}&Observation)|{ok:false;reason:"input"|"effect"|"trace"|"output";effects:readonly string[]};

// Invoke only instrumented sandbox bindings. Observations cannot undo a real effect.
export function runGraph(graph:Complete,inputs:readonly unknown[],
  invoke:(name:string,args:readonly unknown[])=>Observation,
  expected?:{effects:readonly string[];accept:(value:unknown)=>boolean}):Execution{
  if(inputs.length!==graph.contract.inputs.length)return {ok:false,reason:"input",effects:[]};
  const values=[...inputs];
  const effects:string[]=[];
  for(const call of graph.calls){
    const result=invoke(call.fn,call.args.map(i=>values[i]));
    effects.push(...result.effects);
    if(result.effects.some(e=>!call.effects.includes(e)))return {ok:false,reason:"effect",effects};
    values.push(result.value);
  }
  const value=values.at(-1);
  if(expected){
    if(expected.effects.length!==effects.length||effects.some((e,i)=>expected.effects[i]!==e))
      return {ok:false,reason:"trace",effects};
    if(!expected.accept(value))return {ok:false,reason:"output",effects};
  }
  return {ok:true,value,effects};
}
