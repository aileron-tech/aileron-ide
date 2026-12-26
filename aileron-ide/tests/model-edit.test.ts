import { expect, test } from "bun:test";
import { hasModelFence, projectEdit, extractCode, recoverBody, recoverExpressions } from "../src/model-edit.ts";

/* REQ-ARCH-P1: Recognize one complete Markdown answer, preserve literal code. */
test("accept a single TS fence with prose and reject incomplete or competing drafts",()=>{
  const example = "/*\n```ts\nfoo()\n```\n*/";
  expect(hasModelFence(example,0,example.length)).toBe(false);
  expect(hasModelFence(example,3,example.length-2)).toBe(false);
  expect(hasModelFence(example.slice(3),0,example.length-3)).toBe(true);
  expect(extractCode("I suggest:\r\n```Typescript\r\nconst x=1;\r\n```\r\nDone.")).toBe("const x=1;");
  expect(extractCode("~~~ts\nreturn 1;\n~~~")).toBe("return 1;");
  expect(extractCode("```ts\nlet a = 1;")).toBeUndefined();
  expect(extractCode("```ts\nx\n```\n```ts\ny\n```")).toBeUndefined();
  expect(extractCode("```python\nx\n```")).toBeUndefined();
  expect(extractCode("const x = '```';")).toBe("const x = '```';");
});

/* REQ-ARCH-P1: Preserve the function boundary for a full declaration. */
test("use the body only if declarations match",()=>{
  const src="export function foo(x:number):number{return x;}";
  expect(recoverBody(src,"```ts\n"+src+"\n```")).toBe("{return x;}");
  expect(recoverBody(src,src.replace("number","string"))).toBeUndefined();
  expect(recoverBody(src,src+" run();")).toBeUndefined();
  expect(recoverBody(src,"{ return 1; }")).toBe("{ return 1; }");
});

/* REQ-ARCH-P1: Recover TypeScript syntax without running the proposal. */
test("serialize literal slot keys and reject dynamic, duplicate or incomplete entries",()=>{
  expect(recoverExpressions('{"1": x + 1, 2: "flag && ok", "3": a.map(x => x.id),}'))
    .toEqual({"1":"x + 1","2":"flag && ok","3":"a.map(x => x.id)"});
  for(const raw of ['{1: x, "1": 2}',"{1: x","{[next()]:1}","{...other}","{1:1}; run()","{1:}"])
    expect(recoverExpressions(raw)).toBeUndefined();
});

/* REQ-ARCH-P1: Only project an answer onto an exact pre-existing function body. */
test("project full Markdown functions onto the original body",()=>{
  const original="export function f(x:number){return x;}\nexport const other=1;";
  const body="{return x;}";
  const start=original.indexOf(body);
  const wrapped="Answer:\n```ts\nexport function f(x:number){return x+1;}\n```";
  expect(projectEdit(original,start,body.length,wrapped)).toBe("{return x+1;}");
  expect(projectEdit(original,start,body.length,wrapped.replace("f(","g("))).toBeUndefined();
});

/* REQ-ARCH-P1: Numeric replacements sometimes arrive as a multiline TS list. */
test("interpret numbered expression lines without evaluating them",()=>{
  expect(recoverExpressions("```ts\n1 = x === 2\n2 = call(\n  x,\n)\n3 = 'ok'\n```"))
    .toEqual({"1":"x === 2","2":"call(\n  x,\n)","3":"'ok'"});
  for(const raw of ["1 = a\n1 = b","1 = a; extra()", "1 = broken(", "x = another", "1 == x"])
    expect(recoverExpressions(raw)).toBeUndefined();
});

/* REQ-ARCH-P1: Repair a redundant template wrapper around a complete expression. */
test("keep nested templates intact while removing a malformed outer quote",()=>{
  const inner="ready ? `value ${x}` : `other ${y}`";
  expect(recoverExpressions('{\n  "3": `'+inner+'`\n}')).toEqual({"3":inner});
  expect(recoverExpressions('{\n  "3": `value ${x}`\n}')).toEqual({"3":"`value ${x}`"});
  expect(recoverExpressions('{\n  "3": `broken( `value``\n}')).toBeUndefined();
});
