// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type {editGraph} from "./graph-edit.ts";

type Graph=ReturnType<typeof editGraph>;
type Action={node:string;value?:string};
type Plan={kind:"planned"; action:Action}|{kind:"unresolved";reason:"invalid behavior"|"ambiguous"|"unsupported"};
type Behavior={goal:string;given:string;expected:string};

function valid(value:unknown):value is Behavior{
  return !!value&&typeof value==="object"&&Object.keys(value).sort().join(",")==="expected,given,goal"&&
    Object.values(value).every(s=>typeof s==="string");
}

const separators=[
  [".",/\b(?:dots?|periods?)\b/i],["-",/\b(?:hyphens?|dash(?:es)?)\b/i],
  ["_",/\bunderscores?\b/i],[":",/\bcolons?\b/i],["/",/\bslashes?\b|\bslash\b/i],
  [" ",/\b(?:spaces?|whitespace)\b/i]
] as const;

function mentions(text:string,sep:string){
  return separators.some(([symbol,word])=>symbol===sep&&
    (word.test(text)||["'","\"","`"].some(q=>text.includes(q+symbol+q))));
}

function replacements(current:string,b:Behavior,evidence:string){
  if(!mentions(evidence,current))return [];
  return separators.map(([symbol])=>symbol).filter(next=>{
    if(current===next||!mentions(evidence,next))return false;
    if(b.given&&b.expected&&b.given.includes(current)){
      if(b.expected.includes(b.given.replaceAll(current,next))&&!b.expected.includes(b.given))return true;
      const examples=Array.from(b.given.matchAll(/`([^\s`]+)`/g),m=>m[1]!);
      const grounded=examples.some(x=>x.length>1&&x.includes(current)&&evidence.includes("`"+x+"`"));
      const pair=["into","to","with"].some(word=>evidence.includes("`"+current+"` "+word+" `"+next+"`"));
      if(!grounded||!pair||/\b(?:not\s+replace|never|avoid|without\s+replacing)\b/i.test(b.expected))return false;
      const change=b.expected.match(/\breplac(?:e|ing)\s+([^;\n]+?)\s+with\s+([^;\n]+)/i);
      return !!change&&mentions(change[1]!,current)&&mentions(change[2]!,next);
    }
    const parts=b.goal.split(/\s+(?:into|to|with)\s+/i);
    return parts.some((s,i)=>i>0&&mentions(parts[i-1]!,current)&&mentions(s,next));
  });
}

function copyCandidates(graph:Graph,goal:string):Action[]{
  const fields=new Set(goal.match(/[A-Za-z_$][A-Za-z0-9_$]*/g));
  const options=graph.nodes.filter(n=>n.op==="copyField"&&fields.has(n.edge.split(".").at(-1)!));
  const peers=options.filter(n=>graph.compatibility.has(n.edge.split("___")[0]!.toLowerCase()));
  return (peers.length?peers:options).map(n=>({node:n.id}));
}

// The model supplies observations only. An unresolved plan has no write effect.
export function planIntent(graph:Graph,intent:unknown,evidence:string):Plan{
  if(!valid(intent))return {kind:"unresolved",reason:"invalid behavior"};
  const options:Action[]=[];
  const goal=intent.goal;
  const keep=/\b(?:keep|preserve|retain|unchanged|forward|pass|include|support|ensure|maintain)\b/i;
  const negative=/\b(?:never|exclude|remove|drop|hide|omit|reject)\b/i;
  if(keep.test(goal)&&keep.test(evidence)&&!negative.test(goal))
    options.push(...copyCandidates(graph,goal));
  const flags=Array.from(evidence.matchAll(/`([a-zA-Z_$][\w$]*)`\s*:\s*true\b/g),m=>m[1]!);
  for(const n of graph.nodes){
    if(n.op==="set"&&n.edge.startsWith("replace argument 2 ")&&typeof n.value==="string"){
      for(const value of replacements(n.value,intent,evidence))options.push({node:n.id,value});
    }
    if(n.op==="orField"&&/\b(?:show|list|include|display|keep)\b/i.test(goal)&&!negative.test(goal)){
      for(const value of new Set(flags)){
        if(goal.match(/[\w$]+/g)?.includes(value))options.push({node:n.id,value});
      }
    }
  }
  if(options.length===1)return {kind:"planned",action:options[0]!};
  return {kind:"unresolved",reason:options.length?"ambiguous":"unsupported"};
}
