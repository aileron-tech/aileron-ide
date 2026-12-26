// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "@mariozechner/pi-ai";
import { allowed } from "../../aileron-ide/src/complete-edit.ts";
import { compileModules, evaluateQuickJS, project, quickEngine } from "./quickjs-preview.ts";
import { mockForExport } from "./interface-mock.ts";

type Check = { label: string; expected?: unknown; actual?: unknown; error?: string; ok: boolean };
type Report = {
  status: "passed" | "failed" | "unverified";
  passed: number;
  checks: Check[];
  reason?: string;
};
const unknownResult = (reason: string): Report => ({ status: "unverified", passed: 0, checks: [], reason });
const schema = Type.Object({
  code: Type.String({ description: "JavaScript scenario, using load, mock, calls and check." }),
});
export const checkInstructions = [
  "Use repl after TypeScript edits, preferably in the same response. It checks examples in the current buffer.",
  "Use synchronous const api = load('src/index.ts') with a literal public path. No host APIs. Use check(label,()=>actual,expected) with JSON values.",
  "Use mock('src/ports.ts','Port') or mock('src/index.ts','functionName',parameterIndex) for automatic typed doubles. Compatible get/set pairs share state. Other returns are type samples. calls(port) returns [method,...args] tuples.",
  "Derive expectations from the task. Exercise defaults, edge cases and side effects. A pass covers only the examples run.",
].join(" ");

// Only literal entrypoints and their static relative imports cross into the VM.
function entrypoints(code: string) {
  const src = ts.createSourceFile("scenario.js", code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const paths = new Set<string>();
  const mocks = new Map<string, { path: string; name: string; index?: number }>();
  const awaits: number[] = [];
  function visit(n: ts.Node) {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      ["load", "mock"].includes(n.expression.text)
    ) {
      const [arg, name, index] = n.arguments;
      if (arg && ts.isStringLiteral(arg)) {
        paths.add(arg.text);
        // The VM loader returns its module immediately. Leave async callbacks and other awaits alone.
        if (n.expression.text === "load" && n.arguments.length === 1 && ts.isAwaitExpression(n.parent)
          && !ts.findAncestor(n, ts.isFunctionLike)) {
          awaits.push(n.parent.getStart(src));
        }
        if (
          n.expression.text === "mock" &&
          name &&
          ts.isStringLiteral(name) &&
          (!index || ts.isNumericLiteral(index))
        ) {
          const position = index ? Number(index.text) : undefined;
          mocks.set(JSON.stringify([arg.text, name.text, position]), {
            path: arg.text,
            name: name.text,
            index: position,
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(src);
  let source = code;
  for (const at of awaits.reverse()) source = source.slice(0, at) + "     " + source.slice(at + 5);
  return { paths: [...paths], mocks, source };
}

const scenario = String.raw`
function runScenario(source) {
 const rows=[], traces=new WeakMap(), loaded=new Map();
 let invoked=0;
 function copy(value){
   const text=JSON.stringify(value,(_,v)=>{
     if(typeof v==="undefined"||typeof v==="function"||typeof v==="symbol"||
        typeof v==="number"&&!Number.isFinite(v)||
        v && typeof v==="object"&&!Array.isArray(v)&&![Object.prototype,null].includes(Object.getPrototypeOf(v)))
       throw Error("Use finite JSON values");
     return v;
   });
   return JSON.parse(text);
 }
 function api(p){
   if(loaded.has(p))return loaded.get(p);
   const exports=load(p);
   const view=new Proxy(exports,{get(target,key){
     const fn=target[key];
     if(typeof fn!=="function")return fn;
     return (...args)=>{invoked++;return fn(...args)};
   }});
   loaded.set(p,view);
   return view;
 }
 function mock(methods,name,index){
   if(typeof methods==="string")methods=factories.get(JSON.stringify([methods,name,index]))();
   const port=Object.create(null),history=[];
   for(const [name,fn] of Object.entries(methods)){
     if(typeof fn!=="function")throw Error("Expected mock method");
     port[name]=(...args)=>{history.push(copy([name,...args]));return fn.apply(port,args)};
   }
   traces.set(port,history);
   return port;
 }
 function calls(port){
   if(!traces.has(port))throw Error("Unknown mock");
   return copy(traces.get(port));
 }
 function check(label,run,expected){
   if(typeof label!=="string"||!label.trim())throw Error("Invalid check");
   try{
     const target=copy(expected);
     const actual=copy(typeof run==="function"?run():run);
     rows.push({label,expected:target,actual});
   }catch(e){rows.push({label,error:String(e).slice(0,240)})}
 }
 const result=new Function("load","mock","calls","check",'"use strict";\n'+source)(api,mock,calls,check);
 if(result?.then)throw Error("Async scenarios unsupported");
 return JSON.stringify({rows,invoked});
}
`;

function summarize(text: string): Report {
  if (text.length > 16384) return unknownResult("Reduce the size of the examples");
  const data: unknown = JSON.parse(text);
  if (
    !data ||
    typeof data !== "object" ||
    !("rows" in data) ||
    !Array.isArray(data.rows) ||
    !data.rows.length
  )
    return unknownResult("No checks ran");
  const checks: Check[] = [];
  for (const row of data.rows) {
    if (!row || typeof row.label !== "string") return unknownResult("Invalid check");
    const ok =
      !row.error && "actual" in row && "expected" in row && isDeepStrictEqual(row.actual, row.expected);
    checks.push({ ...row, ok });
  }
  const passed = checks.filter((c) => c.ok).length;
  if (passed === checks.length && (!("invoked" in data) || !data.invoked))
    return unknownResult("No exported function called");
  return { status: passed === checks.length ? "passed" : "failed", passed, checks };
}

export function createQuickChecks(
  cwd: string,
  read: (absolute: string) => string | undefined,
  respect: boolean,
  report: (phase: "draft" | "current", id: string, result: Report) => void,
) {
  const root = realpathSync(cwd);
  const evaluate = async (code: string, overlay?: ReadonlyMap<string, string>): Promise<Report> => {
    if (typeof code !== "string" || code.length > 16384) return unknownResult("Invalid scenario size");
    try {
      const { paths, mocks, source } = entrypoints(code);
      if (!paths.length) return unknownResult("Use load with a literal project TypeScript file");
      const sources = new Map<string, string | undefined>();
      const graph = project(paths, (p) => {
        if (sources.has(p)) return sources.get(p);
        if (
          !p.endsWith(".ts") ||
          p.endsWith(".d.ts") ||
          p.includes("\\") ||
          p.includes("\0") ||
          p.split("/").some((part) => !part || part.startsWith(".") || part === "node_modules") ||
          !allowed(root, [p], respect)
        )
          return;
        const value = overlay?.get(p) ?? read(join(root, p));
        sources.set(p, value);
        return value;
      });
      if (paths.some((p) => !graph.files.has(p)))
        return unknownResult("Missing or unavailable TypeScript entrypoint");
      if (graph.program.getSyntacticDiagnostics().length)
        return unknownResult("Syntax diagnostics in buffer");
      const definitions: string[] = [];
      for (const [key, request] of mocks) {
        const body = mockForExport(graph, request.path, request.name, request.index);
        if (!body) return unknownResult("Unsupported mock signature: " + request.name);
        definitions.push("[" + JSON.stringify(key) + ",()=>(" + body + ")]");
      }
      const factories = "\nconst factories=new Map([" + definitions.join(",") + "]);";
      const script =
        compileModules(graph) + factories + scenario + "\nrunScenario(" + JSON.stringify(source) + ")";
      const outcome = evaluateQuickJS(await quickEngine(), script);
      if (outcome.status !== "returned") return unknownResult("QuickJS " + outcome.status);
      return summarize(outcome.text);
    } catch (e) {
      return unknownResult(e instanceof Error ? e.name : "Unavailable preview");
    }
  };
  const run = async (id: string, code: string) => {
    const result = await evaluate(code);
    report("current", id, result);
    return result;
  };
  const tool: AgentTool<typeof schema, undefined> = {
    name: "repl",
    label: "QuickJS examples",
    description: checkInstructions,
    parameters: schema,
    async execute(id, { code }) {
      const result = await run(id, code);
      const text = JSON.stringify({ scope: "examples only", ...result, total: result.checks.length });
      return { content: [{ type: "text", text }], details: undefined };
    },
  };
  return {
    tool,
    run,
    async preview(id: string, code: string, files: ReadonlyMap<string, string>) {
      const result = await evaluate(code, files);
      report("draft", id, result);
      return result;
    },
  };
}
