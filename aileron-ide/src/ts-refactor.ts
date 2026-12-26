// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative } from "node:path";
import ts from "typescript";
import {
  compactDeclarationText,
  extractDeclarationAtPosition,
  findInnermostNodeAtPosition,
  isImportTargetAllowedByArch,
  loadWorkspaceArchRules,
} from "./enrich.ts";
import {
  evaluateArchPreGate,
  isProtectedWingboxPolicyPath,
  loadArchPreGateContext,
  type ParsedArchRules,
} from "./pre-tool-gate.ts";
import { Err, Ok, type Result } from "./result.ts";
import type { TsEngine } from "./ts-engine.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

export { isImportTargetAllowedByArch, loadWorkspaceArchRules } from "./enrich.ts";

// ---------- Public ADTs ----------

export interface TextSpanEdit {
  readonly start: number;
  readonly length: number;
  readonly newText: string;
}

export interface FileTextEdit {
  readonly relPath: string;
  readonly edits: readonly TextSpanEdit[];
}

export type RefactorAction = "rename" | "implement" | "quick_fix" | "reexport";

export interface RefactorPlan {
  readonly action: RefactorAction;
  readonly description: string;
  readonly files: readonly FileTextEdit[];
  readonly summary: string;
  readonly diagnosticCode?: number;
  readonly fixName?: string;
}

export interface WorkspaceSymbolItem {
  readonly name: string;
  readonly kind: string;
  readonly relPath: string;
  readonly line: number;
  readonly column: number;
  readonly containerName: string;
  readonly signature?: string;
}

export interface SymbolUsageItem {
  readonly relPath: string;
  readonly line: number;
  readonly column: number;
  readonly endColumn: number;
  readonly isDefinition: boolean;
  readonly lineText: string;
}

export interface SmartCompletionItem {
  readonly name: string;
  readonly kind: string;
  readonly typeText: string;
  readonly source?: string;
  readonly isTypeMatch: boolean;
  readonly archAllowed: boolean;
}

export type SymbolOrPosition =
  | string
  | { readonly line: number; readonly column: number }
  | { readonly symbol: string; readonly line?: number };

export type SymbolOrLine =
  | string
  | number
  | { readonly symbol?: string; readonly line?: number };

export interface QuickFixOptions {
  readonly line?: number;
  readonly codes?: readonly number[];
  readonly archRules?: ParsedArchRules;
}

export type RefactorError =
  | { readonly kind: "InvalidIdentifier"; readonly name: string; readonly message: string }
  | { readonly kind: "InvalidSpan"; readonly message: string }
  | { readonly kind: "OverlappingEdits"; readonly message: string }
  | { readonly kind: "FileNotFound"; readonly relPath: string; readonly message: string }
  | { readonly kind: "SymbolNotFound"; readonly message: string }
  | { readonly kind: "NotRenameable"; readonly message: string }
  | {
      readonly kind: "AmbiguousSymbol";
      readonly message: string;
      readonly candidates?: readonly string[];
    }
  | { readonly kind: "NoApplicableFix"; readonly message: string }
  | { readonly kind: "ArchBlocked"; readonly message: string }
  | { readonly kind: "ProtectedPath"; readonly relPath: string; readonly message: string }
  | { readonly kind: "UnsupportedLanguage"; readonly relPath: string; readonly message: string }
  | { readonly kind: "LspUnavailable"; readonly language: string; readonly message: string }
  | { readonly kind: "ExternalToolError"; readonly message: string }
  | { readonly kind: "IoError"; readonly message: string };

// ---------- Constants ----------

const TS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
]);

const DEFAULT_QUICK_FIX_CODES: readonly number[] = [
  2420,
  2515,
  2739,
  2741,
  2304,
  2552,
  1308,
  2705,
  2551,
] as const;

const ALLOWED_QUICK_FIX_NAMES: ReadonlySet<string> = new Set([
  "fixClassIncorrectlyImplementsInterface",
  "fixClassDoesntImplementInheritedAbstractMember",
  "fixMissingProperties",
  "fixMissingAttributes",
  "import",
  "fixAwaitInSyncFunction",
  "addMissingAsync",
  "fixReturnTypeInAsyncFunction",
  "spelling",
  "fixSpelling",
]);

const IMPLEMENT_FIX_NAMES: ReadonlySet<string> = new Set([
  "fixClassIncorrectlyImplementsInterface",
  "fixClassDoesntImplementInheritedAbstractMember",
]);

const COMPLETION_PROTOTYPE_NOISE: ReadonlySet<string> = new Set([
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const DEFAULT_FORMAT_SETTINGS: ts.FormatCodeSettings = {
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  newLineCharacter: "\n",
  insertSpaceAfterCommaDelimiter: true,
  insertSpaceAfterSemicolonInForStatements: true,
  insertSpaceBeforeAndAfterBinaryOperators: true,
  insertSpaceAfterKeywordsInControlFlowStatements: true,
  insertSpaceAfterFunctionKeywordForAnonymousFunctions: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
  placeOpenBraceOnNewLineForFunctions: false,
  placeOpenBraceOnNewLineForControlBlocks: false,
};

const DEFAULT_USER_PREFERENCES: ts.UserPreferences = {
  includeCompletionsForModuleExports: true,
  includeCompletionsWithInsertText: true,
  importModuleSpecifierPreference: "relative",
  quotePreference: "double",
};

// ---------- Pure Helpers ----------

export function isValidTsIdentifier(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed !== name) return false;
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) return false;
  return !TS_RESERVED_WORDS.has(trimmed);
}

export function isProtectedOrExternalRelPath(relPath: string): boolean {
  const norm = normalizePosixRelPath(relPath);
  if (norm.length === 0 || norm.startsWith("..") || norm.startsWith("/")) {
    return true;
  }
  if (norm === ".wingbox" || norm.startsWith(".wingbox/")) {
    return true;
  }
  if (isProtectedWingboxPolicyPath(norm)) {
    return true;
  }
  const segments = norm.split("/");
  return segments.includes("node_modules") || segments.includes(".git");
}

function isStdLibFileName(fileName: string): boolean {
  const base = fileName.split("/").at(-1) ?? "";
  return /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/i.test(base);
}

/**
 * Purely validate and apply non-overlapping character span edits to `originalText`.
 * Edits are checked for bounds and overlaps, then applied in reverse offset order.
 */
export function applyFileTextEdits(
  originalText: string,
  edits: readonly TextSpanEdit[],
): Result<RefactorError, string> {
  if (edits.length === 0) {
    return Ok(originalText);
  }

  interface IndexedEdit {
    readonly edit: TextSpanEdit;
    readonly index: number;
  }

  const indexed: IndexedEdit[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!;
    if (
      !Number.isInteger(edit.start) ||
      !Number.isInteger(edit.length) ||
      edit.start < 0 ||
      edit.length < 0 ||
      edit.start + edit.length > originalText.length
    ) {
      return Err({
        kind: "InvalidSpan",
        message: `Edit span [${edit.start}, ${edit.start + edit.length}) out of bounds for text length ${originalText.length}.`,
      });
    }
    indexed.push({ edit, index: i });
  }

  const ascending = [...indexed].sort((a, b) => {
    if (a.edit.start !== b.edit.start) return a.edit.start - b.edit.start;
    if (a.edit.length !== b.edit.length) return a.edit.length - b.edit.length;
    return a.index - b.index;
  });

  for (let i = 1; i < ascending.length; i += 1) {
    const prev = ascending[i - 1]!.edit;
    const curr = ascending[i]!.edit;
    const prevEnd = prev.start + prev.length;
    if (curr.start < prevEnd) {
      return Err({
        kind: "OverlappingEdits",
        message: `Overlapping edits at [${prev.start}, ${prevEnd}) and [${curr.start}, ${curr.start + curr.length}).`,
      });
    }
  }

  // Apply in reverse start order; for identical zero-length insertions keep original order by applying higher index first.
  const descending = [...ascending].reverse();
  let result = originalText;
  for (const { edit } of descending) {
    result = result.slice(0, edit.start) + edit.newText + result.slice(edit.start + edit.length);
  }
  return Ok(result);
}

/**
 * Pure concise unified diff preview between `before` and `after` for a single file.
 */
export function buildUnifiedEditPreview(
  relPath: string,
  before: string,
  after: string,
  maxLines = 40,
): string {
  const norm = normalizePosixRelPath(relPath) || relPath;
  if (before === after) {
    return `(no changes in ${norm})`;
  }

  const beforeLines = before.length === 0 ? [] : before.split("\n");
  const afterLines = after.length === 0 ? [] : after.split("\n");

  // Compute LCS-based line diff when bounded, else prefix/suffix hunk fallback for huge files.
  const ops = computeLineDiffOps(beforeLines, afterLines);
  const contextRadius = 2;

  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== "equal") {
      changedIndices.push(i);
    }
  }
  if (changedIndices.length === 0) {
    return `(no changes in ${norm})`;
  }

  interface HunkRange {
    readonly start: number;
    readonly end: number;
  }

  const hunks: HunkRange[] = [];
  let hunkStart = Math.max(0, changedIndices[0]! - contextRadius);
  let hunkEnd = Math.min(ops.length - 1, changedIndices[0]! + contextRadius);

  for (let i = 1; i < changedIndices.length; i += 1) {
    const idx = changedIndices[i]!;
    const nextStart = Math.max(0, idx - contextRadius);
    const nextEnd = Math.min(ops.length - 1, idx + contextRadius);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  const out: string[] = [`--- a/${norm}`, `+++ b/${norm}`];
  for (const hunk of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let i = 0; i < hunk.start; i += 1) {
      const op = ops[i]!;
      if (op.kind === "equal" || op.kind === "delete") oldStart += 1;
      if (op.kind === "equal" || op.kind === "insert") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i += 1) {
      const op = ops[i]!;
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        hunkLines.push(` ${op.line}`);
      } else if (op.kind === "delete") {
        oldCount += 1;
        hunkLines.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkLines.push(`+${op.line}`);
      }
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...hunkLines);
  }

  if (out.length <= maxLines) {
    return out.join("\n");
  }
  const hidden = out.length - maxLines;
  return [...out.slice(0, maxLines), `... (${hidden} more diff line${hidden === 1 ? "" : "s"})`].join(
    "\n",
  );
}

type DiffOp =
  | { readonly kind: "equal"; readonly line: string }
  | { readonly kind: "delete"; readonly line: string }
  | { readonly kind: "insert"; readonly line: string };

function computeLineDiffOps(before: readonly string[], after: readonly string[]): readonly DiffOp[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }

  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    beforeEnd > prefix &&
    afterEnd > prefix &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: "equal", line: before[i]! });
  }

  const midBefore = before.slice(prefix, beforeEnd);
  const midAfter = after.slice(prefix, afterEnd);

  if (midBefore.length * midAfter.length <= 200_000) {
    const m = midBefore.length;
    const n = midAfter.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midBefore[i] === midAfter[j]) {
          row[j] = (nextRow[j + 1] ?? 0) + 1;
        } else {
          const down = nextRow[j] ?? 0;
          const right = row[j + 1] ?? 0;
          row[j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: "equal", line: midBefore[i]! });
        i += 1;
        j += 1;
      } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
        ops.push({ kind: "delete", line: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ kind: "insert", line: midAfter[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "delete", line: midBefore[i]! });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "insert", line: midAfter[j]! });
      j += 1;
    }
  } else {
    for (const line of midBefore) ops.push({ kind: "delete", line });
    for (const line of midAfter) ops.push({ kind: "insert", line });
  }

  for (let i = beforeEnd; i < before.length; i += 1) {
    ops.push({ kind: "equal", line: before[i]! });
  }
  return ops;
}

// ---------- Internal Position & AST Helpers ----------

function getRelativeWorkspacePath(workspaceRoot: string, absFile: string): string {
  return normalizePosixRelPath(relative(workspaceRoot, absFile));
}

function getLineTextAtPosition(sourceFile: ts.SourceFile, pos: number): string {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  const lineStarts = sourceFile.getLineStarts();
  const start = lineStarts[lc.line] ?? 0;
  const nextStart = lineStarts[lc.line + 1] ?? sourceFile.text.length;
  return sourceFile.text.slice(start, nextStart).replace(/\r?\n$/, "");
}

function resolveLineColumnToOffset(
  sourceFile: ts.SourceFile,
  line: number,
  column: number,
): Result<RefactorError, number> {
  const lineStarts = sourceFile.getLineStarts();
  if (!Number.isInteger(line) || line < 1 || line > lineStarts.length) {
    return Err({
      kind: "InvalidSpan",
      message: `Line ${line} is out of range (1..${lineStarts.length}).`,
    });
  }
  const zeroLine = line - 1;
  const lineStart = lineStarts[zeroLine] ?? 0;
  const nextLineStart = lineStarts[zeroLine + 1] ?? sourceFile.text.length;
  const lineTextLen = sourceFile.text.slice(lineStart, nextLineStart).replace(/\r?\n$/, "").length;
  const zeroCol = Math.max(0, Math.min(column - 1, lineTextLen));
  const offset = Math.min(sourceFile.text.length, lineStart + zeroCol);
  return Ok(offset);
}

function findSymbolOffsetInSourceFile(
  sourceFile: ts.SourceFile,
  symbol: string,
  preferredLine?: number,
): number | undefined {
  const parts = symbol.split(".").filter((p) => p.length > 0);
  const targetName = parts.at(-1) ?? symbol;
  const qualifier = parts.length >= 2 ? parts.at(-2) : undefined;

  interface Candidate {
    readonly pos: number;
    readonly priority: number;
  }

  const candidates: Candidate[] = [];
  const record = (node: ts.Node, priority: number): void => {
    const pos = node.getStart(sourceFile);
    const line = sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
    const lineBonus = preferredLine !== undefined && line === preferredLine ? 100 : 0;
    candidates.push({ pos, priority: priority + lineBonus });
  };

  const visit = (node: ts.Node): void => {
    if (qualifier !== undefined && ts.isPropertyAccessExpression(node)) {
      if (node.name.text === targetName && node.expression.getText(sourceFile).endsWith(qualifier)) {
        record(node.name, 50);
      }
    }
    if (ts.isIdentifier(node) && node.text === targetName) {
      const parent = node.parent;
      const isDeclName =
        (ts.isInterfaceDeclaration(parent) ||
          ts.isTypeAliasDeclaration(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isEnumDeclaration(parent) ||
          ts.isEnumMember(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isMethodSignature(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isParameter(parent)) &&
        parent.name === node;
      record(node, isDeclName ? 30 : 10);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : a.pos - b.pos,
  );
  return candidates[0]?.pos;
}

function resolveSymbolOrPosition(
  sourceFile: ts.SourceFile,
  relPath: string,
  symbolOrPos: SymbolOrPosition,
): Result<RefactorError, number> {
  if (typeof symbolOrPos === "string") {
    const pos = findSymbolOffsetInSourceFile(sourceFile, symbolOrPos);
    if (pos === undefined) {
      return Err({
        kind: "SymbolNotFound",
        message: `Symbol '${symbolOrPos}' not found in ${relPath}.`,
      });
    }
    return Ok(pos);
  }

  if ("column" in symbolOrPos) {
    return resolveLineColumnToOffset(sourceFile, symbolOrPos.line, symbolOrPos.column);
  }

  const pos = findSymbolOffsetInSourceFile(sourceFile, symbolOrPos.symbol, symbolOrPos.line);
  if (pos === undefined) {
    return Err({
      kind: "SymbolNotFound",
      message: `Symbol '${symbolOrPos.symbol}' not found in ${relPath}.`,
    });
  }
  return Ok(pos);
}

function loadSyncedSourceFile(
  engine: TsEngine,
  relPath: string,
): Result<RefactorError, { readonly absFile: string; readonly relPath: string; readonly sourceFile: ts.SourceFile }> {
  const absFile = engine.resolveAbsPath(relPath);
  const normRel = getRelativeWorkspacePath(engine.workspaceRoot, absFile);
  if (!existsSync(absFile)) {
    return Err({
      kind: "FileNotFound",
      relPath: normRel || relPath,
      message: `File not found: ${relPath}`,
    });
  }
  engine.syncFiles([absFile]);
  const program = engine.getProgram();
  const sourceFile = program?.getSourceFile(absFile);
  if (program === undefined || sourceFile === undefined) {
    return Err({
      kind: "FileNotFound",
      relPath: normRel || relPath,
      message: `File not loaded in TypeScript program: ${relPath}`,
    });
  }
  return Ok({ absFile, relPath: normRel, sourceFile });
}

function convertFileTextChangesToPlanFiles(
  engine: TsEngine,
  changes: readonly ts.FileTextChanges[],
): Result<RefactorError, readonly FileTextEdit[]> {
  const byFile = new Map<string, TextSpanEdit[]>();
  const program = engine.getProgram();

  for (const fc of changes) {
    const relPath = getRelativeWorkspacePath(engine.workspaceRoot, fc.fileName);
    if (isProtectedOrExternalRelPath(relPath)) {
      continue;
    }
    const list = byFile.get(relPath) ?? [];
    for (const tc of fc.textChanges) {
      list.push({
        start: tc.span.start,
        length: tc.span.length,
        newText: tc.newText,
      });
    }
    byFile.set(relPath, list);
  }

  const files: FileTextEdit[] = [];
  for (const [relPath, edits] of [...byFile.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (edits.length === 0) continue;
    const absFile = engine.resolveAbsPath(relPath);
    const sfText =
      program?.getSourceFile(absFile)?.text ??
      (existsSync(absFile) ? readFileSync(absFile, "utf8") : "");
    const check = applyFileTextEdits(sfText, edits);
    if (check.tag === "Err") return check;
    files.push({ relPath, edits });
  }

  return Ok(files);
}

// ---------- 1. Workspace Symbols ----------

export function findTsWorkspaceSymbols(
  engine: TsEngine,
  query: string,
  maxResults = 50,
): Result<RefactorError, readonly WorkspaceSymbolItem[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return Ok([]);
  }

  engine.syncFiles();
  const ls = engine.getLanguageService();
  const program = engine.getProgram();
  const limit = Math.max(1, maxResults);
  const rawItems = ls.getNavigateToItems(trimmed, limit * 3);

  const items: WorkspaceSymbolItem[] = [];
  const seen = new Set<string>();

  for (const item of rawItems) {
    if (isStdLibFileName(item.fileName)) continue;
    const relPath = getRelativeWorkspacePath(engine.workspaceRoot, item.fileName);
    if (isProtectedOrExternalRelPath(relPath)) continue;

    const sf = program?.getSourceFile(item.fileName);
    let line = 1;
    let column = 1;
    let signature: string | undefined;
    if (sf !== undefined) {
      const lc = sf.getLineAndCharacterOfPosition(item.textSpan.start);
      line = lc.line + 1;
      column = lc.character + 1;
      signature = extractDeclarationAtPosition(sf, item.textSpan.start, 180);
    }

    const dedupKey = `${relPath}:${line}:${column}:${item.name}:${item.kind}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    items.push({
      name: item.name,
      kind: item.kind,
      relPath,
      line,
      column,
      containerName: item.containerName ?? "",
      ...(signature !== undefined ? { signature } : {}),
    });
  }

  const qLower = trimmed.toLowerCase();
  const matchRank = (name: string): number => {
    const nLower = name.toLowerCase();
    if (nLower === qLower) return 0;
    if (nLower.startsWith(qLower)) return 1;
    if (nLower.includes(qLower)) return 2;
    return 3;
  };

  items.sort((a, b) => {
    const rDiff = matchRank(a.name) - matchRank(b.name);
    if (rDiff !== 0) return rDiff;
    const fDiff = a.relPath.localeCompare(b.relPath);
    if (fDiff !== 0) return fDiff;
    return a.line !== b.line ? a.line - b.line : a.column - b.column;
  });

  return Ok(items.slice(0, limit));
}

// ---------- 2. Symbol Usages ----------

export function findTsSymbolUsages(
  engine: TsEngine,
  relPath: string,
  symbolOrPos: SymbolOrPosition,
): Result<RefactorError, readonly SymbolUsageItem[]> {
  const loaded = loadSyncedSourceFile(engine, relPath);
  if (loaded.tag === "Err") return loaded;

  const { absFile, sourceFile } = loaded.value;
  const posRes = resolveSymbolOrPosition(sourceFile, loaded.value.relPath, symbolOrPos);
  if (posRes.tag === "Err") return posRes;

  const ls = engine.getLanguageService();
  const program = engine.getProgram();
  const refSymbols = ls.findReferences(absFile, posRes.value);
  if (refSymbols === undefined || refSymbols.length === 0) {
    return Ok([]);
  }

  const usages: SymbolUsageItem[] = [];
  const seen = new Set<string>();

  for (const sym of refSymbols) {
    for (const ref of sym.references) {
      if (isStdLibFileName(ref.fileName)) continue;
      const refRel = getRelativeWorkspacePath(engine.workspaceRoot, ref.fileName);
      if (isProtectedOrExternalRelPath(refRel)) continue;

      const refSf = program?.getSourceFile(ref.fileName);
      if (refSf === undefined) continue;

      const start = ref.textSpan.start;
      const end = Math.min(refSf.text.length, start + ref.textSpan.length);
      const startLc = refSf.getLineAndCharacterOfPosition(start);
      const endLc = refSf.getLineAndCharacterOfPosition(end);

      const dedupKey = `${refRel}:${start}:${ref.textSpan.length}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      usages.push({
        relPath: refRel,
        line: startLc.line + 1,
        column: startLc.character + 1,
        endColumn: endLc.character + 1,
        isDefinition: Boolean(ref.isDefinition),
        lineText: getLineTextAtPosition(refSf, start),
      });
    }
  }

  usages.sort((a, b) => {
    const fDiff = a.relPath.localeCompare(b.relPath);
    if (fDiff !== 0) return fDiff;
    return a.line !== b.line ? a.line - b.line : a.column - b.column;
  });

  return Ok(usages);
}

// ---------- 3. Smart Type-Guided & Arch-Filtered Completions ----------

function unwrapPromiseType(type: ts.Type, checker: ts.TypeChecker): ts.Type {
  const symName = type.getSymbol()?.getName();
  if (symName === "Promise" || symName === "PromiseLike") {
    const typeArgs = checker.getTypeArguments(type as ts.TypeReference);
    if (typeArgs.length > 0 && typeArgs[0] !== undefined) {
      return typeArgs[0];
    }
  }
  return type;
}

function isTrivialWildcardType(type: ts.Type): boolean {
  const flags = type.getFlags();
  return (
    (flags & ts.TypeFlags.Any) !== 0 ||
    (flags & ts.TypeFlags.Unknown) !== 0 ||
    (flags & ts.TypeFlags.Never) !== 0
  );
}

/**
 * Resolve the contextual / expected `ts.Type` at `pos` inside `sourceFile`.
 */
export function findExpectedTypeAtPosition(
  sourceFile: ts.SourceFile,
  pos: number,
  checker: ts.TypeChecker,
): ts.Type | undefined {
  const probes = [pos, Math.max(0, pos - 1)];

  for (const probe of probes) {
    let cur = findInnermostNodeAtPosition(sourceFile, probe);
    while (cur !== undefined && !ts.isSourceFile(cur)) {
      if (ts.isExpression(cur)) {
        const ctx = checker.getContextualType(cur);
        if (ctx !== undefined && !isTrivialWildcardType(ctx)) {
          return ctx;
        }
      }

      if (ts.isPropertyAssignment(cur) && pos >= cur.name.getEnd()) {
        if (ts.isObjectLiteralExpression(cur.parent)) {
          const objCtx = checker.getContextualType(cur.parent);
          if (objCtx !== undefined) {
            const propName = ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name) ? cur.name.text : undefined;
            if (propName !== undefined) {
              const propSym = objCtx.getProperty(propName);
              if (propSym !== undefined) {
                const propType = checker.getTypeOfSymbolAtLocation(propSym, cur);
                if (!isTrivialWildcardType(propType)) return propType;
              }
            }
          }
        }
      }

      if (ts.isVariableDeclaration(cur) && cur.type !== undefined && pos >= cur.name.getEnd()) {
        const declared = checker.getTypeFromTypeNode(cur.type);
        if (!isTrivialWildcardType(declared)) return declared;
      }

      if (ts.isParameter(cur) && cur.type !== undefined && cur.initializer !== undefined && pos >= cur.name.getEnd()) {
        const declared = checker.getTypeFromTypeNode(cur.type);
        if (!isTrivialWildcardType(declared)) return declared;
      }

      if (
        ts.isBinaryExpression(cur) &&
        (cur.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
        pos >= cur.operatorToken.getEnd()
      ) {
        const lhsType = checker.getTypeAtLocation(cur.left);
        if (!isTrivialWildcardType(lhsType)) return lhsType;
      }

      if (ts.isCallExpression(cur) && pos > cur.expression.getEnd()) {
        const sig = checker.getResolvedSignature(cur);
        if (sig !== undefined) {
          let argIdx = 0;
          for (let i = 0; i < cur.arguments.length; i += 1) {
            const arg = cur.arguments[i]!;
            if (pos <= arg.getEnd()) {
              argIdx = i;
              break;
            }
            argIdx = i + 1;
          }
          const param = sig.getParameters()[argIdx];
          if (param !== undefined) {
            const paramType = checker.getTypeOfSymbolAtLocation(param, cur);
            if (!isTrivialWildcardType(paramType)) return paramType;
          }
        }
      }

      if (ts.isReturnStatement(cur)) {
        let fn: ts.Node | undefined = cur.parent;
        while (fn !== undefined && !ts.isSourceFile(fn)) {
          if (
            ts.isFunctionDeclaration(fn) ||
            ts.isMethodDeclaration(fn) ||
            ts.isArrowFunction(fn) ||
            ts.isFunctionExpression(fn)
          ) {
            const sig = checker.getSignatureFromDeclaration(fn);
            if (sig !== undefined) {
              const ret = checker.getReturnTypeOfSignature(sig);
              const isAsync =
                fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
              const effective = isAsync ? unwrapPromiseType(ret, checker) : ret;
              if (!isTrivialWildcardType(effective)) return effective;
            }
            break;
          }
          fn = fn.parent;
        }
      }

      cur = cur.parent;
    }
  }

  return undefined;
}

function isCandidateTypeCompatible(
  candidateType: ts.Type,
  expectedType: ts.Type,
  checker: ts.TypeChecker,
): boolean {
  if (isTrivialWildcardType(candidateType) || isTrivialWildcardType(expectedType)) {
    return false;
  }
  try {
    if (checker.isTypeAssignableTo(candidateType, expectedType)) {
      return true;
    }
    // Check callable return type match (e.g. helper returning expected type)
    const sigs = candidateType.getCallSignatures();
    for (const sig of sigs) {
      const ret = checker.getReturnTypeOfSignature(sig);
      if (!isTrivialWildcardType(ret) && checker.isTypeAssignableTo(ret, expectedType)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isLiteralMatchingExpectedType(
  entryName: string,
  expectedType: ts.Type,
): boolean {
  const unquoted = entryName.replace(/^["']|["']$/g, "");
  const checkSingle = (t: ts.Type): boolean => {
    if (t.isStringLiteral()) {
      return t.value === unquoted;
    }
    if (t.isNumberLiteral()) {
      return String(t.value) === unquoted;
    }
    return false;
  };
  if (expectedType.isUnion()) {
    return expectedType.types.some(checkSingle);
  }
  return checkSingle(expectedType);
}

function findPropertyAccessReceiverType(
  sourceFile: ts.SourceFile,
  pos: number,
  checker: ts.TypeChecker,
): ts.Type | undefined {
  let cur = findInnermostNodeAtPosition(sourceFile, Math.max(0, pos - 1));
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (ts.isPropertyAccessExpression(cur) && pos > cur.expression.getEnd()) {
      return checker.getTypeAtLocation(cur.expression);
    }
    cur = cur.parent;
  }
  return undefined;
}

function resolveExportedSymbolType(
  program: ts.Program,
  checker: ts.TypeChecker,
  sourcePath: string,
  symbolName: string,
): ts.Type | undefined {
  const candidates = [
    sourcePath,
    `${sourcePath}.ts`,
    `${sourcePath}.tsx`,
    `${sourcePath}/index.ts`,
    `${sourcePath}/index.tsx`,
  ];
  for (const cand of candidates) {
    const sf = program.getSourceFile(cand);
    if (sf === undefined) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (modSym === undefined) continue;
    const exports = checker.getExportsOfModule(modSym);
    const match = exports.find((e) => e.getName() === symbolName);
    if (match !== undefined) {
      return checker.getTypeOfSymbolAtLocation(match, sf);
    }
  }
  return undefined;
}

export function getSmartTypeCompletions(
  engine: TsEngine,
  relPath: string,
  line: number,
  column: number,
  archRules?: ParsedArchRules,
  maxResults = 30,
): Result<RefactorError, readonly SmartCompletionItem[]> {
  const loaded = loadSyncedSourceFile(engine, relPath);
  if (loaded.tag === "Err") return loaded;

  const { absFile, relPath: normRel, sourceFile } = loaded.value;
  const posRes = resolveLineColumnToOffset(sourceFile, line, column);
  if (posRes.tag === "Err") return posRes;

  const pos = posRes.value;
  const ls = engine.getLanguageService();
  const program = engine.getProgram();
  const checker = program?.getTypeChecker();

  const effectiveArchRules = archRules ?? loadWorkspaceArchRules(engine.workspaceRoot);
  const archContext =
    effectiveArchRules !== undefined ? loadArchPreGateContext(engine.workspaceRoot) : undefined;

  const completionInfo = ls.getCompletionsAtPosition(absFile, pos, {
    includeCompletionsForModuleExports: true,
    includeCompletionsWithInsertText: true,
    includeCompletionsWithSnippetText: false,
  });

  if (completionInfo === undefined || completionInfo.entries.length === 0) {
    return Ok([]);
  }

  const expectedType =
    checker !== undefined ? findExpectedTypeAtPosition(sourceFile, pos, checker) : undefined;
  const receiverType =
    checker !== undefined ? findPropertyAccessReceiverType(sourceFile, pos, checker) : undefined;
  const scopeNode = findInnermostNodeAtPosition(sourceFile, Math.max(0, pos - 1)) ?? sourceFile;

  const inScopeByName = new Map<string, ts.Symbol>();
  if (checker !== undefined) {
    const syms = checker.getSymbolsInScope(
      scopeNode,
      ts.SymbolFlags.Value | ts.SymbolFlags.Enum | ts.SymbolFlags.Alias,
    );
    for (const s of syms) {
      if (!inScopeByName.has(s.getName())) {
        inScopeByName.set(s.getName(), s);
      }
    }
  }

  const limit = Math.max(1, maxResults);
  const candidateEntries = completionInfo.entries.filter(
    (e) =>
      !COMPLETION_PROTOTYPE_NOISE.has(e.name) &&
      !(e.kind === ts.ScriptElementKind.keyword && expectedType !== undefined && receiverType !== undefined),
  );

  // Cap detailed inspection budget while still prioritizing local/member/import entries
  const inspectionPool = candidateEntries.slice(0, Math.max(limit * 6, 150));

  interface ScoredCompletion {
    readonly item: SmartCompletionItem;
    readonly sortText: string;
    readonly isImport: boolean;
    readonly isMember: boolean;
  }

  const scored: ScoredCompletion[] = [];

  for (const entry of inspectionPool) {
    const rawSource = entry.source;
    let displaySource: string | undefined;
    let archAllowed = true;

    if (rawSource !== undefined && rawSource.length > 0) {
      if (isAbsolute(rawSource)) {
        const relSrc = getRelativeWorkspacePath(engine.workspaceRoot, rawSource);
        displaySource = relSrc.startsWith("..") ? rawSource : relSrc;
      } else {
        displaySource = rawSource;
      }
      if (effectiveArchRules !== undefined) {
        archAllowed = isImportTargetAllowedByArch(
          engine.workspaceRoot,
          normRel,
          rawSource,
          effectiveArchRules,
          false,
          archContext,
        );
      }
      // Strictly filter out completions whose import source violates arch rules
      if (!archAllowed) {
        continue;
      }
    }

    let typeText = "";
    const details = ls.getCompletionEntryDetails(
      absFile,
      pos,
      entry.name,
      undefined,
      entry.source,
      undefined,
      entry.data,
    );
    if (details !== undefined) {
      typeText = compactDeclarationText(ts.displayPartsToString(details.displayParts), 160);
    }

    let isTypeMatch = false;
    if (expectedType !== undefined && checker !== undefined) {
      if (isLiteralMatchingExpectedType(entry.name, expectedType)) {
        isTypeMatch = true;
      } else if (receiverType !== undefined) {
        const propSym =
          receiverType.getProperty(entry.name) ??
          checker.getPropertyOfType(receiverType, entry.name);
        if (propSym !== undefined) {
          const propType = checker.getTypeOfSymbolAtLocation(propSym, scopeNode);
          isTypeMatch = isCandidateTypeCompatible(propType, expectedType, checker);
        }
      } else if (rawSource !== undefined && program !== undefined) {
        const exportType = resolveExportedSymbolType(program, checker, rawSource, entry.name);
        if (exportType !== undefined) {
          isTypeMatch = isCandidateTypeCompatible(exportType, expectedType, checker);
        }
      } else {
        const scopeSym = inScopeByName.get(entry.name);
        if (scopeSym !== undefined) {
          const symType = checker.getTypeOfSymbolAtLocation(scopeSym, scopeNode);
          isTypeMatch = isCandidateTypeCompatible(symType, expectedType, checker);
        }
      }
    }

    scored.push({
      item: {
        name: entry.name,
        kind: entry.kind,
        typeText,
        ...(displaySource !== undefined ? { source: displaySource } : {}),
        isTypeMatch,
        archAllowed,
      },
      sortText: entry.sortText,
      isImport: rawSource !== undefined && rawSource.length > 0,
      isMember: completionInfo.isMemberCompletion,
    });
  }

  scored.sort((a, b) => {
    if (a.item.isTypeMatch !== b.item.isTypeMatch) {
      return a.item.isTypeMatch ? -1 : 1;
    }
    if (a.isImport !== b.isImport) {
      return a.isImport ? 1 : -1;
    }
    if (a.sortText !== b.sortText) {
      return a.sortText.localeCompare(b.sortText);
    }
    return a.item.name.localeCompare(b.item.name);
  });

  return Ok(scored.slice(0, limit).map((s) => s.item));
}

// ---------- 4. Multi-File TypeScript Rename ----------

export function planTsRename(
  engine: TsEngine,
  relPath: string,
  symbolOrPos: SymbolOrPosition,
  newName: string,
): Result<RefactorError, RefactorPlan> {
  if (!isValidTsIdentifier(newName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: newName,
      message: `'${newName}' is not a valid TypeScript identifier.`,
    });
  }

  const loaded = loadSyncedSourceFile(engine, relPath);
  if (loaded.tag === "Err") return loaded;

  const { absFile, relPath: normRel, sourceFile } = loaded.value;
  if (isProtectedOrExternalRelPath(normRel)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normRel,
      message: `Refusing to rename inside protected/external path '${normRel}'.`,
    });
  }

  const posRes = resolveSymbolOrPosition(sourceFile, normRel, symbolOrPos);
  if (posRes.tag === "Err") return posRes;

  const ls = engine.getLanguageService();
  const renameInfo = ls.getRenameInfo(absFile, posRes.value, {
    allowRenameOfImportPath: false,
  });
  if (!renameInfo.canRename) {
    return Err({
      kind: "NotRenameable",
      message: renameInfo.localizedErrorMessage || "Symbol at position cannot be renamed.",
    });
  }

  const oldName = renameInfo.displayName;
  if (oldName === newName) {
    return Err({
      kind: "NoApplicableFix",
      message: `Symbol is already named '${newName}'.`,
    });
  }

  const locations = ls.findRenameLocations(absFile, posRes.value, false, false, true);
  if (locations === undefined || locations.length === 0) {
    return Err({
      kind: "SymbolNotFound",
      message: `No rename locations found for '${oldName}'.`,
    });
  }

  const program = engine.getProgram();
  const byFile = new Map<string, TextSpanEdit[]>();
  const seenSpans = new Set<string>();

  for (const loc of locations) {
    if (isStdLibFileName(loc.fileName)) continue;
    const locRel = getRelativeWorkspacePath(engine.workspaceRoot, loc.fileName);
    if (isProtectedOrExternalRelPath(locRel)) {
      continue;
    }
    const spanKey = `${locRel}:${loc.textSpan.start}:${loc.textSpan.length}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);

    const replacement = `${loc.prefixText ?? ""}${newName}${loc.suffixText ?? ""}`;
    const list = byFile.get(locRel) ?? [];
    list.push({
      start: loc.textSpan.start,
      length: loc.textSpan.length,
      newText: replacement,
    });
    byFile.set(locRel, list);
  }

  const files: FileTextEdit[] = [];
  let totalEdits = 0;

  for (const [fRel, edits] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const fAbs = engine.resolveAbsPath(fRel);
    const text =
      program?.getSourceFile(fAbs)?.text ??
      (existsSync(fAbs) ? readFileSync(fAbs, "utf8") : "");
    const applied = applyFileTextEdits(text, edits);
    if (applied.tag === "Err") return applied;
    files.push({ relPath: fRel, edits });
    totalEdits += edits.length;
  }

  if (files.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `No writable workspace files found to rename '${oldName}' -> '${newName}'.`,
    });
  }

  return Ok({
    action: "rename",
    description: `Rename '${oldName}' to '${newName}'`,
    files,
    summary: `Rename '${oldName}' -> '${newName}' (${totalEdits} occurrence${totalEdits === 1 ? "" : "s"} across ${files.length} file${files.length === 1 ? "" : "s"})`,
  });
}

// ---------- 5. Implement Interface / Abstract Members (TS2420 / TS2515) ----------

function matchesDiagnosticFilter(
  sourceFile: ts.SourceFile,
  diag: ts.Diagnostic,
  symbolOrLine?: SymbolOrLine,
): boolean {
  if (symbolOrLine === undefined) return true;
  if (diag.start === undefined) return false;

  const lc = sourceFile.getLineAndCharacterOfPosition(diag.start);
  const diagLine = lc.line + 1;

  if (typeof symbolOrLine === "number") {
    if (diagLine === symbolOrLine) return true;
    const node = findInnermostNodeAtPosition(sourceFile, diag.start);
    let cur = node;
    while (cur !== undefined && !ts.isSourceFile(cur)) {
      if (ts.isClassDeclaration(cur)) {
        const startLine = sourceFile.getLineAndCharacterOfPosition(cur.getStart(sourceFile)).line + 1;
        const endLine = sourceFile.getLineAndCharacterOfPosition(cur.getEnd()).line + 1;
        return symbolOrLine >= startLine && symbolOrLine <= endLine;
      }
      cur = cur.parent;
    }
    return false;
  }

  if (typeof symbolOrLine === "string") {
    const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
    if (msg.includes(`'${symbolOrLine}'`)) return true;
    const node = findInnermostNodeAtPosition(sourceFile, diag.start);
    let cur = node;
    while (cur !== undefined && !ts.isSourceFile(cur)) {
      if (ts.isClassDeclaration(cur) && cur.name?.text === symbolOrLine) {
        return true;
      }
      cur = cur.parent;
    }
    return false;
  }

  if (symbolOrLine.line !== undefined && !matchesDiagnosticFilter(sourceFile, diag, symbolOrLine.line)) {
    return false;
  }
  if (
    symbolOrLine.symbol !== undefined &&
    !matchesDiagnosticFilter(sourceFile, diag, symbolOrLine.symbol)
  ) {
    return false;
  }
  return true;
}

export function planTsImplementInterface(
  engine: TsEngine,
  relPath: string,
  symbolOrLine?: SymbolOrLine,
): Result<RefactorError, RefactorPlan> {
  const loaded = loadSyncedSourceFile(engine, relPath);
  if (loaded.tag === "Err") return loaded;

  const { absFile, relPath: normRel, sourceFile } = loaded.value;
  if (isProtectedOrExternalRelPath(normRel)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normRel,
      message: `Refusing to modify protected/external path '${normRel}'.`,
    });
  }

  const ls = engine.getLanguageService();
  const semantic = ls.getSemanticDiagnostics(absFile);
  const targetDiags = semantic.filter(
    (d) =>
      (d.code === 2420 || d.code === 2515) &&
      d.start !== undefined &&
      matchesDiagnosticFilter(sourceFile, d, symbolOrLine),
  );

  if (targetDiags.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `No missing interface or abstract member diagnostics (TS2420/TS2515) found in ${normRel}.`,
    });
  }

  for (const diag of targetDiags) {
    const start = diag.start!;
    const end = start + Math.max(0, diag.length ?? 0);
    const fixes = ls.getCodeFixesAtPosition(
      absFile,
      start,
      end,
      [diag.code],
      DEFAULT_FORMAT_SETTINGS,
      DEFAULT_USER_PREFERENCES,
    );
    const match = fixes.find((f) => IMPLEMENT_FIX_NAMES.has(f.fixName));
    if (match === undefined) continue;

    const filesRes = convertFileTextChangesToPlanFiles(engine, match.changes);
    if (filesRes.tag === "Err") return filesRes;
    if (filesRes.value.length === 0) continue;

    return Ok({
      action: "implement",
      description: match.description,
      files: filesRes.value,
      summary: `${match.description} in ${normRel}`,
      diagnosticCode: diag.code,
      fixName: match.fixName,
    });
  }

  return Err({
    kind: "NoApplicableFix",
    message: `TypeScript returned no implement-interface code fix for ${normRel}.`,
  });
}

// ---------- 6. Arch-Filtered TypeScript Quick Fixes ----------

export function planTsQuickFixes(
  engine: TsEngine,
  relPath: string,
  options?: QuickFixOptions,
): Result<RefactorError, readonly RefactorPlan[]> {
  const loaded = loadSyncedSourceFile(engine, relPath);
  if (loaded.tag === "Err") return loaded;

  const { absFile, relPath: normRel, sourceFile } = loaded.value;
  if (isProtectedOrExternalRelPath(normRel)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normRel,
      message: `Refusing to plan quick fixes for protected/external path '${normRel}'.`,
    });
  }

  const allowedCodes = new Set<number>(
    options?.codes !== undefined && options.codes.length > 0
      ? options.codes
      : DEFAULT_QUICK_FIX_CODES,
  );
  const effectiveArchRules = options?.archRules ?? loadWorkspaceArchRules(engine.workspaceRoot);
  const archContext =
    effectiveArchRules !== undefined ? loadArchPreGateContext(engine.workspaceRoot) : undefined;

  const ls = engine.getLanguageService();
  const program = engine.getProgram();
  const diags = [
    ...ls.getSyntacticDiagnostics(absFile),
    ...ls.getSemanticDiagnostics(absFile),
  ].filter((d) => {
    if (d.start === undefined || !allowedCodes.has(d.code)) return false;
    if (options?.line !== undefined) {
      const dLine = sourceFile.getLineAndCharacterOfPosition(d.start).line + 1;
      return dLine === options.line;
    }
    return true;
  });

  const plans: RefactorPlan[] = [];
  const seenSignatures = new Set<string>();

  for (const diag of diags) {
    const start = diag.start!;
    const end = start + Math.max(0, diag.length ?? 0);
    const fixes = ls.getCodeFixesAtPosition(
      absFile,
      start,
      end,
      [diag.code],
      DEFAULT_FORMAT_SETTINGS,
      DEFAULT_USER_PREFERENCES,
    );

    for (const fix of fixes) {
      if (!ALLOWED_QUICK_FIX_NAMES.has(fix.fixName)) {
        continue;
      }

      const filesRes = convertFileTextChangesToPlanFiles(engine, fix.changes);
      if (filesRes.tag === "Err" || filesRes.value.length === 0) {
        continue;
      }

      // Strictly filter any candidate (especially `import` fixes) against arch rules
      let archViolation = false;
      if (effectiveArchRules !== undefined) {
        for (const fEdit of filesRes.value) {
          const fAbs = engine.resolveAbsPath(fEdit.relPath);
          const beforeText =
            program?.getSourceFile(fAbs)?.text ??
            (existsSync(fAbs) ? readFileSync(fAbs, "utf8") : "");
          const applied = applyFileTextEdits(beforeText, fEdit.edits);
          if (applied.tag === "Err") {
            archViolation = true;
            break;
          }
          const decision = evaluateArchPreGate(
            fEdit.relPath,
            beforeText,
            applied.value,
            effectiveArchRules,
            archContext,
          );
          if (decision.tag === "Block") {
            archViolation = true;
            break;
          }
        }
      }
      if (archViolation) {
        continue;
      }

      const dedupSig = `${diag.code}:${fix.fixName}:${JSON.stringify(filesRes.value)}`;
      if (seenSignatures.has(dedupSig)) continue;
      seenSignatures.add(dedupSig);

      plans.push({
        action: "quick_fix",
        description: fix.description,
        files: filesRes.value,
        summary: `TS${diag.code} ${fix.description} (${filesRes.value.map((f) => f.relPath).join(", ")})`,
        diagnosticCode: diag.code,
        fixName: fix.fixName,
      });
    }
  }

  return Ok(plans);
}

// ---------- 7. Barrel Re-Export Planner (INSP002) ----------

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectTsBarrelImportExtension(barrelText: string, sourceExt: string): string {
  const sf = ts.createSourceFile("barrel.ts", barrelText, ts.ScriptTarget.Latest, true);
  const KNOWN_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  for (const stmt of sf.statements) {
    const specNode =
      ts.isExportDeclaration(stmt) || ts.isImportDeclaration(stmt)
        ? stmt.moduleSpecifier
        : undefined;
    if (!specNode || !ts.isStringLiteral(specNode)) continue;
    const spec = specNode.text;
    if (!spec.startsWith("./")) continue;
    const matchedExt = KNOWN_EXTS.find((ext) => spec.endsWith(ext));
    if (matchedExt !== undefined) {
      if (matchedExt === ".js" && (sourceExt === ".ts" || sourceExt === ".tsx")) {
        return ".js";
      }
      return sourceExt;
    }
  }
  return "";
}

function isTsTypeOnlyExport(sourceText: string, symbolName: string): boolean {
  const sf = ts.createSourceFile("source.ts", sourceText, ts.ScriptTarget.Latest, true);
  let hasTypeDecl = false;
  let hasValueDecl = false;
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);

  for (const stmt of sf.statements) {
    if (!isExported(stmt)) continue;
    if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name.text === symbolName) {
      hasTypeDecl = true;
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === symbolName
    ) {
      hasValueDecl = true;
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          hasValueDecl = true;
        }
      }
    }
  }
  return hasTypeDecl && !hasValueDecl;
}

function planTsBarrelReexport(
  workspaceRoot: string,
  sourceRelPath: string,
  symbolName: string,
): Result<RefactorError, RefactorPlan> {
  if (!isValidTsIdentifier(symbolName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: symbolName,
      message: `'${symbolName}' is not a valid TypeScript identifier.`,
    });
  }

  const normSource = normalizePosixRelPath(sourceRelPath);
  const dir = posix.dirname(normSource);
  const ext = extname(normSource);
  const stem = basename(normSource, ext);
  if (stem === "index") {
    return Err({
      kind: "NoApplicableFix",
      message: `Source file '${normSource}' is already a barrel index file.`,
    });
  }

  const candidateBarrels = ["index.ts", "index.tsx", "index.mts", "index.js"];
  let barrelRelPath = dir === "." ? "index.ts" : `${dir}/index.ts`;
  for (const cand of candidateBarrels) {
    const relCand = dir === "." ? cand : `${dir}/${cand}`;
    if (existsSync(join(workspaceRoot, relCand))) {
      barrelRelPath = relCand;
      break;
    }
  }

  if (isProtectedOrExternalRelPath(barrelRelPath)) {
    return Err({
      kind: "ProtectedPath",
      relPath: barrelRelPath,
      message: `Refusing to modify protected path '${barrelRelPath}'.`,
    });
  }

  const barrelAbs = join(workspaceRoot, barrelRelPath);
  const barrelText = existsSync(barrelAbs) ? readFileSync(barrelAbs, "utf8") : "";
  const sourceAbs = join(workspaceRoot, normSource);
  const sourceText = existsSync(sourceAbs) ? readFileSync(sourceAbs, "utf8") : "";
  const isTypeOnly = isTsTypeOnlyExport(sourceText, symbolName);

  const escStem = escapeRegex(stem);
  const escSym = escapeRegex(symbolName);

  // Check if symbol is already exported from `./stem` (or wildcard `export * from "./stem"`)
  const wildcardRe = new RegExp(
    `export\\s+\\*\\s+from\\s+["']\\.\\/${escStem}(?:\\.[a-z]+)?["']`,
  );
  if (wildcardRe.test(barrelText)) {
    return Err({
      kind: "NoApplicableFix",
      message: `Barrel '${barrelRelPath}' already wildcard re-exports './${stem}'.`,
    });
  }

  const existingNamedRe = new RegExp(
    `(export\\s+(?:type\\s+)?\\{)([^}]*)(\\}\\s*from\\s*["']\\.\\/${escStem}(?:\\.[a-z]+)?["']\\s*;?)`,
    "g",
  );

  let matchedNamed: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = existingNamedRe.exec(barrelText)) !== null) {
    const inner = m[2] ?? "";
    const symRe = new RegExp(`\\b${escSym}\\b`);
    if (symRe.test(inner)) {
      return Err({
        kind: "NoApplicableFix",
        message: `Symbol '${symbolName}' is already re-exported from './${stem}' in '${barrelRelPath}'.`,
      });
    }
    const header = m[1] ?? "";
    const clauseIsType = /\bexport\s+type\b/.test(header);
    if (clauseIsType === isTypeOnly && matchedNamed === null) {
      matchedNamed = m;
    }
  }

  const edits: TextSpanEdit[] = [];
  if (matchedNamed !== null) {
    const header = matchedNamed[1]!;
    const inner = matchedNamed[2]!;
    const insertStart = matchedNamed.index + header.length + inner.length;
    const trimmedInner = inner.trim();

    if (inner.includes("\n")) {
      const indentMatch = /\n([ \t]+)\S/.exec(inner);
      const indent = indentMatch?.[1] ?? "  ";
      const needsComma = trimmedInner.length > 0 && !trimmedInner.endsWith(",");
      const trimmedEndLen = inner.length - inner.trimEnd().length;
      const anchor = insertStart - trimmedEndLen;
      const newText = `${needsComma ? "," : ""}\n${indent}${symbolName},`;
      edits.push({ start: anchor, length: 0, newText });
    } else {
      const innerRightTrim = inner.trimEnd();
      const trailingSpaces = inner.length - innerRightTrim.length;
      const anchor = insertStart - trailingSpaces;
      const prefix = trimmedInner.length === 0 ? " " : innerRightTrim.endsWith(",") ? " " : ", ";
      edits.push({ start: anchor, length: 0, newText: `${prefix}${symbolName}` });
    }
  } else {
    const useExt = detectTsBarrelImportExtension(barrelText, ext);
    const quote = barrelText.includes("from '") && !barrelText.includes('from "') ? "'" : '"';
    const exportKw = isTypeOnly ? "export type" : "export";
    const statement = `${exportKw} { ${symbolName} } from ${quote}./${stem}${useExt}${quote};\n`;
    const needsLeadingNewline = barrelText.length > 0 && !barrelText.endsWith("\n");
    edits.push({
      start: barrelText.length,
      length: 0,
      newText: `${needsLeadingNewline ? "\n" : ""}${statement}`,
    });
  }

  const check = applyFileTextEdits(barrelText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "reexport",
    description: `Re-export '${symbolName}' from './${stem}' in ${barrelRelPath}`,
    files: [{ relPath: barrelRelPath, edits }],
    summary: `Re-export '${symbolName}' in ${barrelRelPath}`,
  });
}

function planPythonBarrelReexport(
  workspaceRoot: string,
  sourceRelPath: string,
  symbolName: string,
): Result<RefactorError, RefactorPlan> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbolName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: symbolName,
      message: `'${symbolName}' is not a valid Python identifier.`,
    });
  }

  const normSource = normalizePosixRelPath(sourceRelPath);
  const dir = posix.dirname(normSource);
  const stem = basename(normSource, ".py");
  if (stem === "__init__") {
    return Err({
      kind: "NoApplicableFix",
      message: `Source file '${normSource}' is already '__init__.py'.`,
    });
  }

  const barrelRelPath = dir === "." ? "__init__.py" : `${dir}/__init__.py`;
  if (isProtectedOrExternalRelPath(barrelRelPath)) {
    return Err({
      kind: "ProtectedPath",
      relPath: barrelRelPath,
      message: `Refusing to modify protected path '${barrelRelPath}'.`,
    });
  }

  const barrelAbs = join(workspaceRoot, barrelRelPath);
  const barrelText = existsSync(barrelAbs) ? readFileSync(barrelAbs, "utf8") : "";

  const escStem = escapeRegex(stem);
  const escSym = escapeRegex(symbolName);
  const edits: TextSpanEdit[] = [];

  // 1. Check / update `from .<stem> import ...`
  const parenImportRe = new RegExp(
    `(from\\s+\\.${escStem}\\s+import\\s*\\()([\\s\\S]*?)(\\))`,
  );
  const lineImportRe = new RegExp(
    `(from\\s+\\.${escStem}\\s+import\\s+)([^\\n#]+)`,
  );

  const parenMatch = parenImportRe.exec(barrelText);
  const lineMatch = parenMatch === null ? lineImportRe.exec(barrelText) : null;

  let alreadyImported = false;
  if (parenMatch !== null) {
    const inner = parenMatch[2]!;
    if (new RegExp(`\\b${escSym}\\b`).test(inner)) {
      alreadyImported = true;
    } else {
      const innerRightTrim = inner.trimEnd();
      const anchor = parenMatch.index + parenMatch[1]!.length + innerRightTrim.length;
      const indentMatch = /\n([ \t]+)\S/.exec(inner);
      const indent = indentMatch?.[1] ?? "    ";
      const needsComma = innerRightTrim.trim().length > 0 && !innerRightTrim.endsWith(",");
      edits.push({
        start: anchor,
        length: 0,
        newText: `${needsComma ? "," : ""}\n${indent}${symbolName},`,
      });
    }
  } else if (lineMatch !== null) {
    const importsPart = lineMatch[2]!;
    if (new RegExp(`\\b${escSym}\\b`).test(importsPart)) {
      alreadyImported = true;
    } else {
      const trimmed = importsPart.trimEnd();
      const anchor = lineMatch.index + lineMatch[1]!.length + trimmed.length;
      edits.push({
        start: anchor,
        length: 0,
        newText: `, ${symbolName}`,
      });
    }
  }

  // 2. Check / update `__all__`
  const allListRe = /(__all__\s*(?::[^=]+)?=\s*[\[(])([\s\S]*?)([\])])/;
  const allMatch = allListRe.exec(barrelText);
  let alreadyInAll = false;

  if (allMatch !== null) {
    const inner = allMatch[2]!;
    if (new RegExp(`["']${escSym}["']`).test(inner)) {
      alreadyInAll = true;
    } else {
      const quote = inner.includes("'") && !inner.includes('"') ? "'" : '"';
      const innerRightTrim = inner.trimEnd();
      const anchor = allMatch.index + allMatch[1]!.length + innerRightTrim.length;
      if (inner.includes("\n")) {
        const indentMatch = /\n([ \t]+)["']/.exec(inner);
        const indent = indentMatch?.[1] ?? "    ";
        const needsComma = innerRightTrim.trim().length > 0 && !innerRightTrim.endsWith(",");
        edits.push({
          start: anchor,
          length: 0,
          newText: `${needsComma ? "," : ""}\n${indent}${quote}${symbolName}${quote},`,
        });
      } else {
        const prefix =
          innerRightTrim.trim().length === 0 ? "" : innerRightTrim.endsWith(",") ? " " : ", ";
        edits.push({
          start: anchor,
          length: 0,
          newText: `${prefix}${quote}${symbolName}${quote}`,
        });
      }
    }
  }

  // Insert new import line (before __all__ if __all__ exists, otherwise at EOF)
  if (!alreadyImported && parenMatch === null && lineMatch === null) {
    const importLine = `from .${stem} import ${symbolName}\n`;
    if (allMatch !== null) {
      edits.push({
        start: allMatch.index,
        length: 0,
        newText: importLine,
      });
    } else {
      const needsNl = barrelText.length > 0 && !barrelText.endsWith("\n");
      const allLine =
        barrelText.trim().length === 0 ? `\n__all__ = ["${symbolName}"]\n` : "";
      edits.push({
        start: barrelText.length,
        length: 0,
        newText: `${needsNl ? "\n" : ""}${importLine}${allLine}`,
      });
    }
  }

  if (edits.length === 0 && alreadyImported && (allMatch === null || alreadyInAll)) {
    return Err({
      kind: "NoApplicableFix",
      message: `Symbol '${symbolName}' is already re-exported in '${barrelRelPath}'.`,
    });
  }

  const check = applyFileTextEdits(barrelText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "reexport",
    description: `Re-export '${symbolName}' from '.${stem}' in ${barrelRelPath}`,
    files: [{ relPath: barrelRelPath, edits }],
    summary: `Re-export '${symbolName}' in ${barrelRelPath}`,
  });
}

/**
 * Deterministic `INSP002` barrel auto-reexport planner for TypeScript/JS (`index.ts`)
 * and Python (`__init__.py` + `__all__`).
 */
export function planBarrelReexport(
  workspaceRoot: string,
  sourceRelPath: string,
  symbolName: string,
): Result<RefactorError, RefactorPlan> {
  const normSource = normalizePosixRelPath(sourceRelPath);
  if (isProtectedOrExternalRelPath(normSource)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normSource,
      message: `Refusing to plan barrel re-export for protected path '${normSource}'.`,
    });
  }
  const ext = extname(normSource).toLowerCase();
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts" || ext === ".js" || ext === ".jsx") {
    return planTsBarrelReexport(workspaceRoot, normSource, symbolName);
  }
  if (ext === ".py") {
    return planPythonBarrelReexport(workspaceRoot, normSource, symbolName);
  }
  return Err({
    kind: "UnsupportedLanguage",
    relPath: normSource,
    message: `Barrel auto-reexport is supported for TypeScript/JS and Python files, got '${normSource}'.`,
  });
}
