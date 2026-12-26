// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { createHash } from "node:crypto";

// A snapshot owns every target. The model may select a node and provide
// data, but cannot supply a file, an offset, an AST fragment or source.
type NodeInfo = {
  id: string;
  owner: string;
  op: "set" | "orField" | "copyField";
  edge: string;
  value?: string | number;
};
type Operation = { info: NodeInfo; target: ts.Expression; build: (value:unknown,guard?:boolean)=>ts.Expression|undefined };
type Outcome = {ok:true;source:string}|{ok:false;reason:string};
const f=ts.factory;
const printer=ts.createPrinter({removeComments:true});
const parse=(text:string)=>ts.createSourceFile("module.ts",text,ts.ScriptTarget.Latest,true);
const identifier=/^[A-Za-z_$][A-Za-z0-9_$]*$/;
const forbidden=new Set(["__proto__","prototype","constructor"]);
const safe=(name:string)=>identifier.test(name)&&!forbidden.has(name);

function definitions(sf:ts.SourceFile){
  const result=new Map<string,ts.Expression>();
  for(const s of sf.statements){
    if(!ts.isVariableStatement(s)||!(s.declarationList.flags&ts.NodeFlags.Const))continue;
    for(const d of s.declarationList.declarations){
      if(ts.isIdentifier(d.name)&&d.initializer)result.set(d.name.text,d.initializer);
    }
  }
  return result;
}

function importsZod(sf:ts.SourceFile){
  return sf.statements.some(s=>{
    if(!ts.isImportDeclaration(s)||!ts.isStringLiteral(s.moduleSpecifier)||s.moduleSpecifier.text!=="zod")return false;
    const names=s.importClause?.namedBindings;
    return !s.importClause?.isTypeOnly&&names&&ts.isNamedImports(names)&&
      names.elements.some(e=>!e.isTypeOnly&&!e.propertyName&&e.name.text==="z");
  });
}

function objectShape(node:ts.Expression):ts.ObjectLiteralExpression|undefined{
  while(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)){
    const arg=node.arguments[0];
    if(node.expression.expression.getText()==="z"&&node.expression.name.text==="object"&&
       arg&&ts.isObjectLiteralExpression(arg))return arg;
    node=node.expression.expression;
  }
  return undefined;
}

const constructors=new Set(["object","array","literal","enum","discriminatedUnion","union",
  "string","boolean","number","unknown","null","record","optional","nullable","int","positive"]);

// Rebuild only closed, declarative Zod shapes. No sibling code runs.
function schema(expr:ts.Expression,env:ReadonlyMap<string,ts.Expression>,seen=new Set<string>()):ts.Expression|undefined{
  const child=(n:ts.Expression)=>schema(n,env,seen);
  if(ts.isIdentifier(expr)){
    const init=env.get(expr.text);
    if(!init||seen.has(expr.text))return undefined;
    return schema(init,env,new Set([...seen,expr.text]));
  }
  if(ts.isStringLiteral(expr))return f.createStringLiteral(expr.text);
  if(ts.isNumericLiteral(expr))return f.createNumericLiteral(expr.text);
  if(ts.isArrayLiteralExpression(expr)){
    const values=expr.elements.map(child);
    if(values.every((x):x is ts.Expression=>!!x))return f.createArrayLiteralExpression(values);
  }
  if(ts.isObjectLiteralExpression(expr)){
    const fields:ts.PropertyAssignment[]=[];
    for(const prop of expr.properties){
      if(!ts.isPropertyAssignment(prop)||!ts.isIdentifier(prop.name)||!safe(prop.name.text))return undefined;
      const value=child(prop.initializer);
      if(!value)return undefined;
      fields.push(f.createPropertyAssignment(prop.name.text,value));
    }
    return f.createObjectLiteralExpression(fields);
  }
  if(ts.isCallExpression(expr)&&ts.isPropertyAccessExpression(expr.expression)){
    const call=expr.expression;
    if(!constructors.has(call.name.text))return undefined;
    const receiver=ts.isIdentifier(call.expression)&&call.expression.text==="z"?
      f.createIdentifier("z"):child(call.expression);
    const args=expr.arguments.map(child);
    if(receiver&&args.every((x):x is ts.Expression=>!!x))
      return f.createCallExpression(f.createPropertyAccessExpression(receiver,call.name.text),undefined,args);
  }
  return undefined;
}

function fieldOptions(owner:string,target:ts.ObjectLiteralExpression,peers:ReadonlyMap<string,string>,
  terms:ReadonlySet<string>,add:(edge:string,build:()=>ts.Expression)=>void){
  const present=new Set(target.properties.map(p=>p.name?.getText()));
  for(const [path,text] of peers){
    const sf=parse(text);
    if(!importsZod(sf))continue;
    const env=definitions(sf);
    const sibling=env.get(owner);
    if(!sibling)continue;
    for(const prop of objectShape(sibling)?.properties??[]){
      if(!ts.isPropertyAssignment(prop)||!ts.isIdentifier(prop.name))continue;
      const name=prop.name.text;
      if(present.has(name)||!safe(name)||!terms.has(name))continue;
      const value=schema(prop.initializer,env);
      if(!value||!ts.isCallExpression(value)||!ts.isPropertyAccessExpression(value.expression)||
        value.expression.name.text!=="optional")continue;
      add(path+"."+owner+"."+name,()=>f.updateObjectLiteralExpression(target,[
        ...target.properties,f.createPropertyAssignment(name,value)]));
    }
  }
}

function filterReceiver(node:ts.Node):string|undefined{
  for(let p:ts.Node|undefined=node.parent;p;p=p.parent){
    if(!ts.isFunctionLike(p))continue;
    if(!ts.isArrowFunction(p)||!ts.isCallExpression(p.parent)||
       !ts.isPropertyAccessExpression(p.parent.expression)||p.parent.expression.name.text!=="filter")return;
    const first=p.parameters[0]?.name;
    return first&&ts.isIdentifier(first)?first.text:undefined;
  }
  return undefined;
}

function applyOperation(text:string,sf:ts.SourceFile,ops:Operation[],request:unknown,guard=false):Outcome{
  const invalid=(reason:string):Outcome=>({ok:false,reason});
  if(!request||typeof request!=="object"||!("node" in request))return invalid("missing node");
  const op=ops.find(o=>o.info.id===request.node);
  if(!op)return invalid("unknown node");
  const copy=op.info.op==="copyField";
  if(Object.keys(request).sort().join(",")!==(copy?"node":"node,value"))return invalid("unexpected arguments");
  const replacement=op.build("value" in request?request.value:undefined,guard);
  if(!replacement)return invalid("invalid operand");
  const printed=printer.printNode(ts.EmitHint.Expression,replacement,sf);
  const updated=text.slice(0,op.target.getStart())+printed+text.slice(op.target.end);
  if(updated===text)return invalid("unchanged");
  const check=ts.transpileModule(updated,{reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022}});
  if(check.diagnostics?.length)return invalid("syntax");
  // Printing a subtree must not change precedence or adjacent syntax.
  const transformed=ts.transform(sf,[ctx=>root=>{
    const visit:ts.Visitor=n=>n===op.target?replacement:ts.visitEachChild(n,visit,ctx);
    return ts.visitEachChild(root,visit,ctx);
  }]);
  const expected=printer.printFile(transformed.transformed[0]!);
  transformed.dispose();
  if(expected!==printer.printFile(parse(updated)))return invalid("AST mismatch");
  return {ok:true,source:updated};
}

export function editGraph(text:string,owners:ReadonlySet<string>,peers:ReadonlyMap<string,string>,task:string){
  const sf=parse(text);
  const terms=new Set(task.match(/[A-Za-z_$][A-Za-z0-9_$]*/g)??[]);
  const ops:Operation[]=[];
  const revision=printer.printFile(sf);
  function add(owner:string,op:NodeInfo["op"],target:ts.Expression,edge:string,
    build:Operation["build"],value?:string|number){
    const id=createHash("sha256").update(JSON.stringify([revision,owner,op,edge,ops.length])).digest("hex").slice(0,8);
    ops.push({info:{id,op,owner,edge,value},target,build});
  }
  for(const statement of sf.statements){
    if(!ts.isFunctionDeclaration(statement)||!statement.name||!statement.body)continue;
    const owner=statement.name.text;
    if(!owners.has(owner))continue;
    function walk(node:ts.Node):void{
      if(ts.isStringLiteral(node)||ts.isNumericLiteral(node)){
        const parent=node.parent;
        if(ts.isCallExpression(parent)||ts.isBinaryExpression(parent)||ts.isReturnStatement(parent)){
          const edge=ts.isCallExpression(parent)?
            (ts.isPropertyAccessExpression(parent.expression)?parent.expression.name.text:"call")+
            " argument "+(parent.arguments.indexOf(node)+1)+" of "+
            parent.arguments.map(a=>a===node?"_":a.getText().slice(0,65)).join(","):
            ts.isBinaryExpression(parent)?parent.left.getText().slice(0,55)+" "+parent.operatorToken.getText():"return";
          if(ts.isStringLiteral(node)){
            add(owner,"set",node,edge,v=>typeof v==="string"&&node.text!==v?f.createStringLiteral(v):undefined,node.text);
          }else{
            add(owner,"set",node,edge,v=>typeof v==="number"&&v>=0&&Number.isFinite(v)&&v!==Number(node.text)?
              f.createNumericLiteral(v):undefined,Number(node.text));
          }
        }
      }
      if(ts.isReturnStatement(node)&&node.expression){
        const receiver=filterReceiver(node);
        const expr=node.expression;
        if(receiver&&(ts.isParenthesizedExpression(expr)||ts.isBinaryExpression(expr))){
          add(owner,"orField",expr,receiver+" filter predicate "+expr.getText().replace(/\s+/g," ").slice(0,110),
            (v,guard)=>{
              if(typeof v!=="string"||!safe(v)||!terms.has(v))return undefined;
              const obj=f.createIdentifier(receiver);
              const field=f.createPropertyAccessExpression(obj,v);
              const check=guard?f.createLogicalAnd(
                f.createBinaryExpression(f.createStringLiteral(v),ts.SyntaxKind.InKeyword,obj),
                f.createStrictEquality(field,f.createTrue())):field;
              return f.createLogicalOr(check,expr);
            });
        }
      }
      ts.forEachChild(node,walk);
    }
    walk(statement.body);
  }
  if(importsZod(sf))for(const [owner,value] of definitions(sf)){
    const target=objectShape(value);
    if(owners.has(owner)&&target)fieldOptions(owner,target,peers,terms,(edge,build)=>add(owner,"copyField",target,edge,build));
  }
  const header=text.slice(0,sf.statements[0]?.getStart()??0);
  const compatibility=new Set(Array.from(header.matchAll(/\b([\w-]+)-compatible\b/gi),m=>m[1]!.toLowerCase()));
  return {compatibility,applyChecked:(request:unknown)=>applyOperation(text,sf,ops,request,true),
    nodes:ops.map(o=>({...o.info})),apply:(request:unknown)=>applyOperation(text,sf,ops,request)};
}
