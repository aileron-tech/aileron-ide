// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";
import { posix } from "node:path";

function localFunction(file: ts.SourceFile, name: string) {
  const functions = file.statements.filter(ts.isFunctionDeclaration).filter(f => f.name?.text === name);
  return functions.length === 1 ? functions[0] : undefined;
}

function throwsOnly(stmt: ts.Statement | undefined) {
  if (!stmt || !ts.isThrowStatement(stmt) || !ts.isNewExpression(stmt.expression)) return false;
  const { expression, arguments: args } = stmt.expression;
  return ts.isIdentifier(expression) && expression.text === "Error" && args?.length === 1 &&
    ts.isStringLiteral(args[0]!) && /not configured|not registered|no default/i.test(args[0]!.text);
}

// Do not catch a provider error. The only paths we can fill are a literal
// unconfigured placeholder or an empty registry with a proven read accessor.
export function fillStoreFallback(
  source: string, text: string, service: string, param: string, type: string,
  read: (path: string) => string | undefined,
) {
  const parse = (s: string) => ts.createSourceFile("draft.ts", s, ts.ScriptTarget.Latest, true);
  const file = parse(text);
  const fn = localFunction(file, service);
  const arg = fn?.parameters.at(-1);
  if (!fn?.body || !arg || arg.name.getText(file) !== param || fn.parameters.length !== 2 ||
      new RegExp("\\b" + type + "\\b").test(text)) return;
  const body = fn.body.getText(file);
  const initializer = arg.initializer;
  if (!initializer) return;
  if (ts.isCallExpression(initializer) && !initializer.arguments.length && ts.isIdentifier(initializer.expression)) {
    const helper = localFunction(file, initializer.expression.text);
    const statements = helper?.body?.statements;
    if (!helper || helper.parameters.length || helper.modifiers?.length || !statements ||
        statements.length !== 1 || !throwsOnly(statements[0])) return;
    if (!body.includes(param + ".get(") || !body.includes(param + ".set(")) return;
    return text.slice(0, initializer.getStart(file)) + "new " + type + "()" + text.slice(initializer.end);
  }

  if (!ts.isIdentifier(initializer) || initializer.text !== "undefined") return;
  const first = fn.body.statements[0];
  if (!first || !ts.isVariableStatement(first) || first.declarationList.declarations.length !== 1) return;
  const decl = first.declarationList.declarations[0]!;
  const pair = decl.initializer;
  if (!pair || !ts.isBinaryExpression(pair) || pair.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
      pair.left.getText(file) !== param || !ts.isCallExpression(pair.right) ||
      pair.right.arguments.length || !ts.isIdentifier(pair.right.expression)) return;
  const local = decl.name.getText(file);
  if (!body.includes(local + ".get(") || !body.includes(local + ".set(")) return;
  const make = pair.right.expression.text;
  const imports = file.statements.filter(ts.isImportDeclaration).filter(s =>
    s.importClause?.getText(file).replace(/\s/g,"") === "{" + make + "}");
  if (imports.length !== 1 || !ts.isStringLiteral(imports[0]!.moduleSpecifier)) return;
  const spec = imports[0]!.moduleSpecifier.text;
  if (!/^\.\/[\w-]+\.ts$/.test(spec)) return;
  const module = read(posix.join(posix.dirname(source), spec));
  if (!module) return;
  const sibling = parse(module);
  const factory = localFunction(sibling, make);
  const steps = factory?.body?.statements;
  if (!factory || factory.parameters.length || !steps || steps.length !== 3) return;
  const state = /^const (\w+) = (\w+)\.(\w+);$/.exec(steps[0]!.getText(sibling));
  const guard = steps[1]!;
  if (!state || !ts.isIfStatement(guard) || guard.elseStatement ||
      guard.expression.getText(sibling) !== state[1] + " === undefined" ||
      !ts.isBlock(guard.thenStatement) || guard.thenStatement.statements.length !== 1 ||
      !throwsOnly(guard.thenStatement.statements[0]) ||
      steps[2]!.getText(sibling) !== "return " + state[1] + "();") return;
  const getter = sibling.statements.filter(ts.isFunctionDeclaration).filter(f =>
    f.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) &&
    !f.parameters.length && f.body?.statements.length === 1 &&
    f.body.statements[0]!.getText(sibling) === "return " + state[2] + "." + state[3] + ";");
  const name = getter[0]?.name?.text;
  if (!name || getter[0]?.asteriskToken || getter[0]?.modifiers?.length !== 1 ||
      factory.asteriskToken || factory.modifiers?.length !== 1 ||
      !factory.modifiers.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ||
      getter.length !== 1 || new RegExp("\\b" + name + "\\b").test(text)) return;
  const entry = imports[0]!;
  if (entry.end >= pair.getStart(file)) return;
  const fallback = "(" + name + "() === undefined ? new " + type + "() : " + make + "())";
  return text.slice(0, entry.getStart(file)) + 'import { ' + make + ', ' + name + ' } from "' + spec + '";' +
    text.slice(entry.end, pair.right.getStart(file)) + fallback + text.slice(pair.right.end);
}
