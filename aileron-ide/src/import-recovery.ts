// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { realpathSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { evaluateArchPreGate, type ParsedArchRules } from "./pre-tool-gate.ts";
import { gitAllows } from "./public-import.ts";
import type { TsEngine } from "./ts-engine.ts";

interface Correction {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly target: string;
  readonly code: "TS2307" | "type_export";
  readonly summary: string;
}

function previousTypes(path: string, before: string): Set<string> {
  const keys = new Set<string>();
  const file = ts.createSourceFile(path, before, ts.ScriptTarget.Latest, true);
  for (const node of file.statements) {
    if (!ts.isExportDeclaration(node) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)
      || !node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
    for (const item of node.exportClause.elements) {
      if (node.isTypeOnly || item.isTypeOnly) keys.add(JSON.stringify([node.moduleSpecifier.text,
        item.propertyName?.text, item.name.text]));
    }
  }
  return keys;
}

function publicEntry(path: string, spec: string, rules: ParsedArchRules): string | undefined {
  const suffix = spec.replace(/^(?:\.\.?\/)+/, "");
  if (!suffix.includes("/") || suffix.split("/").some(part => !part || part === "." || part === "..")) return;
  const matches = rules.publicExports.filter(p => p.entrypoints.some(entry =>
    entry === suffix || entry.endsWith("/" + suffix)));
  const policy = matches[0];
  if (!policy || matches.length !== 1 || policy.entrypoints.length !== 1) return;
  const entry = policy.entrypoints[0]!;
  if (entry === path || !/^[A-Za-z0-9_./-]+\.ts$/.test(entry) || entry.endsWith(".d.ts") ||
    entry.split("/").some(part => !part || part === "." || part === "..")) return;
  const owners = rules.modules.filter(m => entry.startsWith(m.root + "/"));
  if (owners.length !== 1 || owners[0]!.id !== policy.module) return;
  return entry;
}

export function recoverNamedBindings(
  root: string, path: string, before: string | null, text: string, rules: ParsedArchRules,
  engine: TsEngine, respectGitignore = true, initialSource?: string | null,
) {
  if (!path.endsWith(".ts") || path.endsWith(".d.ts") || !/\bfrom\s*["']/.test(text)) return null;
  const abs = join(root,path);
  const old = previousTypes(path,before ?? "");
  // A multi-edit rewrite can drop a marker before an unrelated error is resolved.
  if (initialSource && initialSource !== before) {
    for (const key of previousTypes(path,initialSource)) old.add(key);
  }
  const edits = engine.withVirtualOverlay(abs,text,(name,ls) => {
    const program = ls.getProgram();
    const source = program?.getSourceFile(name);
    if (!program || !source) return [];
    const checker = program.getTypeChecker();
    const result: Correction[] = [];
    for (const node of source.statements) {
      if ((!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) || node.attributes) continue;
      const module = node.moduleSpecifier;
      if (!module || !ts.isStringLiteral(module) || !/^\.{1,2}\/[A-Za-z0-9_./-]+\.ts$/.test(module.text)
        || module.getText(source).slice(1,-1) !== module.text) continue;
      const clause = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      if (!clause || !(ts.isNamedImports(clause) || ts.isNamedExports(clause)) || !clause.elements.length) continue;
      if (ts.isImportDeclaration(node) && node.importClause?.name) continue;
      const moduleSymbol = checker.getSymbolAtLocation(module);
      if (!moduleSymbol) {
        const target = publicEntry(path,module.text,rules);
        if (!target || before?.includes(module.text) || !ls.getSemanticDiagnostics(name).some(d =>
          d.code === 2307 && d.start === module.getStart(source))) continue;
        const rel = posix.relative(posix.dirname(path),target);
        const replacement = rel.startsWith(".") ? rel : "./" + rel;
        result.push({start:module.getStart(source)+1,end:module.end-1,replacement,target,code:"TS2307",
          summary:`Replaced unresolved ${module.text} with ${replacement} from the unique public entrypoint`});
        continue;
      }
      if (!ts.isExportDeclaration(node) || node.isTypeOnly) continue;
      const target = posix.normalize(posix.join(posix.dirname(path),module.text));
      if (target.startsWith("../") || moduleSymbol.declarations?.[0] !== program.getSourceFile(join(root,target))) continue;
      for (const spec of clause.elements) {
        if (spec.isTypeOnly || !old.has(JSON.stringify([module.text,spec.propertyName?.text,spec.name.text]))) continue;
        const alias = checker.getSymbolAtLocation(spec.name);
        if (!alias || !(alias.flags & ts.SymbolFlags.Alias)) continue;
        const symbol = checker.getAliasedSymbol(alias);
        if (!(symbol.flags & ts.SymbolFlags.Type) || symbol.flags & ts.SymbolFlags.Value ||
          !symbol.declarations?.every(d => d.getSourceFile().fileName === join(root,target))) continue;
        const start = spec.getStart(source);
        result.push({start,end:start,replacement:"type ",target,code:"type_export",
          summary:`Restored type-only export ${spec.name.text} because it has no runtime value`});
      }
    }
    return result;
  });
  if (!edits.length) return null;
  const paths = [path,...edits.map(e=>e.target)];
  try {
    if (respectGitignore && !gitAllows(root,paths)) return null;
    if (paths.some(p=>realpathSync(join(root,p)) !== join(root,p))) return null;
  } catch (error) {
    process.stderr.write(`Cannot verify binding paths in ${path}: ${String(error)}\n`);
    return null;
  }
  const content = edits.reduceRight((s,e)=>s.slice(0,e.start)+e.replacement+s.slice(e.end),text);
  if (evaluateArchPreGate(path,null,content,rules).tag !== "Allow") return null;
  const valid = engine.withVirtualOverlay(abs,content,(name,ls)=>{
    const program = ls.getProgram();
    const file = program?.getSourceFile(name);
    if (!program || !file || ls.getSyntacticDiagnostics(name).length || ls.getSemanticDiagnostics(name).length) return false;
    const checker = program.getTypeChecker();
    let offset = 0;
    for (const edit of edits) {
      const start = edit.start + offset;
      offset += edit.replacement.length - (edit.end-edit.start);
      if (edit.code !== "TS2307") continue;
      const node = file.statements.find(n=>n.getStart(file) <= start && start < n.end);
      if (!node || !(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier) return false;
      const entry = program.getSourceFile(join(root,edit.target));
      if (!entry || checker.getSymbolAtLocation(node.moduleSpecifier)?.declarations?.[0] !== entry ||
        program.getSyntacticDiagnostics(entry).length || program.getSemanticDiagnostics(entry).length) return false;
    }
    return true;
  });
  if (!valid) return null;
  return {content,fixes:edits.map(e=>({category:"public_import" as const,code:e.code,
    line:text.slice(0,e.start).split("\n").length,summary:e.summary}))};
}
