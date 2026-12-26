// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type {inspect} from "./behavior-graph.ts";

type Complete=Extract<ReturnType<typeof inspect>,{kind:"complete"}>;

const reserved=new Set(("False None True and as assert async await break case catch class const continue debugger def "+
  "default del do elif else enum except export extends false finally for from function global if implements import "+
  "in instanceof interface is lambda let new nonlocal not null or package pass private protected public raise "+
  "return static super switch this throw true try typeof var void while with yield").split(" "));

// Only closed function references are lowered. No expressions from the model.
export function emit(graph:Complete,name:string,language:"py"|"ts"):string|undefined{
  const names=[name,...graph.calls.map(c=>c.fn)];
  if(names.some(n=>reserved.has(n)||!/^[A-Za-z][A-Za-z0-9_]*$/.test(n)||/^v\d+$/.test(n))||
    graph.calls.some(c=>c.fn===name))return undefined;
  const py=language==="py";
  const args=graph.contract.inputs.map((_,i)=>{
    const types=graph.calls.flatMap(call=>call.args.flatMap((ref,j)=>
      ref===i?["Parameters<typeof "+call.fn+">["+j+"]"]:[]));
    return "v"+i+(py?"":": "+(types.join(" & ")||"unknown"));
  });
  const lines=[py?"def "+name+"("+args.join(", ")+"):":
    "export function "+name+"("+args.join(", ")+") {"];
  const base=graph.contract.inputs.length;
  for(const [i,call] of graph.calls.entries()){
    const refs=call.args.map(j=>"v"+j).join(", ");
    lines.push((py?"    ":"  const ")+"v"+(base+i)+" = "+call.fn+"("+refs+")"+(py?"":";"));
  }
  lines.push((py?"    ":"  ")+"return v"+(base+graph.calls.length-1)+(py?"":";\n}"));
  return lines.join("\n")+"\n";
}
