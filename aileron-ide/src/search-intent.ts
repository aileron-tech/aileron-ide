// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import {editGraph} from "./graph-edit.ts";

type Check =
  | {kind:"transform";from:string;to:string;example:string}
  | {kind:"field";field:string}
  | {kind:"flag";field:string}
  | {kind:"family";family:string};
type Option={source:string;owner:string;edge:string;preferred:boolean;check:Check};
type Run={option:Option;passed:boolean;added:number};

export function choose(runs:readonly Run[]):Option|undefined{
  const valid=runs.filter(r=>r.passed&&!r.added).map(r=>r.option);
  const preferred=valid.filter(o=>o.preferred);
  const top=preferred.length?preferred:valid;
  return new Set(top.map(o=>o.source)).size===1?top[0]:undefined;
}

function familyOptions(text:string,task:string):Option[]{
  const family=task.match(/\bbacking model is ([A-Z][A-Za-z0-9]+)\b/)?.[1];
  if(!family)return [];
  const sf=ts.createSourceFile("module.ts",text,ts.ScriptTarget.Latest,true);
  const templates=new Map<string,Set<string>>();
  for(const node of sf.statements){
    if(!ts.isFunctionDeclaration(node)||!node.name||!node.body||node.parameters.length!==1||
      node.parameters[0]?.type?.kind!==ts.SyntaxKind.StringKeyword||
      node.type?.kind!==ts.SyntaxKind.BooleanKeyword||
      !node.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))continue;
    const prefix=node.name.text.match(/^(is[A-Z][a-z0-9]+)[A-Z]\w*ModelName$/)?.[1];
    if(!prefix||!task.toLowerCase().includes(prefix.slice(2).toLowerCase()))continue;
    const names=templates.get(prefix)??new Set<string>();
    names.add(node.name.text);
    templates.set(prefix,names);
  }
  const options:Option[]=[];
  const f=ts.factory;
  for(const [prefix,names] of templates){
    const owner=prefix+family+"ModelName";
    if(names.size<2||text.includes(owner))continue;
    const input=f.createIdentifier("modelName");
    const lower=f.createCallExpression(f.createPropertyAccessExpression(input,"toLowerCase"),undefined,[]);
    const literal=(suffix:string)=>f.createStringLiteral(family.toLowerCase()+suffix);
    const starts=(suffix:string)=>f.createCallExpression(f.createPropertyAccessExpression(lower,"startsWith"),undefined,[literal(suffix)]);
    const exact=f.createStrictEquality(lower,literal(""));
    const variants=[exact,starts(""),f.createLogicalOr(exact,starts("-"))];
    for(const test of variants){
      const predicate=f.createFunctionDeclaration([f.createModifier(ts.SyntaxKind.ExportKeyword)],undefined,
        owner,undefined,[f.createParameterDeclaration(undefined,undefined,input,undefined,
          f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword))],f.createKeywordTypeNode(ts.SyntaxKind.BooleanKeyword),
        f.createBlock([f.createReturnStatement(test)],true));
      const printed=ts.createPrinter().printNode(ts.EmitHint.Unspecified,predicate,sf);
      options.push({source:text+"\n"+printed+"\n",owner,edge:"new classifier",preferred:false,check:{kind:"family",family}});
    }
  }
  return options;
}

export function searchIntent(text:string,owners:ReadonlySet<string>,peers:ReadonlyMap<string,string>,task:string):Option[]{
  const graph=editGraph(text,owners,peers,task);
  const options=familyOptions(text,task);
  const words=new Set(task.split("\n")[0]?.match(/[\w$]+/g)??[]);
  const include=/\b(?:include|list|show|keep|display|preserve|forward|retain)\b/i.test(task.split("\n")[0]??"");
  const flags=Array.from(task.matchAll(/`([a-zA-Z_$][\w$]*)`\s*:\s*true\b/g),m=>m[1]!);
  for(const n of graph.nodes){
    function add(check:Check,value?:string,preferred=false){
      const result=graph.applyChecked(value===undefined?{node:n.id}:{node:n.id,value});
      if(result.ok)options.push({owner:n.owner,edge:n.edge,source:result.source,preferred,check});
    }
    if(n.op==="set"&&n.edge.startsWith("replace argument 2 ")){
      for(const match of task.matchAll(/`([^a-zA-Z0-9`])`\s+(?:into|to|with)\s+`([^a-zA-Z0-9`])`/g)){
        const from=match[1]!,to=match[2]!;
        if(n.value!==from)continue;
        const quoted=Array.from(task.matchAll(/`([^\s`]+)`/g),m=>m[1]!);
        const example=quoted.find(s=>s.length>1&&s.includes(from))??"a"+from+"b";
        add({kind:"transform",from,to,example},to);
        if(/\b(?:out|remove|strip)\b/i.test(task))add({kind:"transform",from,to,example},"");
      }
    }
    if(n.op==="copyField"&&include){
      const field=n.edge.split(".").at(-1)!;
      if(words.has(field))add({kind:"field",field},undefined,graph.compatibility.has(n.edge.split("___")[0]!.toLowerCase()));
    }
    if(n.op==="orField"&&include)for(const field of new Set(flags))add({kind:"flag",field},field);
  }
  return options;
}
