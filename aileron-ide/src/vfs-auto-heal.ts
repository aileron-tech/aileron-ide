// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import { levenshteinDistance } from "./enrich.ts";
import { readIdeEnv } from "./env.ts";
import {
  collectLocalSyntaxErrors,
  evaluateArchPreGate,
  findUnbalancedDelimiter,
  isProtectedWingboxPolicyPath,
  loadArchPreGateContext,
  parseArchConfigYaml,
  type LocalSyntaxError,
  type ParsedArchRules,
} from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot, type EnrichedDiagnostic } from "./protocol.ts";
import {
  createDefaultSemanticGateRegistry,
  evaluateSemanticPreCommitGate,
  type SemanticGateRegistry,
} from "./semantic-gate.ts";
import {
  applyFileTextEdits,
  isValidTsIdentifier,
  type TextSpanEdit,
} from "./ts-refactor.ts";
import { planPredictiveTypeInference } from "./predictive-type-vfs.ts";
import { repairPublicImport } from "./public-import.ts";
import { projectEdit, hasModelFence } from "./model-edit.ts";
import { allowed, completeEdit } from "./complete-edit.ts";
import { completeLanguageImports } from "./language-imports.ts";
import { recoverNamedBindings } from "./import-recovery.ts";
import { isAmbientJestDomMatcherDiagnostic, type TsEngine } from "./ts-engine.ts";
import { planInspectionVfsAutoHeal } from "./vfs-inspection-heal.ts";
import type { WingboxMemoryGraph } from "./wingbox-memory.ts";

// ---------- Domain Models ----------

export type VfsAutoHealCategory =
  | "line_endings"
  | "delimiter"
  | "terminator"
  | "spelling"
  | "default_import"
  | "missing_import"
  | "public_import"
  | "predictive_type_inference"
  | "react_transient_ref"
  | "react_async_effect"
  | "magic_constant"
  | "format";

export interface VfsAutoHealFix {
  readonly category: VfsAutoHealCategory;
  readonly code?: string;
  readonly line: number;
  readonly summary: string;
}

export const DRAFT_NEEDS_INPUT = "Draft not saved. Resolve ___";

export interface VfsAutoHealPlan {
  readonly relPath: string;
  readonly absFile: string;
  readonly expectedRawContent: string;
  readonly needsInput?: boolean;
  readonly healedContent: string;
  readonly fixes: readonly VfsAutoHealFix[];
  readonly formatted: string;
}

export interface StructuralAutoHealResult {
  readonly healedContent: string;
  readonly fixes: readonly VfsAutoHealFix[];
}

export interface VfsAutoHealOptions {
  readonly tsEngine?: TsEngine | null;
  readonly memGraph?: WingboxMemoryGraph | null;
  readonly archRules?: ParsedArchRules;
  readonly registry?: SemanticGateRegistry;
  readonly enableSyntaxHeal?: boolean;
  readonly enableSemanticHeal?: boolean;
  readonly repairPublicImports?: boolean;
  readonly advisory?: boolean;
  readonly initialSource?: string | null;
  readonly respect_gitignore?: boolean;
  readonly enableInspectionHeal?: boolean;
  readonly enableRangeFormat?: boolean;
  readonly candidateConstantPaths?: readonly string[];
}

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TS_ONLY_EXT_RE = /\.(?:[cm]?tsx?)$/i;
const SPELLING_CODES: ReadonlySet<number> = new Set<number>([2551, 2552, 2724]);
const MAX_SEMANTIC_FIXES_PER_EDIT = 5;
const MIN_SAFE_SPELLING_IDENT_LEN = 4;
const MAX_SAFE_SPELLING_EDIT_DIST = 2;

const HEAL_FORMAT_SETTINGS: ts.FormatCodeSettings = {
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

const HEAL_USER_PREFERENCES: ts.UserPreferences = {
  includeCompletionsForModuleExports: true,
  includeCompletionsWithInsertText: true,
  importModuleSpecifierPreference: "shortest",
  quotePreference: "auto",
};

const TS2614_DEFAULT_IMPORT_RE =
  /Module '"([^"]+)"' has no exported member '([A-Za-z_$][A-Za-z0-9_$]*)'\. Did you mean to use 'import ([A-Za-z_$][A-Za-z0-9_$]*) from "([^"]+)"' instead\?/;

// ---------- Feature Flag ----------

export function isVfsAutoHealEnabled(): boolean {
  const val = readIdeEnv("VFS_AUTO_HEAL");
  return val !== "0" && val !== "false";
}

// ---------- Pure Helpers ----------

/**
 * Strict safety predicate for automatic identifier spelling repair:
 * - Both old and new tokens must be valid TS identifiers.
 * - Length >= 4 (never auto-swap short loop/temp vars like `i`, `j`, `id`, `fn`).
 * - Exact case-only mismatch OR Levenshtein edit distance <= 2.
 */
export function isSafeSpellingAutoHeal(oldIdent: string, newIdent: string): boolean {
  if (oldIdent === newIdent) return false;
  if (oldIdent.length < MIN_SAFE_SPELLING_IDENT_LEN || newIdent.length < MIN_SAFE_SPELLING_IDENT_LEN) {
    return false;
  }
  if (!isValidTsIdentifier(oldIdent) || !isValidTsIdentifier(newIdent)) {
    return false;
  }
  if (oldIdent.toLowerCase() === newIdent.toLowerCase()) {
    return true;
  }
  return levenshteinDistance(oldIdent, newIdent) <= MAX_SAFE_SPELLING_EDIT_DIST;
}

function lineColToOffset(content: string, line: number, column: number): number {
  let curLine = 1;
  let idx = 0;
  while (curLine < line && idx < content.length) {
    if (content.charCodeAt(idx) === 10) {
      curLine += 1;
    }
    idx += 1;
  }
  return Math.min(content.length, idx + Math.max(0, column - 1));
}

function offsetToLine(content: string, offset: number): number {
  let line = 1;
  const bound = Math.min(content.length, Math.max(0, offset));
  for (let i = 0; i < bound; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function syntaxSig(err: LocalSyntaxError): string {
  return `${err.code}|${err.message}`;
}

function countNewlyIntroducedSyntaxErrors(
  fileName: string,
  beforeContent: string | null,
  candidateContent: string,
): readonly LocalSyntaxError[] {
  const after = collectLocalSyntaxErrors(fileName, candidateContent);
  if (after.length === 0) return [];
  if (beforeContent === null) return after;
  const before = collectLocalSyntaxErrors(fileName, beforeContent);
  const beforeCounts = new Map<string, number>();
  for (const e of before) {
    const sig = syntaxSig(e);
    beforeCounts.set(sig, (beforeCounts.get(sig) ?? 0) + 1);
  }
  const introduced: LocalSyntaxError[] = [];
  for (const e of after) {
    const sig = syntaxSig(e);
    const prev = beforeCounts.get(sig) ?? 0;
    if (prev > 0) {
      beforeCounts.set(sig, prev - 1);
    } else {
      introduced.push(e);
    }
  }
  return introduced;
}

function normalizeRelPath(workspaceRoot: string, rawPath: string): {
  readonly absFile: string;
  readonly relPath: string;
} {
  const absFile = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
  const relPath = relative(workspaceRoot, absFile).replaceAll("\\", "/");
  return { absFile, relPath };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countOcc(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

function computeProposedContents(
  workspaceRoot: string,
  toolName: "write" | "edit",
  args: unknown,
): {
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly proposedContent: string;
  readonly editedRange: { readonly start: number; readonly end: number } | null;
  readonly isNewFile: boolean;
} | null {
  if (!isRecord(args)) return null;
  const rawPath = typeof args["path"] === "string" ? args["path"].trim() : "";
  if (rawPath.length === 0) return null;

  const { absFile, relPath } = normalizeRelPath(workspaceRoot, rawPath);
  if (relPath.length === 0 || relPath.startsWith("..") || isProtectedWingboxPolicyPath(relPath)) {
    return null;
  }

  let beforeContent: string | null = null;
  if (existsSync(absFile)) {
    try {
      beforeContent = readFileSync(absFile, "utf8");
    } catch {
      return null;
    }
  }

  if (toolName === "write") {
    const content = typeof args["content"] === "string" ? args["content"] : null;
    if (content === null) return null;
    const isNewFile = beforeContent === null;
    return {
      absFile,
      relPath,
      beforeContent,
      proposedContent: content,
      editedRange: isNewFile ? { start: 0, end: content.length } : null,
      isNewFile,
    };
  }

  const oldText = typeof args["oldText"] === "string" ? args["oldText"] : null;
  const newText = typeof args["newText"] === "string" ? args["newText"] : null;
  if (oldText === null || newText === null || oldText === newText || beforeContent === null) {
    return null;
  }
  if (countOcc(beforeContent, oldText) !== 1) {
    return null;
  }
  const idx = beforeContent.indexOf(oldText);
  const proposedContent =
    beforeContent.slice(0, idx) + newText + beforeContent.slice(idx + oldText.length);
  return {
    absFile,
    relPath,
    beforeContent,
    proposedContent,
    editedRange: { start: idx, end: idx + newText.length },
    isNewFile: false,
  };
}

/**
 * Detect indentation settings (tabs vs 2/4 spaces) from the existing file so
 * range formatting stays 100% consistent with the repository style.
 */
export function detectFileFormatSettings(referenceContent: string | null): ts.FormatCodeSettings {
  if (referenceContent === null || referenceContent.length === 0) {
    return HEAL_FORMAT_SETTINGS;
  }
  let tabLines = 0;
  let twoSpaceLines = 0;
  let fourSpaceLines = 0;
  for (const line of referenceContent.split("\n")) {
    if (line.startsWith("\t")) {
      tabLines += 1;
    } else if (/^ {4}\S/.test(line)) {
      fourSpaceLines += 1;
    } else if (/^ {2}\S/.test(line)) {
      twoSpaceLines += 1;
    }
  }
  if (tabLines > twoSpaceLines + fourSpaceLines && tabLines >= 3) {
    return { ...HEAL_FORMAT_SETTINGS, convertTabsToSpaces: false, indentSize: 4, tabSize: 4 };
  }
  const indentSize = fourSpaceLines > twoSpaceLines * 2 && fourSpaceLines >= 4 ? 4 : 2;
  return { ...HEAL_FORMAT_SETTINGS, convertTabsToSpaces: true, indentSize, tabSize: indentSize };
}

function buildCompactChangedLinesPreview(
  rawContent: string,
  healedContent: string,
  maxLines = 20,
): string | null {
  const rawLines = rawContent.split("\n");
  const healedLines = healedContent.split("\n");
  const rawCounts = new Map<string, number>();
  for (const line of rawLines) {
    rawCounts.set(line, (rawCounts.get(line) ?? 0) + 1);
  }
  const changed: string[] = [];
  for (let i = 0; i < healedLines.length; i += 1) {
    const text = healedLines[i];
    if (text === undefined) continue;
    const prevCount = rawCounts.get(text) ?? 0;
    if (prevCount > 0) {
      rawCounts.set(text, prevCount - 1);
      continue;
    }
    if (i === healedLines.length - 1 && text.length === 0) continue;
    changed.push(`  L${i + 1}: ${text.slice(0, 140)}`);
    if (changed.length >= maxLines) break;
  }
  return changed.length > 0 ? changed.join("\n") : null;
}

export function formatVfsAutoHealFeedback(
  relPath: string,
  fixes: readonly VfsAutoHealFix[],
  rawContent?: string,
  healedContent?: string,
  companionNotes?: readonly string[],
): string {
  const details = fixes
    .map((f) => {
      const codeTag = f.code !== undefined ? `${f.code} ` : "";
      return `L${f.line} ${codeTag}${f.summary}`;
    })
    .join("; ");
  const parts: string[] = [
    `[vfs-auto-heal] ${relPath}: auto-fixed ${fixes.length} issue(s) in VFS (${details}). Exact committed lines on disk (use these directly for any follow-up edit without re-reading):`,
  ];
  if (rawContent !== undefined && healedContent !== undefined) {
    const preview = buildCompactChangedLinesPreview(rawContent, healedContent, 20);
    if (preview !== null) {
      parts.push(preview);
    }
  }
  if (companionNotes !== undefined && companionNotes.length > 0) {
    for (const note of companionNotes) {
      parts.push(note);
    }
  }
  return parts.join("\n");
}

// ---------- Layer 1: Pure Structural Syntax Auto-Heal ----------

/**
 * Deterministically repairs unambiguous structural issues in memory:
 * 1. Mixed CRLF line endings introduced into an LF file -> normalized to LF.
 * 2. Missing single terminator (`;` or `,`) flagged by `TS1005`.
 * 3. Single unbalanced delimiter (`}`, `)`, `]` missing or stray extra closing delimiter).
 *
 * Strict guarantee: structural syntax edits are accepted ONLY if newly introduced
 * syntactic errors drop to `0`. Otherwise returns `null` (falling back to hard block).
 */
export function planStructuralSyntaxAutoHeal(
  fileName: string,
  beforeContent: string | null,
  proposedContent: string,
  completeSyntax = false,
): StructuralAutoHealResult | null {
  let candidate = proposedContent;
  const fixes: VfsAutoHealFix[] = [];

  // 1. Line-ending consistency (prevent CRLF creeping into LF files and breaking future edits)
  if (
    beforeContent !== null &&
    !beforeContent.includes("\r\n") &&
    candidate.includes("\r\n")
  ) {
    candidate = candidate.replaceAll("\r\n", "\n");
    fixes.push({
      category: "line_endings",
      line: 1,
      summary: "normalized CRLF -> LF to match file line endings",
    });
  }

  if (!JS_TS_EXT_RE.test(fileName)) {
    return fixes.length > 0 ? { healedContent: candidate, fixes } : null;
  }

  const initialIntroduced = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, candidate);
  if (initialIntroduced.length === 0) {
    return fixes.length > 0 ? { healedContent: candidate, fixes } : null;
  }

  // Every accepted step strictly reduces the new syntax error count.
  let working = candidate;
  const syntaxFixes: VfsAutoHealFix[] = [];

  for (let pass = 0; completeSyntax || pass < 2; pass += 1) {
    const currentErrors = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, working);
    if (currentErrors.length === 0) {
      break;
    }

    let repairedThisPass = false;

    if (completeSyntax) {
      const arrow = currentErrors.find(e => e.code === 1005 && e.message === "'=>' expected.");
      if (arrow) {
        const pos = lineColToOffset(working,arrow.line,arrow.column);
        if (working[pos] === ":" && /\bnew\s*\([^()]*\)\s*$/.test(working.slice(0,pos))) {
          const next = working.slice(0,pos)+" =>"+working.slice(pos+1);
          if (countNewlyIntroducedSyntaxErrors(fileName,beforeContent,next).length < currentErrors.length) {
            syntaxFixes.push({category:"terminator",code:"TS1005",line:arrow.line,
              summary:"Completed the constructor type with the required => token"});
            working = next;
            continue;
          }
        }
      }
    }

    // 2a. Unbalanced delimiter repair via ts.createScanner
    const unbal = findUnbalancedDelimiter(working);
    if (unbal !== null) {
      if (unbal.kind === "UnexpectedClose") {
        const off = lineColToOffset(working, unbal.line, unbal.column);
        if (working[off] === unbal.closeChar) {
          const next = working.slice(0, off) + working.slice(off + 1);
          const nextErrors = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, next);
          if (nextErrors.length < currentErrors.length) {
            working = next;
            syntaxFixes.push({
              category: "delimiter",
              code: "SYNTAX",
              line: unbal.line,
              summary: `removed stray closing '${unbal.closeChar}'`,
            });
            repairedThisPass = true;
          }
        }
      } else if (unbal.kind === "UnclosedOpen") {
        const expected = unbal.expectedClose;
        const firstErr = currentErrors[0];
        const candidateOffsets: number[] = [];
        if (firstErr !== undefined && firstErr.code === 1005) {
          candidateOffsets.push(lineColToOffset(working, firstErr.line, firstErr.column));
        }
        // Also try EOF (trimming trailing whitespace/newline cleanly)
        const trimmedEnd = working.trimEnd().length;
        if (!candidateOffsets.includes(trimmedEnd)) {
          candidateOffsets.push(trimmedEnd);
        }

        for (const insertOff of candidateOffsets) {
          const prefix = working.slice(0, insertOff);
          const suffix = working.slice(insertOff);
          const padBefore =
            expected === "}" && prefix.length > 0 && !prefix.endsWith("\n") && insertOff === trimmedEnd
              ? "\n"
              : "";
          const next = `${prefix}${padBefore}${expected}${suffix}`;
          const nextErrors = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, next);
          if (nextErrors.length < currentErrors.length) {
            working = next;
            syntaxFixes.push({
              category: "delimiter",
              code: "SYNTAX",
              line: offsetToLine(next, insertOff + padBefore.length),
              summary: `inserted missing '${expected}' (matching '${unbal.openChar}' at L${unbal.line})`,
            });
            repairedThisPass = true;
            break;
          }
        }
      }
    }

    // 2b. Missing single terminator (`;` or `,`) from TS1005
    if (!repairedThisPass) {
      const termErr = currentErrors.find(
        (e) =>
          e.code === 1005 &&
          (e.message === "';' expected." || e.message === "',' expected."),
      );
      if (termErr !== undefined) {
        const ch = termErr.message.startsWith("';'") ? ";" : ",";
        const off = lineColToOffset(working, termErr.line, termErr.column);
        const next = working.slice(0, off) + ch + working.slice(off);
        const nextErrors = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, next);
        if (nextErrors.length < currentErrors.length) {
          working = next;
          syntaxFixes.push({
            category: "terminator",
            code: "TS1005",
            line: termErr.line,
            summary: `inserted missing '${ch}'`,
          });
          repairedThisPass = true;
        }
      }
    }

    if (!repairedThisPass) {
      break;
    }
  }

  // Strict guarantee: ONLY accept structural syntax edits if 0 new syntax errors remain
  const finalErrors = countNewlyIntroducedSyntaxErrors(fileName, beforeContent, working);
  if (finalErrors.length > 0) {
    return null;
  }

  const allFixes = [...fixes, ...syntaxFixes];
  return allFixes.length > 0 ? { healedContent: working, fixes: allFixes } : null;
}

// ---------- Layer 2: Deterministic Semantic & Spelling Auto-Heal ----------

function diagFingerprint(code: number, message: string): string {
  return `${code}:${message}`;
}

function countBaselineDiagFingerprints(diags: readonly EnrichedDiagnostic[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const d of diags) {
    const fp = diagFingerprint(d.code, d.message);
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  return counts;
}

function filterSingleFileCodeFix(
  fix: ts.CodeFixAction,
  targetAbsFile: string,
): readonly TextSpanEdit[] | null {
  if (fix.changes.length !== 1) return null;
  const fc = fix.changes[0];
  if (fc === undefined || fc.fileName !== targetAbsFile || fc.textChanges.length === 0) {
    return null;
  }
  return fc.textChanges.map((tc) => ({
    start: tc.span.start,
    length: tc.span.length,
    newText: tc.newText,
  }));
}

function checkArchAllowedForCandidate(
  workspaceRoot: string,
  relPath: string,
  beforeContent: string | null,
  candidateContent: string,
  archRules: ParsedArchRules | undefined,
): boolean {
  if (archRules === undefined) return true;
  const ctx = loadArchPreGateContext(workspaceRoot);
  const decision = evaluateArchPreGate(
    relPath,
    beforeContent,
    candidateContent,
    archRules,
    ctx,
  );
  return decision.tag !== "Block";
}

function loadWorkspaceArchRulesSafe(workspaceRoot: string): ParsedArchRules | undefined {
  const cfgPath = join(workspaceRoot, ".wingbox", "config.yaml");
  if (!existsSync(cfgPath)) return undefined;
  try {
    const parsed = parseArchConfigYaml(readFileSync(cfgPath, "utf8"));
    return parsed.tag === "Ok" ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

function tryBuildTs2614DefaultImportEdit(
  content: string,
  diagLine: number,
  message: string,
): { readonly edit: TextSpanEdit; readonly summary: string } | null {
  const m = TS2614_DEFAULT_IMPORT_RE.exec(message);
  if (m === null || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    return null;
  }
  const memberName = m[2];
  const defaultName = m[3];
  const lineStart = lineColToOffset(content, diagLine, 1);
  const lineEndIdx = content.indexOf("\n", lineStart);
  const lineEnd = lineEndIdx === -1 ? content.length : lineEndIdx;
  const lineText = content.slice(lineStart, lineEnd);

  // Rewrite single-specifier named import: `import { Foo } from "..."` -> `import Foo from "..."`
  // or aliased: `import { Foo as Bar } from "..."` -> `import Bar from "..."`
  const singleNamedRe = new RegExp(
    `^(\\s*import\\s+)\\{\\s*${memberName}(?:\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*))?\\s*\\}(\\s+from\\s+['"][^'"]+['"]\\s*;?\\s*)$`,
  );
  const sm = singleNamedRe.exec(lineText);
  if (sm !== null && sm[1] !== undefined && sm[3] !== undefined) {
    const localName = sm[2] ?? defaultName;
    const replacement = `${sm[1]}${localName}${sm[3]}`;
    return {
      edit: { start: lineStart, length: lineEnd - lineStart, newText: replacement },
      summary: `import { ${memberName} } -> import ${localName}`,
    };
  }
  return null;
}

function spansOverlap(a: TextSpanEdit, b: TextSpanEdit): boolean {
  if (a.length === 0 && b.length === 0) {
    return a.start === b.start;
  }
  const aEnd = a.start + a.length;
  const bEnd = b.start + b.length;
  return a.start < bEnd && b.start < aEnd;
}

function countAllSemanticErrorsInOverlay(
  tsEngine: TsEngine,
  absFile: string,
  content: string,
): number {
  return tsEngine.withVirtualOverlay(absFile, content, (resolvedAbs, ls) => {
    const diags = ls.getSemanticDiagnostics(resolvedAbs);
    let count = 0;
    for (const d of diags) {
      if (d.category !== ts.DiagnosticCategory.Error) continue;
      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ").trim();
      if (isAmbientJestDomMatcherDiagnostic(resolvedAbs, d.code, msg)) continue;
      count += 1;
    }
    return count;
  });
}

function planSemanticVfsAutoHeal(params: {
  readonly workspaceRoot: string;
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly candidateContent: string;
  readonly tsEngine: TsEngine;
  readonly archRules?: ParsedArchRules;
  readonly registry: SemanticGateRegistry;
  readonly checkedImports: boolean;
}): { readonly healedContent: string; readonly fixes: readonly VfsAutoHealFix[] } | null {
  const {
    workspaceRoot,
    absFile,
    relPath,
    beforeContent,
    candidateContent,
    tsEngine,
    archRules,
    registry,
  } = params;

  if (!TS_ONLY_EXT_RE.test(relPath)) {
    return null;
  }

  // Baseline diagnostic counts on beforeContent
  const baselineCounts =
    beforeContent !== null
      ? (() => {
          const bRes = tsEngine.checkSnippet({
            file: absFile,
            content: beforeContent,
            includeWarnings: false,
            includeHints: false,
            maxDiagnostics: 50,
          });
          return bRes.tag === "Ok"
            ? countBaselineDiagFingerprints(bRes.value.diagnostics)
            : new Map<string, number>();
        })()
      : new Map<string, number>();

  const collected = tsEngine.withVirtualOverlay(absFile, candidateContent, (resolvedAbs, ls) => {
    const semantic = ls.getSemanticDiagnostics(resolvedAbs);
    const remainingBaseline = new Map<string, number>(baselineCounts);
    const chosenEdits: TextSpanEdit[] = [];
    const chosenFixes: VfsAutoHealFix[] = [];
    const seenMissingImportDescs = new Set<string>();
    const seenMissingImportSymbols = new Set<string>();

    for (const d of semantic) {
      if (chosenFixes.length >= MAX_SEMANTIC_FIXES_PER_EDIT) break;
      if (d.category !== ts.DiagnosticCategory.Error || d.start === undefined) continue;

      const msg = ts.flattenDiagnosticMessageText(d.messageText, " ").trim();
      if (isAmbientJestDomMatcherDiagnostic(resolvedAbs, d.code, msg)) continue;

      const fp = diagFingerprint(d.code, msg);
      const prev = remainingBaseline.get(fp) ?? 0;
      if (prev > 0) {
        remainingBaseline.set(fp, prev - 1);
        continue;
      }

      const start = d.start;
      const end = d.start + (d.length ?? 0);
      const line = offsetToLine(candidateContent, start);

      // Case M1: Unambiguous TS spelling typo (TS2551 / TS2552 / TS2724)
      if (SPELLING_CODES.has(d.code)) {
        let codeFixes: readonly ts.CodeFixAction[];
        try {
          codeFixes = ls.getCodeFixesAtPosition(
            resolvedAbs,
            start,
            end,
            [d.code],
            HEAL_FORMAT_SETTINGS,
            HEAL_USER_PREFERENCES,
          );
        } catch {
          continue;
        }
        const spellingFixes = codeFixes.filter(
          (f) => f.fixName === "spelling" || f.fixName === "fixSpelling",
        );
        if (spellingFixes.length !== 1 || spellingFixes[0] === undefined) {
          continue;
        }
        const edits = filterSingleFileCodeFix(spellingFixes[0], resolvedAbs);
        if (edits === null || edits.length !== 1 || edits[0] === undefined) {
          continue;
        }
        const edit = edits[0];
        const oldIdent = candidateContent.slice(edit.start, edit.start + edit.length);
        const newIdent = edit.newText;
        if (!isSafeSpellingAutoHeal(oldIdent, newIdent)) {
          continue;
        }
        if (chosenEdits.some((existing) => spansOverlap(existing, edit))) {
          continue;
        }
        chosenEdits.push(edit);
        chosenFixes.push({
          category: "spelling",
          code: `TS${d.code}`,
          line,
          summary: `spelling '${oldIdent}' -> '${newIdent}'`,
        });
        continue;
      }

      // Case M2: Default vs Named Import Mix-up (TS2614)
      if (d.code === 2614) {
        const direct = tryBuildTs2614DefaultImportEdit(candidateContent, line, msg);
        if (direct !== null && !chosenEdits.some((e) => spansOverlap(e, direct.edit))) {
          const testRes = applyFileTextEdits(candidateContent, [direct.edit]);
          if (
            testRes.tag === "Ok" &&
            checkArchAllowedForCandidate(workspaceRoot, relPath, beforeContent, testRes.value, archRules)
          ) {
            chosenEdits.push(direct.edit);
            chosenFixes.push({
              category: "default_import",
              code: "TS2614",
              line,
              summary: direct.summary,
            });
            continue;
          }
        }
        continue;
      }

      // Case M3: Single unambiguous arch-safe missing import (TS2304)
      if (d.code === 2304 && !params.checkedImports) {
        const missingSym = candidateContent.slice(start, end).trim();
        if (missingSym.length > 0 && seenMissingImportSymbols.has(missingSym)) {
          continue;
        }
        let codeFixes: readonly ts.CodeFixAction[];
        try {
          codeFixes = ls.getCodeFixesAtPosition(
            resolvedAbs,
            start,
            end,
            [2304],
            HEAL_FORMAT_SETTINGS,
            HEAL_USER_PREFERENCES,
          );
        } catch {
          continue;
        }
        const safeCandidates: Array<{
          readonly edits: readonly TextSpanEdit[];
          readonly description: string;
        }> = [];
        for (const f of codeFixes) {
          if (f.fixName !== "import") continue;
          const edits = filterSingleFileCodeFix(f, resolvedAbs);
          if (edits === null) continue;
          const preview = applyFileTextEdits(candidateContent, edits);
          if (preview.tag === "Err") continue;
          if (!checkArchAllowedForCandidate(workspaceRoot, relPath, beforeContent, preview.value, archRules)) {
            continue;
          }
          safeCandidates.push({ edits, description: f.description });
        }
        if (safeCandidates.length !== 1 || safeCandidates[0] === undefined) {
          continue;
        }
        const picked = safeCandidates[0];
        if (seenMissingImportDescs.has(picked.description)) {
          continue;
        }
        if (picked.edits.some((ne) => chosenEdits.some((ex) => spansOverlap(ex, ne)))) {
          continue;
        }
        seenMissingImportDescs.add(picked.description);
        if (missingSym.length > 0) {
          seenMissingImportSymbols.add(missingSym);
        }
        for (const e of picked.edits) {
          chosenEdits.push(e);
        }
        chosenFixes.push({
          category: "missing_import",
          code: "TS2304",
          line,
          summary: picked.description,
        });
      }
    }

    return { chosenEdits, chosenFixes };
  });

  if (collected.chosenEdits.length === 0 || collected.chosenFixes.length === 0) {
    return null;
  }

  const applied = applyFileTextEdits(candidateContent, collected.chosenEdits);
  if (applied.tag === "Err" || applied.value === candidateContent) {
    return null;
  }
  const healedContent = applied.value;

  // Mandatory Verification Gate 1: Zero new syntax errors
  if (countNewlyIntroducedSyntaxErrors(relPath, beforeContent, healedContent).length > 0) {
    return null;
  }

  // Mandatory Verification Gate 2: Passes architecture rules
  if (!checkArchAllowedForCandidate(workspaceRoot, relPath, beforeContent, healedContent, archRules)) {
    return null;
  }

  // Mandatory Verification Gate 3: Re-run SemanticPreCommitGate -> MUST have 0 remaining blocks!
  const verifySem = evaluateSemanticPreCommitGate(
    workspaceRoot,
    "write",
    { path: relPath, content: healedContent },
    {
      tsEngine,
      registry,
    },
  );
  if (verifySem.tag === "Ok" && verifySem.value.tag === "Block") {
    return null;
  }

  // Mandatory Verification Gate 4: Total TS semantic error count MUST strictly decrease (prevents TS2300 duplicate imports!)
  const beforeErrCount = countAllSemanticErrorsInOverlay(tsEngine, absFile, candidateContent);
  const afterErrCount = countAllSemanticErrorsInOverlay(tsEngine, absFile, healedContent);
  if (afterErrCount >= beforeErrCount) {
    return null;
  }

  return {
    healedContent,
    fixes: collected.chosenFixes,
  };
}

/**
 * Layer 3: In-process range-scoped formatting in VFS (zero external binaries, <2ms).
 * - Formats ONLY the edited range (for `edit`) or newly created file (`write` on new file)
 *   using the file's own detected indent style (2/4 spaces or tabs), so untouched lines
 *   of existing files are NEVER dirtied in git diff.
 * - Trims trailing whitespace on touched lines and preserves trailing EOF newline.
 */
export function planRangeFormatAutoHeal(params: {
  readonly absFile: string;
  readonly relPath: string;
  readonly beforeContent: string | null;
  readonly candidateContent: string;
  readonly editedRange: { readonly start: number; readonly end: number } | null;
  readonly isNewFile: boolean;
  readonly tsEngine?: TsEngine | null;
}): { readonly healedContent: string; readonly fixes: readonly VfsAutoHealFix[] } | null {
  const { absFile, relPath, beforeContent, candidateContent, editedRange, isNewFile, tsEngine } =
    params;
  if (editedRange === null) {
    return null;
  }

  let working = candidateContent;
  const start = Math.max(0, Math.min(editedRange.start, working.length));
  const end = Math.max(start, Math.min(editedRange.end, working.length));
  const formatSettings = detectFileFormatSettings(beforeContent);

  // 1. TS/JS range formatting via LanguageService.getFormattingEditsForRange (in-memory overlay)
  if (tsEngine !== undefined && tsEngine !== null && JS_TS_EXT_RE.test(relPath) && end > start) {
    const formattedRes = tsEngine.withVirtualOverlay(absFile, working, (resolvedAbs, ls) => {
      try {
        const edits = isNewFile
          ? ls.getFormattingEditsForDocument(resolvedAbs, formatSettings)
          : ls.getFormattingEditsForRange(resolvedAbs, start, end, formatSettings);
        if (edits.length === 0) return null;
        const spanEdits: TextSpanEdit[] = edits.map((tc) => ({
          start: tc.span.start,
          length: tc.span.length,
          newText: tc.newText,
        }));
        const applied = applyFileTextEdits(working, spanEdits);
        return applied.tag === "Ok" ? applied.value : null;
      } catch {
        return null;
      }
    });
    if (
      formattedRes !== null &&
      formattedRes !== working &&
      countNewlyIntroducedSyntaxErrors(relPath, beforeContent, formattedRes).length === 0
    ) {
      working = formattedRes;
    }
  }

  // 2. Trim trailing horizontal whitespace on touched lines only + ensure EOF newline consistency
  const lines = working.split("\n");
  const startLine = offsetToLine(working, start);
  const endLine = offsetToLine(working, Math.min(end, working.length));
  let trimmedSpaces = false;
  for (let ln = startLine; ln <= Math.min(endLine, lines.length); ln += 1) {
    const cur = lines[ln - 1];
    if (cur !== undefined) {
      const cleaned = cur.replace(/[ \t]+$/, "");
      if (cleaned !== cur) {
        lines[ln - 1] = cleaned;
        trimmedSpaces = true;
      }
    }
  }
  if (trimmedSpaces) {
    working = lines.join("\n");
  }

  const shouldHaveEofNewline =
    (beforeContent === null || beforeContent.endsWith("\n")) &&
    working.length > 0 &&
    !working.endsWith("\n");
  if (shouldHaveEofNewline) {
    working = `${working}\n`;
  }

  if (working === candidateContent) {
    return null;
  }

  return {
    healedContent: working,
    fixes: [
      {
        category: "format",
        line: startLine,
        summary: `reformatted edited range (L${startLine}-L${Math.max(startLine, endLine)})`,
      },
    ],
  };
}

// ---------- Combined Orchestrator ----------

/**
 * Evaluates a proposed `edit`/`write` purely in memory and returns a verified
 * `VfsAutoHealPlan` when deterministic structural (line endings, missing terminator,
 * single unbalanced delimiter), semantic (unambiguous spelling typo, TS2614 default
 * import, single arch-safe TS2304 missing import), or range-formatting fixes cleanly
 * resolve issues without introducing errors.
 *
 * Returns `null` whenever no heal is needed OR any ambiguity/error remains.
 */
export function planVfsAutoHealForEditWrite(
  workspaceRoot: string,
  toolName: "write" | "edit",
  args: unknown,
  options: VfsAutoHealOptions = {},
): VfsAutoHealPlan | null {
  if (!isVfsAutoHealEnabled()) {
    return null;
  }

  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const computed = computeProposedContents(canonicalRoot, toolName, args);
  if (computed === null) {
    return null;
  }

  const { absFile, relPath, beforeContent, proposedContent, editedRange, isNewFile } = computed;
  const enableSyntaxHeal = options.enableSyntaxHeal ?? true;
  const enableSemanticHeal = options.enableSemanticHeal ?? true;
  const enableInspectionHeal =
    (options.enableInspectionHeal ?? true) && readIdeEnv("VFS_INSPECTION_HEAL") !== "0";
  const enableRangeFormat = options.enableRangeFormat ?? true;

  let working = proposedContent;
  const allFixes: VfsAutoHealFix[] = [];
  const companionNotes: string[] = [];

  if (options.advisory && options.repairPublicImports && options.tsEngine && TS_ONLY_EXT_RE.test(relPath)) {
    const start = editedRange?.start ?? 0;
    const end = editedRange?.end ?? proposedContent.length;
    const raw = proposedContent.slice(start, end);
    if (hasModelFence(proposedContent, start, end) &&
        allowed(canonicalRoot, [relPath], options.respect_gitignore ?? true)) {
      const prefix = proposedContent.slice(0, start);
      const suffix = proposedContent.slice(end);
      const oldLength = (beforeContent?.length ?? 0) - start - suffix.length;
      const code = projectEdit(beforeContent ?? "", start, oldLength, raw);
      if (!code || collectLocalSyntaxErrors(relPath, prefix + code + suffix).length) {
        return { relPath, absFile, expectedRawContent: proposedContent, healedContent: proposedContent,
          needsInput: true, fixes: [], formatted: "Draft not saved. Return one complete TypeScript block for " + relPath };
      }
      working = prefix + code + suffix;
      allFixes.push({ category: "format", code: "MODEL_MARKDOWN", line: offsetToLine(working, start),
        summary: "extracted one Markdown code block in the virtual buffer" });
      const formatted = planRangeFormatAutoHeal({
        absFile, relPath, beforeContent, candidateContent: working, tsEngine: options.tsEngine,
        editedRange: { start, end: start + code.length }, isNewFile,
      });
      if (formatted && formatted.healedContent.startsWith(prefix) && formatted.healedContent.endsWith(suffix)) {
        working = formatted.healedContent;
        allFixes.push(...formatted.fixes);
      }
    }
  }

  // A delegated hole is a request for completion, not a literal identifier to persist.
  const unresolvedDraft = (): VfsAutoHealPlan | null => {
    if (!options.advisory || !options.repairPublicImports || !options.tsEngine ||
        !TS_ONLY_EXT_RE.test(relPath) || !/\b___\b/.test(working) ||
        !allowed(canonicalRoot,[relPath],options.respect_gitignore ?? true)) return null;
    const pos = options.tsEngine.withVirtualOverlay(absFile,working,(name,ls)=>
      ls.getSemanticDiagnostics(name).find(d=>[2304,2552,18004].includes(d.code) && d.start!==undefined &&
        working.slice(d.start,d.start+(d.length??0))==="___")?.start);
    if (pos===undefined) return null;
    const line=working.slice(0,pos).split("\n").length;
    const snippet=working.slice(Math.max(0,pos-60),pos+60).split("\n").find(s=>s.includes("___"));
    return {relPath,absFile,expectedRawContent:proposedContent,healedContent:working,fixes:allFixes,needsInput:true,
        formatted:DRAFT_NEEDS_INPUT+" at "+relPath+":"+line+" ("+snippet?.trim()+"). Retry the original edit with the missing expression."};
  };

  // Layer 1: Structural syntax + line-ending heal
  if (enableSyntaxHeal) {
    const structHeal = planStructuralSyntaxAutoHeal(relPath, beforeContent, working, options.repairPublicImports);
    if (structHeal !== null) {
      working = structHeal.healedContent;
      allFixes.push(...structHeal.fixes);
    }
  }

  // If syntax errors still remain after Layer 1, never proceed to semantic heal
  if (countNewlyIntroducedSyntaxErrors(relPath, beforeContent, working).length > 0) {
    return unresolvedDraft();
  }

  // Load workspace arch rules once if not supplied
  const archRules = options.archRules ?? loadWorkspaceArchRulesSafe(canonicalRoot);

  // Validate the public path first, then infer against the corrected buffer.
  if (!checkArchAllowedForCandidate(canonicalRoot, relPath, beforeContent, working, archRules)) {
    if (!options.repairPublicImports || !options.tsEngine || !archRules) {
      return unresolvedDraft();
    }
    const repair = repairPublicImport(
      canonicalRoot, relPath, beforeContent, working, archRules, options.tsEngine, options.respect_gitignore,
    );
    if (!repair || !checkArchAllowedForCandidate(canonicalRoot, relPath, beforeContent, repair.content, archRules)) {
      // The advisory transaction still reports the violation on the decoded source.
      if (options.advisory && allFixes.some(f => f.code === "MODEL_MARKDOWN")) {
        return unresolvedDraft() ?? { relPath, absFile, expectedRawContent: proposedContent, healedContent: working,
          fixes: allFixes, formatted: formatVfsAutoHealFeedback(relPath, allFixes, proposedContent, working) };
      }
      return unresolvedDraft();
    }
    const fixes: VfsAutoHealFix[] = [{
      category: "public_import", code: "ARCH004", line: repair.line,
      summary: `Replaced ${repair.previous} with ${repair.entry} because the module requires its public entrypoint (same named exports)`,
    }];
    working = repair.content;
    allFixes.push(...fixes);
  }

  if (options.repairPublicImports && /\.(py|go)$/.test(relPath) &&
    allowed(canonicalRoot,[relPath],options.respect_gitignore ?? true)) {
    const plan = completeLanguageImports(canonicalRoot,relPath,beforeContent ?? "",working,options.respect_gitignore ?? true,options.advisory);
    if (plan && checkArchAllowedForCandidate(canonicalRoot,relPath,beforeContent,plan.content,archRules) &&
        !countNewlyIntroducedSyntaxErrors(relPath,beforeContent,plan.content).length) {
      working = plan.content;
      allFixes.push(...plan.fixes);
    }
  }

  if (options.repairPublicImports && options.tsEngine && archRules) {
    const result = recoverNamedBindings(canonicalRoot, relPath, beforeContent, working, archRules,
      options.tsEngine, options.respect_gitignore, options.initialSource);
    if (result && checkArchAllowedForCandidate(canonicalRoot, relPath, beforeContent, result.content, archRules)) {
      working = result.content;
      allFixes.push(...result.fixes);
    }
  }

  const complete = options.repairPublicImports && options.tsEngine &&
    readIdeEnv("PREDICTIVE_TYPE_VFS") !== "0" && TS_ONLY_EXT_RE.test(relPath);
  if (complete && options.tsEngine) {
    const plan = completeEdit(canonicalRoot,relPath,working,options.tsEngine,archRules,options.respect_gitignore,
      options.advisory ? beforeContent ?? "" : undefined);
    if (plan) {
      working = plan.content;
      allFixes.push(...plan.fixes);
    }
  }
  const draft = unresolvedDraft();
  if (draft) return draft;
  if (options.repairPublicImports && allFixes.length) {
    return {relPath,absFile,expectedRawContent:proposedContent,healedContent:working,fixes:allFixes,
      formatted:formatVfsAutoHealFeedback(relPath,allFixes,proposedContent,working)};
  }

  // Layer 2a: Curry-Howard predictive type inference in VFS (unique prefix+type bindings & typed holes)
  if (
    enableSemanticHeal && !complete &&
    readIdeEnv("PREDICTIVE_TYPE_VFS") !== "0" &&
    options.tsEngine !== undefined &&
    options.tsEngine !== null &&
    TS_ONLY_EXT_RE.test(relPath)
  ) {
    const predRes = options.tsEngine.withVirtualOverlay(absFile, working, (resolvedAbs, ls) => {
      const program = ls.getProgram();
      if (program === undefined) return null;
      const beforeErrCount = ls
        .getSemanticDiagnostics(resolvedAbs)
        .filter((d) => d.category === ts.DiagnosticCategory.Error).length;
      if (beforeErrCount === 0) return null;
      const planRes = planPredictiveTypeInference(program, resolvedAbs, relPath);
      if (planRes.tag === "Err" || planRes.value.deterministicEdits.length === 0) return null;
      return { beforeErrCount, edits: planRes.value.deterministicEdits };
    });

    if (predRes !== null && predRes.edits.length > 0) {
      const nonOverlapping: TextSpanEdit[] = [];
      const predFixes: VfsAutoHealFix[] = [];
      for (const item of predRes.edits) {
        if (nonOverlapping.some((e) => spansOverlap(e, item.edit))) continue;
        nonOverlapping.push(item.edit);
        predFixes.push({
          category: "predictive_type_inference",
          code: item.kind === "typed_hole_synthesis" ? "TYPE_HOLE" : "TYPE_INFER",
          line: item.line,
          summary: item.summary,
        });
      }
      if (nonOverlapping.length > 0) {
        const applied = applyFileTextEdits(working, nonOverlapping);
        if (
          applied.tag === "Ok" &&
          applied.value !== working &&
          countNewlyIntroducedSyntaxErrors(relPath, beforeContent, applied.value).length === 0
        ) {
          const afterErrCount = options.tsEngine.withVirtualOverlay(
            absFile,
            applied.value,
            (resolvedAbs, ls) =>
              ls
                .getSemanticDiagnostics(resolvedAbs)
                .filter((d) => d.category === ts.DiagnosticCategory.Error).length,
          );
          if (afterErrCount < predRes.beforeErrCount) {
            working = applied.value;
            allFixes.push(...predFixes);
          }
        }
      }
    }
  }

  // Layer 2: Semantic & spelling auto-heal (only when SemanticPreCommitGate would block)
  if (enableSemanticHeal && options.tsEngine !== undefined && options.tsEngine !== null) {
    const registry = options.registry ?? createDefaultSemanticGateRegistry();
    const semCheck = evaluateSemanticPreCommitGate(
      canonicalRoot,
      "write",
      { path: relPath, content: working },
      { tsEngine: options.tsEngine, registry },
    );
    if (semCheck.tag === "Ok" && semCheck.value.tag === "Block") {
      const semHeal = planSemanticVfsAutoHeal({
        workspaceRoot: canonicalRoot,
        absFile,
        relPath,
        beforeContent,
        candidateContent: working,
        tsEngine: options.tsEngine,
        ...(archRules !== undefined ? { archRules } : {}),
        registry,
        checkedImports: Boolean(complete && archRules?.publicExports.length),
      });
      if (semHeal === null) {
        return null;
      }
      working = semHeal.healedContent;
      allFixes.push(...semHeal.fixes);
    }
  }

  // Layer 2b: Deterministic unambiguous inspection auto-heal (REACT001, REACT005, exact INSP003)
  if (enableInspectionHeal) {
    const inspHeal = planInspectionVfsAutoHeal({
      workspaceRoot: canonicalRoot,
      absFile,
      relPath,
      beforeContent,
      candidateContent: working,
      ...(options.tsEngine !== undefined ? { tsEngine: options.tsEngine } : {}),
      ...(options.memGraph !== undefined ? { memGraph: options.memGraph } : {}),
      ...(archRules !== undefined ? { archRules } : {}),
      ...(options.registry !== undefined ? { registry: options.registry } : {}),
      ...(options.candidateConstantPaths !== undefined
        ? { candidateConstantPaths: options.candidateConstantPaths }
        : {}),
    });
    if (inspHeal !== null) {
      working = inspHeal.healedContent;
      allFixes.push(...inspHeal.fixes);
      companionNotes.push(...inspHeal.companionNotes);
    }
  }

  // Layer 3: In-VFS range formatting on the edited slice / newly created file
  if (enableRangeFormat && editedRange !== null) {
    let adjustedStart = editedRange.start;
    let adjustedEnd = Math.min(
      working.length,
      Math.max(editedRange.start, editedRange.end + (working.length - proposedContent.length)),
    );
    if (!isNewFile && working !== proposedContent) {
      const origSuffix = proposedContent.slice(editedRange.end);
      if (origSuffix.length > 0 && working.endsWith(origSuffix)) {
        adjustedEnd = working.length - origSuffix.length;
      }
      const anchor = proposedContent.slice(Math.max(0, editedRange.start - 40), editedRange.start);
      if (anchor.length > 0) {
        const anchorIdx = working.lastIndexOf(anchor, adjustedEnd);
        if (anchorIdx !== -1) {
          adjustedStart = anchorIdx + anchor.length;
        }
      }
      if (adjustedEnd < adjustedStart) {
        adjustedEnd = adjustedStart;
      }
    }
    const fmtHeal = planRangeFormatAutoHeal({
      absFile,
      relPath,
      beforeContent,
      candidateContent: working,
      editedRange: { start: adjustedStart, end: adjustedEnd },
      isNewFile,
      tsEngine: options.tsEngine,
    });
    if (fmtHeal !== null) {
      working = fmtHeal.healedContent;
      allFixes.push(...fmtHeal.fixes);
    }
  }

  if (allFixes.length === 0 || working === proposedContent) {
    return null;
  }

  return {
    relPath,
    absFile,
    expectedRawContent: proposedContent,
    healedContent: working,
    fixes: allFixes,
    formatted: formatVfsAutoHealFeedback(
      relPath,
      allFixes,
      proposedContent,
      working,
      companionNotes,
    ),
  };
}
