// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";

const fence = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?$/gm;

// Fences embedded in a source comment or string are examples, not an edit.
export function hasModelFence(text: string, start: number, end: number): boolean {
  const match = text.slice(start, end).matchAll(fence).next().value;
  if (!match) return false;
  const at = start + match.index! + match[0].indexOf(match[1]!);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    if (scanner.getTokenEnd() > at) return scanner.getTokenStart() === at;
  }
  return false;
}

export function extractCode(raw: string, expressions = false): string | undefined {
  const markers = [...raw.matchAll(fence)];
  if (!markers.length) return raw;
  const [open, close] = markers;
  if (markers.length !== 2 || !open || !close || close[2]?.trim() ||
      !close[1]?.startsWith(open[1]!)) return undefined;
  const language = open[2]!.trim().toLowerCase();
  if (language && !["typescript", "ts", "javascript", "js", "tsx", "jsx"].includes(language)
      && !(expressions && ["json", "jsonc"].includes(language))) return undefined;
  const code = raw.slice(open.index! + open[0].length, close.index).replace(/^\n/, "").replace(/\r?\n$/, "");
  return code.trim() ? code : undefined;
}

function parseSource(code: string) {
  const parsed = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ESNext }, reportDiagnostics: true,
  });
  if (parsed.diagnostics?.length) return undefined;
  return ts.createSourceFile("answer.ts", code, ts.ScriptTarget.Latest, true);
}

function parseUnit(code: string) {
  const file = parseSource(code);
  return file?.statements.length === 1 ? file.statements[0] : undefined;
}

function header(fn: ts.FunctionDeclaration): string {
  const printer = ts.createPrinter({ removeComments: true });
  const head = fn.getText().slice(0, fn.body!.getStart() - fn.getStart());
  return printer.printFile(ts.createSourceFile("sig.ts", head + "{}", ts.ScriptTarget.Latest, true));
}

export function recoverBody(original: string, answer: string): string | undefined {
  const code = extractCode(answer)?.trim();
  if (!code) return undefined;
  const node = parseUnit(code);
  if (!node) return undefined;
  if (ts.isBlock(node)) return node.getText();
  const prior = parseUnit(original);
  if (!prior || !ts.isFunctionDeclaration(prior) || !prior.body ||
      !ts.isFunctionDeclaration(node) || !node.body || header(node) !== header(prior)) return undefined;
  return node.body.getText();
}

function numberedExpressions(code: string): { [slot: string]: string } | undefined {
  const source = parseSource(code);
  if (!source?.statements.length) return undefined;
  const edits: { [slot: string]: string } = {};
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) return undefined;
    const { left, operatorToken, right } = statement.expression;
    const id = left.getText();
    if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !/^[1-9]\d*$/.test(id) ||
        Object.hasOwn(edits, id)) return undefined;
    edits[id] = right.getText();
  }
  return edits;
}

function repairQuotedExpressions(code: string) {
  // Ignore well-formed templates. Only strip a redundant pair if the inside
  // is a single TS expression and the whole object then parses.
  const fixed = code.replace(/^([ \t]*"\d+"\s*:\s*)`(.+)`([ \t]*,?[ \t]*)$/gm,
    (line: string, prefix: string, inside: string, suffix: string) => {
      if (!inside.includes("`") || parseUnit("const x = `" + inside + "`")) return line;
      const parsed = parseUnit("const x = " + inside);
      if (!parsed || !ts.isVariableStatement(parsed) ||
          parsed.declarationList.declarations[0]?.initializer?.getText() !== inside) return line;
      return prefix + JSON.stringify(inside) + suffix;
    });
  return fixed === code ? undefined : parseUnit("const edits = " + fixed);
}

// Parse object syntax as data. Never evaluate the model's expressions.
export function recoverExpressions(answer: string): { [slot: string]: string } | undefined {
  const code = extractCode(answer, true)?.trim();
  if (!code) return undefined;
  if (/^[1-9]\d*\s*=/.test(code)) return numberedExpressions(code);
  const node = parseUnit("const edits = " + code) ?? repairQuotedExpressions(code);
  if (!node || !ts.isVariableStatement(node) || node.declarationList.declarations.length !== 1) return undefined;
  const init = node.declarationList.declarations[0]?.initializer;
  if (!init || !ts.isObjectLiteralExpression(init) || !init.properties.length) return undefined;
  const edits: { [slot: string]: string } = {};
  for (const prop of init.properties) {
    if (!ts.isPropertyAssignment(prop) ||
        !(ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name))) return undefined;
    const id = prop.name.text;
    if (!/^[1-9]\d*$/.test(id) || Object.hasOwn(edits, id)) return undefined;
    edits[id] = ts.isStringLiteral(prop.initializer) ? prop.initializer.text : prop.initializer.getText();
  }
  return edits;
}

export function projectEdit(before: string, start: number, length: number, raw: string): string | undefined {
  const file = ts.createSourceFile("before.ts", before, ts.ScriptTarget.Latest, true);
  const target = file.statements.find(fn => ts.isFunctionDeclaration(fn) &&
    fn.body?.getStart() === start && fn.body.end === start + length);
  return target ? recoverBody(target.getText(), raw) : extractCode(raw);
}
