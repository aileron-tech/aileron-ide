// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename, dirname, relative } from "node:path";
import ts from "typescript";
import { isValidTsIdentifier } from "./ts-refactor.ts";

const unsafe = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void;

function localValue(name: string, target: ts.Type, at: ts.Node, checker: ts.TypeChecker): boolean {
  const symbol = checker.resolveName(name, at, ts.SymbolFlags.Value, false);
  const decl = symbol?.valueDeclaration;
  if (
    !symbol ||
    !decl ||
    decl.getSourceFile() !== at.getSourceFile() ||
    decl.end >= at.getStart() ||
    !(ts.isParameter(decl) || ts.isVariableDeclaration(decl))
  )
    return false;
  const actual = checker.getTypeOfSymbolAtLocation(symbol, at);
  return !((actual.flags | target.flags) & unsafe) && checker.isTypeAssignableTo(actual, target);
}

function argumentsFor(fn: ts.Signature, at: ts.Node, checker: ts.TypeChecker) {
  const names: string[] = [];
  for (const param of fn.parameters) {
    const decl = param.valueDeclaration;
    if (!decl || !ts.isParameter(decl) || !ts.isIdentifier(decl.name) || decl.dotDotDotToken) return;
    if (decl.questionToken || decl.initializer) break;
    if (!localValue(param.name, checker.getTypeOfSymbolAtLocation(param, decl), at, checker)) return;
    names.push(param.name);
  }
  return names.join(", ");
}

// The caller commits this candidate only after a fresh compiler pass.
export function fillHole(id: ts.Identifier, checker: ts.TypeChecker): string | undefined {
  const node = id.parent;
  if (ts.isCallExpression(node) && node.arguments.length === 1 && node.arguments[0] === id) {
    const signatures = checker.getTypeAtLocation(node.expression).getCallSignatures();
    if (signatures.length === 1) return argumentsFor(signatures[0]!, id, checker);
  }
  if (ts.isTypeReferenceNode(node) && ts.isVariableDeclaration(node.parent) && node.parent.initializer) {
    const type = checker.getTypeAtLocation(node.parent.initializer);
    if (type.flags & unsafe) return;
    const text = checker.typeToString(type, node, ts.TypeFormatFlags.NoTruncation);
    if (type.flags & ts.TypeFlags.Object && !/\b(any|unknown|never|import|__type)\b/.test(text)) return text;
  }
  const block = ts.isExpressionStatement(node) && ts.isBlock(node.parent) ? node.parent : undefined;
  const fn = block?.parent;
  const statement = fn && ts.isFunctionDeclaration(fn) && fn.type && block?.statements.length === 1;
  if (!statement && !ts.isReturnStatement(node)) return;
  const type = statement ? checker.getTypeFromTypeNode(fn.type!) : checker.getContextualType(id);
  if (
    !type ||
    !(type.flags & ts.TypeFlags.Object) ||
    type.isUnionOrIntersection() ||
    type.getCallSignatures().length ||
    type.getConstructSignatures().length ||
    type.getStringIndexType()
  )
    return;
  const fields: string[] = [];
  for (const p of type.getProperties()) {
    if (p.flags & ts.SymbolFlags.Optional) continue;
    if (
      !p.declarations?.every(ts.isPropertySignature) ||
      !isValidTsIdentifier(p.name) ||
      !localValue(p.name, checker.getTypeOfSymbolAtLocation(p, id), id, checker)
    )
      return;
    fields.push(p.name);
  }
  if (!fields.length) return;
  const value = "{ " + fields.join(", ") + " }";
  return statement ? "return " + value + (node.getText().endsWith(";") ? "" : ";") : value;
}

function callsOn(param: ts.ParameterDeclaration, body: ts.Block, checker: ts.TypeChecker) {
  const symbol = checker.getSymbolAtLocation(param.name);
  const calls = new Map<string, number>();
  let valid = true;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      checker.getSymbolAtLocation(node.expression.expression) === symbol
    ) {
      const name = node.expression.name.text;
      if (calls.has(name) && calls.get(name) !== node.arguments.length) valid = false;
      calls.set(name, node.arguments.length);
    }
    ts.forEachChild(node, visit);
  };
  if (symbol) visit(body);
  return valid && calls.size ? calls : undefined;
}

function matches(type: ts.Type, calls: ReadonlyMap<string, number>, at: ts.Node, checker: ts.TypeChecker) {
  if (type.getProperties().length !== calls.size || type.getStringIndexType() || type.getNumberIndexType())
    return false;
  return type.getProperties().every((p) => {
    const signatures = checker.getTypeOfSymbolAtLocation(p, at).getCallSignatures();
    return signatures.length === 1 && calls.get(p.name) === signatures[0]!.parameters.length;
  });
}

function upper(name: string) {
  return name[0]!.toUpperCase() + name.slice(1);
}

export function* contracts(root: string, file: ts.SourceFile, program: ts.Program, before: string) {
  const checker = program.getTypeChecker();
  for (const fn of file.statements) {
    if (
      !ts.isFunctionDeclaration(fn) ||
      !fn.name ||
      !fn.body ||
      fn.typeParameters ||
      before.includes(fn.getText(file))
    )
      continue;
    for (const param of fn.parameters) {
      if (!ts.isIdentifier(param.name)) continue;
      const annotation = param.type;
      const inline = annotation && ts.isTypeLiteralNode(annotation);
      if (annotation && !inline && annotation.getText(file) !== "___") continue;
      if (!annotation && param.initializer) continue;
      if (
        inline &&
        !annotation.members.every(
          (m) =>
            ts.isMethodSignature(m) || (ts.isPropertySignature(m) && m.type && ts.isFunctionTypeNode(m.type)),
        )
      )
        continue;
      const calls = callsOn(param, fn.body, checker);
      if (!calls) continue;
      const original = inline ? checker.getTypeFromTypeNode(annotation) : undefined;
      if (original && !matches(original, calls, param, checker)) continue;
      const candidates: ts.InterfaceDeclaration[] = [];
      for (const src of program.getSourceFiles()) {
        if (src.isDeclarationFile || dirname(src.fileName) !== dirname(file.fileName)) continue;
        for (const decl of src.statements) {
          if (!ts.isInterfaceDeclaration(decl) || decl.typeParameters || decl.heritageClauses) continue;
          if (src !== file && !decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
          if (decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
          const type = checker.getTypeAtLocation(decl.name);
          if (!matches(type, calls, param, checker)) continue;
          if (
            original &&
            !(checker.isTypeAssignableTo(original, type) && checker.isTypeAssignableTo(type, original))
          )
            continue;
          candidates.push(decl);
        }
      }
      if (candidates.length > 1) continue;
      const decl = candidates[0];
      let name: string,
        header = "";
      const paths: string[] = [];
      if (decl) {
        const src = decl.getSourceFile();
        name = decl.name.text;
        const existing = checker.resolveName(name, param, ts.SymbolFlags.Type, false);
        if (existing) {
          const binding =
            existing.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(existing) : existing;
          if (binding !== checker.getSymbolAtLocation(decl.name)) continue;
        } else if (src !== file) {
          if (!/^[\w.-]+\.ts$/.test(basename(src.fileName)) || program.getSemanticDiagnostics(src).length)
            continue;
          const spec =
            "./" +
            basename(src.fileName, program.getCompilerOptions().allowImportingTsExtensions ? "" : ".ts");
          header = "import type { " + name + ' } from "' + spec + '";\n';
        }
        paths.push(relative(root, src.fileName));
      } else {
        if (
          !inline ||
          !annotation ||
          file.text.startsWith("#!") ||
          fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
        )
          continue;
        name = upper(fn.name.text) + upper(param.name.text);
        if (
          !isValidTsIdentifier(name) ||
          checker.resolveName(name, param, ts.SymbolFlags.Type | ts.SymbolFlags.Value, false)
        )
          continue;
        header = "interface " + name + " " + annotation.getText(file) + "\n\n";
      }
      if (
        header &&
        (file.text.startsWith("#!") ||
          file.statements.some((s) => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)))
      )
        continue;
      const start = annotation?.getStart(file) ?? param.questionToken?.end ?? param.name.end;
      const next =
        header +
        file.text.slice(0, start) +
        (annotation ? "" : ": ") +
        name +
        file.text.slice(annotation?.end ?? start);
      yield {
        start: 0,
        end: file.text.length,
        text: next,
        paths,
        code: "TYPE_CONTRACT",
        summary:
          (inline ? "Extracted " : "Inferred ") +
          name +
          " for " +
          param.name.text +
          " from " +
          [...calls.keys()].join(", "),
      };
    }
  }
}
