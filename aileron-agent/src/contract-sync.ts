// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import ts from "typescript";

type Patch = { readonly path: string; readonly oldText: string; readonly newText: string };
const parse = (text: string) => ts.createSourceFile("buffer.ts", text, ts.ScriptTarget.Latest, true);

function bindings(stmt: ts.Statement) {
  if (
    ts.isFunctionDeclaration(stmt) &&
    stmt.body &&
    stmt.name &&
    stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
    !stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
  ) {
    return [{ key: "function:" + stmt.name.text, name: stmt.name.text }];
  }
  if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) return [];
  if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.attributes) return [];
  const module = stmt.moduleSpecifier.text;
  const importing = ts.isImportDeclaration(stmt);
  const clause = importing ? stmt.importClause?.namedBindings : stmt.exportClause;
  if (!clause || !(ts.isNamedImports(clause) || ts.isNamedExports(clause))) return [];
  const type = importing ? stmt.importClause?.isTypeOnly : stmt.isTypeOnly;
  return clause.elements.map((spec) => ({
    key: JSON.stringify([
      importing,
      module,
      type || spec.isTypeOnly,
      spec.propertyName?.text,
      spec.name.text,
    ]),
    name: spec.name.text,
  }));
}

function generated(patch: Patch) {
  const original = patch.oldText.trimEnd();
  const start = patch.newText.indexOf(original);
  if (!original || start < 0 || start !== patch.newText.lastIndexOf(original)) return [];
  return parse(patch.newText).statements.filter(
    (s) => s.end <= start || s.getStart() >= start + original.length,
  );
}

export function describeContract(patch: Patch): string {
  if (!patch.path.endsWith(".ts")) return patch.path;
  const names = generated(patch).flatMap((stmt) =>
    ts.isImportDeclaration(stmt) ? [] : bindings(stmt).map((x) => x.name),
  );
  return names.length ? patch.path + " (" + names.join(", ") + ")" : patch.path;
}

// An agent can replace an import while retaining the unchanged function using it.
// Only retain bindings backed by that exact original declaration and a surviving use.
function retainedImports(original: string, proposal: ts.SourceFile) {
  const before = parse(original).statements;
  const names = new Set(proposal.statements.flatMap((s) => bindings(s).map((b) => b.name)));
  const referenced = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) referenced.add(n.text);
    ts.forEachChild(n, visit);
  };
  for (const s of before) {
    if (ts.isFunctionDeclaration(s) && proposal.statements.some((other) => other.getText() === s.getText()))
      visit(s);
  }
  const imports: string[] = [];
  for (const s of before) {
    if (
      !ts.isImportDeclaration(s) ||
      s.attributes ||
      !s.importClause ||
      !ts.isStringLiteral(s.moduleSpecifier)
    )
      continue;
    const clause = s.importClause.namedBindings;
    if (!clause || !ts.isNamedImports(clause)) continue;
    const missing = clause.elements.filter((e) => referenced.has(e.name.text) && !names.has(e.name.text));
    if (missing.length)
      imports.push(
        "import " +
          (s.importClause.isTypeOnly ? "type " : "") +
          "{ " +
          missing.map((e) => e.getText()).join(", ") +
          " } from " +
          s.moduleSpecifier.getText() +
          ";\n",
      );
  }
  return imports.join("");
}

// Three-way merge for a stale edit. Only IDE-authored declarations can be removed.
export function reconcileContractEdit(patch: Patch, current: string | undefined, args: unknown) {
  if (
    !patch.path.endsWith(".ts") ||
    current !== patch.newText ||
    !args ||
    typeof args !== "object" ||
    !("oldText" in args) ||
    !("newText" in args) ||
    typeof args.oldText !== "string" ||
    typeof args.newText !== "string"
  )
    return;
  const { oldText, newText } = args;
  const start = current.indexOf(oldText);
  if (
    !oldText ||
    oldText === newText ||
    !patch.oldText.includes(oldText) ||
    start < 0 ||
    start !== current.lastIndexOf(oldText)
  )
    return;
  const supplied = new Set(
    parse(newText)
      .statements.flatMap(bindings)
      .map((b) => b.key),
  );
  const repeated = generated(patch).filter((stmt) => {
    const entries = bindings(stmt);
    return entries.length > 0 && entries.every((e) => supplied.has(e.key));
  });
  if (!repeated.length) return;
  const raw = current.slice(0, start) + newText + current.slice(start + oldText.length);
  let content = raw;
  for (const stmt of repeated.reverse()) {
    const offset = stmt.getStart() >= start + oldText.length ? newText.length - oldText.length : 0;
    content = content.slice(0, stmt.getStart() + offset) + content.slice(stmt.end + offset);
  }
  if (repeated.some(ts.isImportDeclaration))
    content = retainedImports(patch.oldText, parse(content)) + content;
  return { raw, content };
}
