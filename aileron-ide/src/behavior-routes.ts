// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { behaviorTree } from "./behavior-merkle.ts";

type Site = { readonly step: string; readonly callee?: string };
type Routes = {
  readonly sites: ReadonlyMap<string, readonly Site[]>;
  readonly hashes: ReadonlyMap<string, string>;
};
type Delta = {
  entry: string;
  before: number;
  after: number;
  change: "added" | "removed" | "shorter" | "longer" | "rerouted";
  removed: string[];
  added: string[];
  firstDifference: { before: string | undefined; after: string | undefined };
};

function functionName(node: ts.Node): string | undefined {
  if (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) {
    if (!node.body || !node.name) return;
    if (ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)) {
      return (node.parent.name?.text ?? "(class)") + "." + node.name.getText();
    }
    return node.name.getText();
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent))
    return node.parent.name.getText();
  if (ts.isConstructorDeclaration(node) && ts.isClassLike(node.parent))
    return (node.parent.name?.text ?? "(class)") + ".constructor";
  return;
}

function stepOf(call: ts.CallExpression | ts.NewExpression, owner: ts.Node): string {
  const markers: string[] = [];
  let child: ts.Node = call;
  for (let p = child.parent; p && child !== owner; child = p, p = p.parent) {
    if (ts.isAwaitExpression(p)) markers.unshift("await");
    if (ts.isIfStatement(p) || ts.isConditionalExpression(p)) {
      markers.unshift(
        ts.isIfStatement(p)
          ? child === p.thenStatement
            ? "then"
            : child === p.elseStatement
              ? "else"
              : "condition"
          : child === p.whenTrue
            ? "then"
            : child === p.whenFalse
              ? "else"
              : "condition",
      );
    }
    if (ts.isIterationStatement(p, false)) markers.unshift("loop");
    if (ts.isCatchClause(p)) markers.unshift("catch");
    if (ts.isFunctionLike(p)) break;
    if (
      ts.isBinaryExpression(p) &&
      child === p.right &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(p.operatorToken.kind)
    )
      markers.unshift(p.operatorToken.getText());
  }
  if (ts.isNewExpression(call)) markers.push("new");
  const names: string[] = [];
  let expr = call.expression;
  while (ts.isPropertyAccessExpression(expr)) {
    names.unshift((expr.questionDotToken ? "?." : ".") + expr.name.text);
    expr = expr.expression;
  }
  const base = ts.isIdentifier(expr)
    ? expr.text
    : expr.kind === ts.SyntaxKind.ThisKeyword
      ? "this"
      : "(dynamic)";
  return [...markers, base + names.join("")].join(" ");
}

// Resolve only in-memory sources. The compiler must not read another workspace or run a plugin.
export function routes(files: ReadonlyMap<string, string>): Routes {
  const opts: ts.CompilerOptions = {
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    types: [],
    noEmit: true,
  };
  const source = new Map(
    [...files].map(([id, text]) => ["/" + id, ts.createSourceFile("/" + id, text, opts.target!, true)]),
  );
  const host: ts.CompilerHost = {
    getSourceFile: (p) => source.get(p),
    fileExists: (p) => source.has(p),
    readFile: (p) => source.get(p)?.text,
    getDefaultLibFileName: () => "",
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
  };
  const checker = ts.createProgram([...source.keys()], opts, host).getTypeChecker();
  const ids = new Map<ts.Node, string>();
  const sites = new Map<string, Site[]>();
  const calls: { owner: ts.Node; call: ts.CallExpression | ts.NewExpression }[] = [];
  function walk(node: ts.Node, parent: ts.Node): void {
    const local = functionName(node);
    const owner = local || ts.isSourceFile(node) ? node : parent;
    if (owner === node) {
      const prefix = ts.isSourceFile(parent) ? parent.fileName.slice(1) + "#" : ids.get(parent) + "/";
      const base = prefix + (local ?? "<module>");
      let id = base;
      for (let i = 2; sites.has(id); i++) id = base + "@" + i;
      ids.set(node, id);
      sites.set(id, []);
    }
    ts.forEachChild(node, (child) => walk(child, owner));
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls.push({ owner, call: node });
  }
  for (const file of source.values()) walk(file, file);
  for (const { owner, call } of calls) {
    const declaration = checker.getResolvedSignature(call)?.declaration;
    sites
      .get(ids.get(owner)!)!
      .push({ step: stepOf(call, owner), callee: declaration && ids.get(declaration) });
  }
  const parts = [...sites].map(([id, list]) => ({
    id,
    text: JSON.stringify(list),
    edges: list.flatMap((s) => (s.callee ? [{ kind: "calls", target: s.callee }] : [])),
  }));
  return { sites, hashes: behaviorTree(parts, "call-sites").hashes };
}

// Cost unit: a reachable syntactic call site, counted once even in a cycle.
// It does not estimate runtime, retries, branch probabilities or the author's intention.
function reachable(graph: Routes, id: string): string[] {
  const seen = new Set<string>();
  const steps: string[] = [];
  const work = [id];
  while (work.length) {
    const name = work.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const site of graph.sites.get(name) ?? []) {
      steps.push(site.step + (site.callee ? " -> " + site.callee : ""));
      if (site.callee) work.push(site.callee);
    }
  }
  return steps;
}

function excess(a: readonly string[], b: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const s of b) counts.set(s, (counts.get(s) ?? 0) + 1);
  return a.filter((s) => {
    const n = counts.get(s) ?? 0;
    counts.set(s, n - 1);
    return n <= 0;
  });
}

export function compareRoutes(previous: Routes, next: Routes): Delta[] {
  const result: Delta[] = [];
  for (const entry of new Set([...previous.hashes.keys(), ...next.hashes.keys()])) {
    if (previous.hashes.get(entry) === next.hashes.get(entry)) continue;
    const a = reachable(previous, entry);
    const b = reachable(next, entry);
    if (!a.length && !b.length) continue;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    result.push({
      entry,
      before: a.length,
      after: b.length,
      change: !previous.sites.has(entry)
        ? "added"
        : !next.sites.has(entry)
          ? "removed"
          : a.length > b.length
            ? "shorter"
            : a.length < b.length
              ? "longer"
              : "rerouted",
      added: excess(b, a),
      removed: excess(a, b),
      firstDifference: { before: a[i], after: b[i] },
    });
  }
  return result;
}
