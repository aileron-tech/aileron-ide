// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { argument } from "./interface-mock.ts";
import ts from "typescript";
import { posix } from "node:path";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";

export interface Probe {
  readonly path: string;
  readonly name: string;
  readonly status: "returned" | "threw" | "unsupported" | "timeout";
  readonly calls: readonly string[];
  readonly value?: unknown;
  readonly omitted?: number;
}

let engine: Promise<QuickJSWASMModule> | undefined;

// No compiler host access to disk, ambient packages or installed declarations.
export function project(roots: readonly string[], lookup: (p: string) => string | undefined) {
  const files = new Map<string, ts.SourceFile>();
  const edges = new Map<string, Map<string, string>>();
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    noLib: true,
    types: [],
    strict: true,
    allowImportingTsExtensions: true,
    noEmit: true,
  };
  let bytes = 0;
  const host: ts.CompilerHost = {
    getCurrentDirectory: () => "",
    getCanonicalFileName: (p) => p,
    getDefaultLibFileName: () => "",
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
    fileExists: (p) => files.has(p),
    readFile: (p) => files.get(p)?.text,
    getSourceFile(p) {
      if (files.has(p)) return files.get(p);
      if (!p.endsWith(".ts")) return;
      const source = lookup(p);
      if (source === undefined) return;
      bytes += Buffer.byteLength(source);
      if (bytes > 1024 * 1024 || files.size >= 64) throw new RangeError("preview import closure");
      const file = ts.createSourceFile(p, source, options.target!, true);
      files.set(p, file);
      return file;
    },
    resolveModuleNames(names, parent) {
      const links = edges.get(parent) ?? new Map<string, string>();
      edges.set(parent, links);
      return names.map((name) => {
        if (!/^\.{1,2}\//.test(name)) return;
        const base = posix.join(posix.dirname(parent), name);
        if (base.startsWith("../") || base.startsWith("/")) return;
        const path = (base.endsWith(".ts") ? [base] : [base + ".ts", base + "/index.ts"]).find(
          (p) => lookup(p) !== undefined,
        );
        if (!path) return;
        links.set(name, path);
        return { resolvedFileName: path, extension: ts.Extension.Ts };
      });
    },
  };
  const program = ts.createProgram([...roots], options, host);
  return { files, edges, program, checker: program.getTypeChecker() };
}

function guardSamples(files: Iterable<ts.SourceFile>) {
  const samples = new Set(['"example"']);
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "startsWith" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      samples.add(JSON.stringify(node.arguments[0].text + "example"));
    }
    ts.forEachChild(node, visit);
  }
  for (const file of files) visit(file);
  return samples;
}

export function quickEngine() {
  return (engine ??= newQuickJSWASMModuleFromVariant(variant));
}

export function evaluateQuickJS(q: QuickJSWASMModule, code: string) {
  const vm = q.newContext();
  let expired = false;
  try {
    vm.runtime.setMemoryLimit(16 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    const end = performance.now() + 50;
    vm.runtime.setInterruptHandler(() => (expired = performance.now() > end));
    const result = vm.evalCode(code);
    if (result.error) {
      result.error.dispose();
      return { status: expired ? "timeout" : "threw" } as const;
    }
    const text = result.value.consume((v) => vm.getString(v));
    return { status: "returned", text } as const;
  } finally {
    vm.dispose();
  }
}

function execute(q: QuickJSWASMModule, code: string, path: string, name: string): Probe {
  const result = evaluateQuickJS(q, code);
  if (result.status !== "returned") return { path, name, status: result.status, calls: [] };
  const { text } = result;
  const data: unknown = JSON.parse(text);
  if (
    data &&
    typeof data === "object" &&
    "calls" in data &&
    Array.isArray(data.calls) &&
    data.calls.every((x) => typeof x === "string")
  ) {
    return {
      path,
      name,
      status: "failed" in data ? "threw" : "returned",
      calls: data.calls,
      value: "value" in data ? data.value : undefined,
    };
  }
  return { path, name, status: "unsupported", calls: [] };
}

export function compileModules({ files, edges }: ReturnType<typeof project>): string {
  const js = new Map<string, string>();
  for (const [path, file] of files) {
    js.set(
      path,
      ts.transpileModule(file.text, {
        fileName: path,
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
      }).outputText,
    );
  }
  // The require implementation lives entirely inside QuickJS. Only static relative imports resolve.
  const modules = JSON.stringify(Object.fromEntries(js));
  const links = JSON.stringify(
    Object.fromEntries([...edges].map(([p, map]) => [p, Object.fromEntries(map)])),
  );
  return `"use strict";const modules=${modules},edges=${links},cache=Object.create(null),log=[];
 function load(p){
  if(!p || !Object.hasOwn(modules,p))throw Error("unsupported module");
  if(cache[p])return cache[p];
  const exports=cache[p]=Object.create(null);
  const evaluate=new Function("exports","require",modules[p]);
  evaluate(exports,s=>load(edges[p]?.[s]));
  return exports;
 }`;
}

// Observe the concrete store on a disposable copy. Each entry starts in a fresh VM.
export async function probeStore(
  source: string,
  type: string,
  routes: readonly { path: string; name: string }[],
  lookup: (p: string) => string | undefined,
): Promise<Probe[]> {
  const graph = project(
    routes.map((r) => r.path),
    (p) => {
      const text = lookup(p);
      if (p !== source || !text) return text;
      const start = text.indexOf("export class " + type + " implements ");
      if (start < 0) return text;
      const instrumented = text
        .slice(start)
        .replace(/\{/, (m) => m + '\n constructor(){globalThis.__calls.push("' + type + '.new")}\n')
        .replace(
          /\b(get|set)\([^{}]+\)\s*:[^{}]+\{/g,
          (m, method) => m + ' globalThis.__calls.push("' + type + "." + method + '");',
        );
      return text.slice(0, start) + instrumented;
    },
  );
  const js = compileModules(graph) + ";globalThis.__calls=log;";
  const sample = [...guardSamples(graph.files.values())].at(-1)!;
  const vm = await quickEngine();
  return routes.map(({ path, name }) =>
    execute(
      vm,
      js +
        "load(" +
        JSON.stringify(path) +
        ")[" +
        JSON.stringify(name) +
        "](" +
        sample +
        ");JSON.stringify({calls:log})",
      path,
      name,
    ),
  );
}

export async function probeFunctions(
  roots: readonly string[],
  originals: ReadonlyMap<string, string>,
  lookup: (p: string) => string | undefined,
  entrypoints: ReadonlyMap<string, string> = new Map(),
): Promise<Probe[]> {
  const graph = project([...roots, ...entrypoints.values()], lookup);
  const { files, checker } = graph;
  const samples = guardSamples(files.values());
  const base = compileModules(graph);
  const cases: Probe[] = [];
  const q = await quickEngine();
  const end = performance.now() + 250;
  for (const path of roots) {
    const file = files.get(path);
    if (!file) continue;
    for (const fn of file.statements) {
      if (
        !ts.isFunctionDeclaration(fn) ||
        !fn.name ||
        !fn.body ||
        !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
        originals.get(path)?.includes(fn.getText(file))
      )
        continue;
      const name = fn.name.text;
      const variants = new Map<string, number>();
      if (
        !fn.modifiers.some(
          (m) => m.kind === ts.SyntaxKind.AsyncKeyword || m.kind === ts.SyntaxKind.DefaultKeyword,
        ) &&
        !fn.asteriskToken
      ) {
        for (const present of [false, true]) {
          const args = fn.parameters.map((param) =>
            argument(checker, checker.getTypeAtLocation(param), present),
          );
          for (let count = args.length; count >= 0; count--) {
            const next = fn.parameters[count];
            if (next && !next.questionToken && !next.initializer) break;
            const prefix = args.slice(0, count);
            if (!prefix.every((a) => a !== undefined)) continue;
            for (const sample of samples) {
              const call = prefix
                .map((a, i) =>
                  a === '"example"' &&
                  checker.getTypeAtLocation(fn.parameters[i]!).flags & ts.TypeFlags.String
                    ? sample
                    : a,
                )
                .join(",");
              variants.set(call, args.length - count);
            }
          }
        }
      }
      if (!variants.size) cases.push({ path, name, status: "unsupported", calls: [] });
      for (const [args, omitted] of variants) {
        if (performance.now() > end) return [...cases, { path, name, status: "timeout", calls: [] }];
        const invocation = `(()=>{
      let fn;
      try {fn=load(${JSON.stringify(entrypoints.get(path) ?? path)})[${JSON.stringify(name)}]} catch {return "null"}
      try {
        const value=fn(${args});
        if(value && typeof value.then==="function")return "null";
        return JSON.stringify({value,calls:log});
      } catch {return JSON.stringify({failed:true,calls:log})}
    })()`;
        const probe = execute(q, base + ";\n" + invocation, path, name);
        cases.push(omitted ? { ...probe, omitted } : probe);
      }
    }
  }
  return cases;
}
