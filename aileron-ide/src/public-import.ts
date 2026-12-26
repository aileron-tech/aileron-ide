// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import ts from "typescript";
import { evaluateArchPreGate, resolveImportToRelPath, type ParsedArchRules } from "./pre-tool-gate.ts";
import type { TsEngine } from "./ts-engine.ts";

interface ImportRepair {
  readonly previous: string;
  readonly entry: string;
  readonly line: number;
  readonly content: string;
}

// Query all three paths together. Git accounts for tracked files and nested exceptions.
// A plain workspace uses an empty disposable index outside the project.
export function gitAllows(root: string, paths: readonly string[]): boolean {
  let dir = root;
  while (!existsSync(join(dir, ".git")) && dirname(dir) !== dir) dir = dirname(dir);
  const temporary = existsSync(join(dir, ".git")) ? undefined : mkdtempSync(join(tmpdir(), "e-ignore-"));
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  const options = { cwd: root, env, timeout: 5000, encoding: "utf8" } as const;
  try {
    if (temporary) {
      const init = spawnSync("git", ["init", "--bare", "--quiet", temporary], options);
      if (init.status !== 0) {
        process.stderr.write(`Cannot prepare ignore check: ${init.error?.message ?? init.stderr}\n`);
        return false;
      }
    }
    const prefix = temporary ? [`--git-dir=${temporary}`, `--work-tree=${root}`] : [];
    const result = spawnSync("git", [...prefix, "check-ignore", "-z", "--stdin"], {
      ...options, input: paths.join("\0") + "\0",
    });
    if (result.status !== 0 && result.status !== 1) {
      process.stderr.write(`Cannot check ignored paths: ${result.error?.message ?? result.stderr}\n`);
      return false;
    }
    return result.status === 1 && result.stdout.length === 0;
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

// Only an explicit forwarding barrel. A second runtime dependency could run code.
function forwardsNames(file: ts.SourceFile, entry: string, target: string, names: readonly string[]): boolean {
  const available = new Set<string>();
  for (const node of file.statements) {
    if (!ts.isExportDeclaration(node) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)
      || node.attributes || !node.exportClause || !ts.isNamedExports(node.exportClause)) return false;
    if (node.isTypeOnly) continue;
    if (resolveImportToRelPath(entry, node.moduleSpecifier.text) !== target) return false;
    for (const spec of node.exportClause.elements) {
      if (spec.isTypeOnly) continue;
      if (spec.propertyName || available.has(spec.name.text)) return false;
      available.add(spec.name.text);
    }
  }
  return names.every(name => available.has(name));
}

function checkBinding(
  engine: TsEngine, file: string, content: string, position: number,
  target: string, entry: string, root: string, names: readonly string[],
): boolean {
  return engine.withVirtualOverlay(file, content, (abs, service) => {
    const program = service.getProgram();
    const source = program?.getSourceFile(abs);
    const barrel = program?.getSourceFile(join(root, entry));
    const implementation = program?.getSourceFile(join(root, target));
    if (!program || !source || !barrel || !implementation) return false;
    if (entry !== target && !forwardsNames(barrel, entry, target, names)) return false;
    if (program.getSyntacticDiagnostics(source).length || program.getSyntacticDiagnostics(barrel).length
      || (entry !== target && program.getSemanticDiagnostics(barrel).length)) return false;
    const statement = source.statements.find(node => node.getStart(source) === position);
    if (!statement || !ts.isImportDeclaration(statement)) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return false;
    const checker = program.getTypeChecker();
    const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
    if (module?.declarations?.[0] !== barrel) return false;
    if (program.getSemanticDiagnostics(source).some(d =>
      d.start === undefined || (d.start >= position && d.start < statement.end))) return false;
    return bindings.elements.every(spec => {
      const symbol = checker.getSymbolAtLocation(spec.name);
      if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return false;
      const declared = checker.getAliasedSymbol(symbol);
      return declared.valueDeclaration?.getSourceFile() === implementation &&
        declared.name === (spec.propertyName ?? spec.name).text;
    });
  });
}

export function repairPublicImport(
  root: string, path: string, before: string | null, text: string, rules: ParsedArchRules, engine: TsEngine,
  respectGitignore = true,
): ImportRepair | null {
  if (!path.endsWith(".ts") || path.endsWith(".d.ts")) return null;
  if (evaluateArchPreGate(path, before, text, { ...rules, publicExports: [] }).tag !== "Allow") return null;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const candidates: ImportRepair[] = [];
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.attributes) continue;
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    if (!clause || clause.name || clause.isTypeOnly || !bindings || !ts.isNamedImports(bindings)
      || !bindings.elements.length || bindings.elements.some(spec => spec.isTypeOnly)) continue;
    const spec = node.moduleSpecifier;
    if (!/^\.{1,2}\/[A-Za-z0-9_./-]+\.ts$/.test(spec.text) || spec.getText(source).slice(1,-1) !== spec.text) continue;
    const target = resolveImportToRelPath(path, spec.text);
    if (!target || target.endsWith(".d.ts") || target === path || before?.includes(spec.text)) continue;
    const owners = rules.modules.filter(m => target.startsWith(m.root + "/"));
    if (owners.length !== 1) continue;
    const owner = owners[0]!;
    const policies = rules.publicExports.filter(p => p.module === owner.id);
    if (policies.length !== 1 || policies[0]!.entrypoints.length !== 1) continue;
    const entry = policies[0]!.entrypoints[0]!;
    if (!/^[A-Za-z0-9_./-]+\.ts$/.test(entry) || entry.endsWith(".d.ts") || entry.startsWith("/")) continue;
    if (entry.split("/").some(part => !part || part === "." || part === "..")) continue;
    if (!entry.startsWith(owner.root + "/") || entry === target || path === entry) continue;
    const rel = posix.relative(posix.dirname(path), entry);
    const next = rel.startsWith(".") ? rel : "./" + rel;
    const content = text.slice(0, spec.getStart(source)+1) + next + text.slice(spec.end-1);
    // Check the whole candidate, including existing specifiers that could mask a forbidden edge.
    if (evaluateArchPreGate(path, null, content, rules).tag !== "Allow") continue;
    const names = bindings.elements.map(s => (s.propertyName ?? s.name).text);
    try {
      if (respectGitignore && !gitAllows(root, [path, target, entry])) continue;
      if ([entry, target].some(p => realpathSync(join(root, p)) !== join(root, p))) continue;
      if (!checkBinding(engine, join(root, path), text, node.getStart(source), target, target, root, names)) continue;
      if (!checkBinding(engine, join(root, path), content, node.getStart(source), target, entry, root, names)) continue;
    } catch (error) {
      // The unmodified proposal still goes through enforcement.
      process.stderr.write(`Cannot verify public import in ${path}: ${String(error)}\n`);
      return null;
    }
    candidates.push({ previous: spec.text, entry: next, content,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  }
  return candidates.length === 1 ? candidates[0]! : null;
}
