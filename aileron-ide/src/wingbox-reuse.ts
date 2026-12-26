// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { posix } from "node:path";
import ts from "typescript";
import type { WingboxMemoryGraph } from "./wingbox-memory.ts";
import { isTestFilePath } from "./wingbox-impact.ts";

interface View {
  readonly graph: WingboxMemoryGraph;
  readonly read: (path: string) => string | undefined;
  readonly resolve: (from: string, specifier: string) => string | null;
  readonly allowed: (statement: string) => boolean;
}

interface Binding {
  readonly owner: string;
  readonly name: string;
  readonly local: string;
  readonly statement: string;
  readonly extension: string;
}

interface Implementation {
  readonly name: string;
  readonly body: ts.ConciseBody;
  readonly parameters: readonly ts.ParameterDeclaration[];
  readonly exported: boolean;
}

function implementations(source: ts.SourceFile): Implementation[] {
  const result: Implementation[] = [];
  for (const node of source.statements) {
    if (!ts.isFunctionDeclaration(node) && !ts.isVariableStatement(node)) continue;
    const exported =
      !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(node)) {
      if (node.body && node.name)
        result.push({ name: node.name.text, body: node.body, parameters: node.parameters, exported });
    } else {
      for (const decl of node.declarationList.declarations) {
        const fn = decl.initializer;
        if (ts.isIdentifier(decl.name) && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          result.push({ name: decl.name.text, body: fn.body, parameters: fn.parameters, exported });
        }
      }
    }
  }
  return result;
}

function calls(node: ts.Node, local: string): boolean {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === local)
    return true;
  return ts.forEachChild(node, (child) => calls(child, local) || undefined) === true;
}

const printer = ts.createPrinter({ removeComments: true });
function fingerprint(fn: Implementation): string {
  const print = (n: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, n, n.getSourceFile());
  return JSON.stringify([fn.parameters.map(print), print(fn.body)]);
}

function validPath(path: string): boolean {
  return (
    /^[\w@./-]+\.[cm]?[jt]sx?$/.test(path) &&
    !path.includes("..") &&
    !posix.isAbsolute(path) &&
    !isTestFilePath(path) &&
    !/\.d\.[cm]?ts$/.test(path)
  );
}

// Store only the dependency of a rejected new function, scoped to this editor session.
export class WingboxReuseGate {
  private readonly pending = new Map<string, Binding & { caller: string }>();

  review(
    file: string,
    before: string | null,
    after: string,
    blocked: string | undefined,
    view: View,
  ): string | undefined {
    if (!validPath(file)) return undefined;
    const source = ts.createSourceFile(file, after, ts.ScriptTarget.Latest, true);
    const functions = implementations(source);
    const cache = new Map<string, ts.SourceFile>();
    const load = (path: string) => {
      if (!validPath(path) || path === file) return undefined;
      const cached = cache.get(path);
      if (cached) return cached;
      const text = view.read(path);
      if (text === undefined) return undefined;
      const parsed = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      cache.set(path, parsed);
      return parsed;
    };
    const owners = (name: string) => new Set(view.graph.queryExportPaths(name));
    const direct = (owner: string, name: string, local: string, ext: string): Binding | undefined => {
      if (!owners(name).has(owner) || !validPath(owner)) return undefined;
      const relative = posix.relative(posix.dirname(file), owner).replace(/\.[cm]?[jt]sx?$/, ext);
      const specifier = relative.startsWith(".") ? relative : "./" + relative;
      if (view.resolve(file, specifier) !== owner) return undefined;
      const statement =
        "import { " + (name === local ? name : name + " as " + local) + " } from '" + specifier + "';";
      return view.allowed(statement) ? { name, local, owner, statement, extension: ext } : undefined;
    };
    const imports = source.statements.filter(ts.isImportDeclaration);
    if (blocked) {
      for (const node of imports) {
        const clause = node.importClause;
        const names = clause?.namedBindings;
        if (
          !names ||
          !ts.isNamedImports(names) ||
          clause?.isTypeOnly ||
          clause?.name ||
          node.attributes ||
          names.elements.length !== 1 ||
          !ts.isStringLiteral(node.moduleSpecifier)
        )
          continue;
        const binding = names.elements[0]!;
        if (binding.isTypeOnly || view.allowed(node.getText(source))) continue;
        const name = (binding.propertyName ?? binding.name).text;
        const barrel = view.resolve(file, node.moduleSpecifier.text);
        const entry = barrel && load(barrel);
        if (!entry || !barrel || barrel !== blocked) continue;
        const targets = new Set<string>();
        for (const exp of entry.statements) {
          if (
            !ts.isExportDeclaration(exp) ||
            exp.isTypeOnly ||
            !exp.moduleSpecifier ||
            !ts.isStringLiteral(exp.moduleSpecifier) ||
            !exp.exportClause ||
            !ts.isNamedExports(exp.exportClause)
          )
            continue;
          if (
            !exp.exportClause.elements.some((e) => !e.isTypeOnly && !e.propertyName && e.name.text === name)
          )
            continue;
          const owner = view.resolve(barrel, exp.moduleSpecifier.text);
          if (owner) targets.add(owner);
        }
        if (targets.size !== 1) continue;
        const owner = [...targets][0]!;
        const target = load(owner);
        if (!target || !implementations(target).some((fn) => fn.exported && fn.name === name)) continue;
        const fix = direct(owner, name, binding.name.text, posix.extname(node.moduleSpecifier.text));
        if (!fix) continue;
        const caller = functions.find((fn) => fn.exported && calls(fn.body, fix.local));
        if (before === null && caller) this.pending.set(file, { ...fix, caller: caller.name });
        return (
          "Wingbox: replace the blocked import with exactly " +
          fix.statement +
          " Keep the existing helper call. Do not reimplement it."
        );
      }
      return undefined;
    }

    const retry = this.pending.get(file);
    if (retry && before === null) {
      const caller = functions.find((fn) => fn.exported && fn.name === retry.caller);
      const owner = load(retry.owner);
      if (
        caller &&
        owner &&
        implementations(owner).some((fn) => fn.exported && fn.name === retry.name) &&
        direct(retry.owner, retry.name, retry.local, retry.extension) &&
        !imports.some((node) => {
          const names = node.importClause?.namedBindings;
          return (
            !node.importClause?.isTypeOnly &&
            names &&
            ts.isNamedImports(names) &&
            ts.isStringLiteral(node.moduleSpecifier) &&
            view.resolve(file, node.moduleSpecifier.text) === retry.owner &&
            names.elements.some(
              (e) =>
                !e.isTypeOnly &&
                (e.propertyName ?? e.name).text === retry.name &&
                calls(caller.body, e.name.text),
            )
          );
        })
      ) {
        return (
          "REUSE: " +
          retry.caller +
          " dropped the existing helper. Use " +
          retry.statement +
          " Call " +
          retry.local +
          " instead of duplicating its implementation."
        );
      }
    }
    this.pending.delete(file);
    // Compare new or modified implementations only. A matching name alone is not a clone.
    if (!functions.some((fn) => ts.isBlock(fn.body) && fn.body.statements.length >= 2)) return undefined;
    const siblings = new Set<string>();
    const index = view.resolve(file, "./index");
    const entry = index && load(index);
    if (entry && index) {
      for (const exp of entry.statements) {
        if (
          !ts.isExportDeclaration(exp) ||
          exp.isTypeOnly ||
          !exp.moduleSpecifier ||
          !ts.isStringLiteral(exp.moduleSpecifier) ||
          !exp.exportClause ||
          !ts.isNamedExports(exp.exportClause)
        )
          continue;
        const path = view.resolve(index, exp.moduleSpecifier.text);
        if (path && posix.dirname(path) === posix.dirname(file) && view.graph.hasFile(path))
          siblings.add(path);
      }
    }
    const previous = before
      ? implementations(ts.createSourceFile(file, before, ts.ScriptTarget.Latest, true))
      : [];
    for (const fn of functions) {
      if (!ts.isBlock(fn.body) || fn.body.statements.length < 2) continue;
      const paths = owners(fn.name);
      for (const sibling of siblings) paths.add(sibling);
      const key = fingerprint(fn);
      if (previous.some((old) => old.name === fn.name && fingerprint(old) === key)) continue;
      for (const path of paths) {
        const candidate = load(path);
        if (!candidate) continue;
        const match = implementations(candidate).find(
          (other) =>
            other.exported && (other.name === fn.name || siblings.has(path)) && fingerprint(other) === key,
        );
        if (!match) continue;
        const fix = direct(path, match.name, fn.name, "");
        if (fix) return "DUP001: " + fn.name + " duplicates " + path + ". Reuse it with " + fix.statement;
      }
    }
    return undefined;
  }
}
