import {test, expect} from "bun:test";
import {editGraph} from "../src/graph-edit.ts";

/* REQ-ARCH-P1: Use a typed node id, never a line number or code from the model. */
test("address the original literal after an unrelated layout change",()=>{
  const text='export function clean(s:string){return s.replace(/x/g,".");}';
  const build=(source:string)=>editGraph(source,new Set(["clean"]),new Map(),"");
  const graph=build(text);
  const slot=graph.nodes.find(n=>n.op==="set")!;
  const op={node:slot.id,value:"-"};
  expect(graph.apply(op)).toEqual({ok:true,source:text.replace('"."','"-"')});
  expect(build("\n\n"+text).apply(op)).toEqual({ok:true,source:"\n\n"+text.replace('"."','"-"')});
  expect(graph.apply({...op,line:1})).toMatchObject({ok:false});
  expect(build(text.replace('/x/g','/z/g')).apply(op)).toMatchObject({ok:false});
  expect(graph.apply({node:"unknown",value:5})).toMatchObject({ok:false});
  expect(graph.apply({node:slot.id,value:true})).toMatchObject({ok:false});
  expect(graph.apply({node:slot.id,value:'"); call(); ("'})).toMatchObject({ok:true});
  expect(graph.nodes.some(n=>n.op==="orField")).toBe(false);
});

/* REQ-ARCH-P1: Connect a declared field to a predicate inside a filter. */
test("allow only named fields and a filter's own receiver",()=>{
  const src="function visible(rows:Row[]){return rows.filter(row=>{return row.owner===me;});}";
  const g=editGraph(src,new Set(["visible"]),new Map(),"Also show rows marked `listed`.");
  const node=g.nodes.find(n=>n.op==="orField")!.id;
  expect(g.apply({node,value:"hidden"})).toMatchObject({ok:false});
  expect(g.apply({node,value:"listed"})).toMatchObject({ok:true,source:expect.stringContaining("row.listed")});
  expect(editGraph(src,new Set(),new Map(),"").nodes).toHaveLength(0);
});

/* REQ-ARCH-P1: Project a sibling schema through a checked AST without introducing imports. */
test("copy an optional field while leaving the source schema unchanged",()=>{
  const head='import {z} from "zod";';
  const target=head+'export const Request=z.object({id:z.string()});';
  const peer=head+'const Size=z.number();export const Request=z.object({size:Size.optional()});';
  const build=(value:string)=>editGraph(target,new Set(["Request"]),new Map([["module",value]]),"preserve size");
  const graph=build(peer);
  const field=graph.nodes.find(n=>n.op==="copyField")!;
  expect(graph.apply({node:field.id})).toMatchObject({ok:true,source:expect.stringContaining("size: z.number().optional()")});
  expect(build(peer.replace("z.number()","doIO()")).nodes.some(n=>n.op==="copyField")).toBe(false);
  expect(build(peer.replace("z.number()","z.string().transform(leak)")).nodes.some(n=>n.op==="copyField")).toBe(false);
});
