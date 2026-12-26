// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import {
  EDIT_WRITE_BLOCK_PREFIX,
  type PreToolGateDecision,
} from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot, type EnrichedDiagnostic } from "./protocol.ts";
import { checkPythonFileSanity, isPythonFilePath } from "./python-sanity.ts";
import { Ok, type Result } from "./result.ts";
import { resolveWorkspaceFile, type TsEngine } from "./ts-engine.ts";
import { isTestFilePath } from "./wingbox-impact.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

// ---------- Public Types & Pluggable Rule Registry ----------

export interface SemanticGateFinding {
  readonly ruleId: string;
  readonly code: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly suggestion?: string;
  readonly fingerprint: string;
}

export interface SemanticRuleContext {
  readonly workspaceRoot: string;
  readonly absFile: string;
  readonly relPath: string;
  readonly previousContent: string | null;
  readonly proposedContent: string;
  readonly isBarrelFile: boolean;
  readonly isTestFile: boolean;
  readonly tsEngine: TsEngine | null;
  readonly baselineDiagnostics: readonly EnrichedDiagnostic[];
  readonly proposedDiagnostics: readonly EnrichedDiagnostic[];
}

export interface SemanticGateRule {
  readonly id: string;
  readonly description: string;
  readonly evaluate: (ctx: SemanticRuleContext) => readonly SemanticGateFinding[];
}

export interface SemanticGateError {
  readonly kind: "IoError";
  readonly message: string;
}

export interface EvaluateSemanticGateOptions {
  readonly tsEngine: TsEngine | null;
  readonly registry?: SemanticGateRegistry;
  readonly maxFindings?: number;
}

// ---------- Constants & Pure Helpers ----------

const TS_SEMANTIC_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const BARREL_FILE_RE = /(?:^|\/)(?:index\.(?:ts|tsx|mts|cts|js|jsx)|__init__\.py)$/i;
const ASSET_SPECIFIER_RE = /\.(?:css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|json|md|txt|wasm|raw)(?:\?.*)?$/i;
const RUNTIME_BUILTIN_SPECIFIER_RE = /^(?:bun:|node:)/;
const QUOTED_MODULE_RE = /['"]([^'"]+)['"]/;
const DEFAULT_MAX_FINDINGS = 4;

export function isSemanticGateEnabled(): boolean {
  return process.env["AILERON_IDE_SEMANTIC_GATE"] !== "0";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function diagFingerprint(d: EnrichedDiagnostic): string {
  return `${d.code}:${d.message}`;
}

function countByFingerprint(diags: readonly EnrichedDiagnostic[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const d of diags) {
    const fp = diagFingerprint(d);
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  return counts;
}

function selectNewlyIntroducedDiagnostics(
  baseline: readonly EnrichedDiagnostic[],
  proposed: readonly EnrichedDiagnostic[],
  codes: ReadonlySet<number>,
): readonly EnrichedDiagnostic[] {
  const baselineCounts = new Map<string, number>(countByFingerprint(baseline));
  const introduced: EnrichedDiagnostic[] = [];

  for (const d of proposed) {
    if (d.severity !== "error" || !codes.has(d.code)) {
      continue;
    }
    const fp = diagFingerprint(d);
    const prevCount = baselineCounts.get(fp) ?? 0;
    if (prevCount > 0) {
      baselineCounts.set(fp, prevCount - 1);
      continue;
    }
    introduced.push(d);
  }
  return introduced;
}

function extractModuleSpecifierFromMessage(message: string): string | null {
  const match = QUOTED_MODULE_RE.exec(message);
  return match !== null && match[1] !== undefined ? match[1] : null;
}

function isUnfixableRuntimeBuiltinModule(workspaceRoot: string, specifier: string): boolean {
  if (!RUNTIME_BUILTIN_SPECIFIER_RE.test(specifier)) {
    return false;
  }
  const typesPkg = specifier.startsWith("bun:") ? "@types/bun" : "@types/node";
  return !existsSync(join(workspaceRoot, "node_modules", typesPkg));
}

/**
 * Queries TsEngine's TypeChecker for actual exported symbols of the module referenced
 * in a broken import diagnostic (TS2305 / TS2459 / TS2614 / TS2724) so the agent gets
 * real, verifiable symbol names in the block message.
 */
function lookupModuleExports(
  engine: TsEngine | null,
  containingAbsFile: string,
  specifier: string,
  limit = 10,
): readonly string[] {
  if (engine === null || specifier.length === 0) return [];
  const program = engine.getProgram();
  if (program === undefined) return [];
  const sourceFile = program.getSourceFile(containingAbsFile);
  if (sourceFile === undefined) return [];

  const checker = program.getTypeChecker();
  const resolved = ts.resolveModuleName(
    specifier,
    containingAbsFile,
    program.getCompilerOptions(),
    ts.sys,
  );
  const targetFileName = resolved.resolvedModule?.resolvedFileName;
  if (targetFileName === undefined) return [];

  const targetSf = program.getSourceFile(targetFileName);
  if (targetSf === undefined) return [];
  const modSymbol = checker.getSymbolAtLocation(targetSf);
  if (modSymbol === undefined) return [];

  const exports = checker.getExportsOfModule(modSymbol);
  const names: string[] = [];
  for (const sym of exports) {
    const name = sym.getName();
    if (!name.startsWith("__") && name !== "default") {
      names.push(name);
    }
    if (names.length >= limit) break;
  }
  return names;
}

// ---------- Built-in Semantic Gate Rules ----------

const SEM001_CODES: ReadonlySet<number> = new Set<number>([2304, 2552]);
const SEM002_CODES: ReadonlySet<number> = new Set<number>([2305, 2459, 2614, 2724]);
const SEM003_CODES: ReadonlySet<number> = new Set<number>([2339, 2551]);
const SEM004_CODES: ReadonlySet<number> = new Set<number>([2307]);
const CANNOT_FIND_NAME_RE = /Cannot find name ['"]([^'"]+)['"]/;
const MEMBER_ON_TYPE_RE = /does not exist on type ['"]([^'"]+)['"]/;

function parseQuickSourceFile(fileName: string, content: string): ts.SourceFile {
  const scriptKind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, false, scriptKind);
}

/**
 * Collects class/interface/type-alias/enum names declared directly in the file being edited.
 * Used by SEM003 so top-down multi-step edits or same-file field/method renames
 * (e.g. calling `this.setDurationMs()` before adding `private setDurationMs()`, or renaming
 * `this.lastChunkSequence` -> `this.sequence` across two edits) never deadlock PreToolUse.
 * Errors on external/imported types remain hard-blocked.
 */
function collectSameFileDeclaredTypeNames(fileName: string, content: string): ReadonlySet<string> {
  const sf = parseQuickSourceFile(fileName, content);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node)) &&
      node.name !== undefined
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * Collects local identifier names declared in `previousContent` (const/let/var, function,
 * class, parameter, destructured bindings) so SEM001 can distinguish a 2-step removal/rename
 * of an existing local variable from a genuinely hallucinated brand-new symbol.
 */
function collectDeclaredIdentifiers(fileName: string, content: string): ReadonlySet<string> {
  const sf = parseQuickSourceFile(fileName, content);
  const names = new Set<string>();
  const recordBindingName = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) {
      names.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) {
          recordBindingName(el.name);
        }
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      recordBindingName(node.name);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node)) &&
      node.name !== undefined
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * Computes the 1-based line numbers in `proposedContent` that were actually modified
 * relative to `previousContent` (prefix/suffix trim).
 */
function computeChangedProposedLineRange(
  previousContent: string,
  proposedContent: string,
): { readonly startLine: number; readonly endLine: number } | null {
  const prevLines = previousContent.split("\n");
  const nextLines = proposedContent.split("\n");
  let prefix = 0;
  const minLen = Math.min(prevLines.length, nextLines.length);
  while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prevLines.length - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const startLine = prefix + 1;
  const endLine = nextLines.length - suffix;
  if (startLine > endLine) {
    // Pure deletion with no added/modified lines in proposedContent
    return { startLine, endLine: startLine - 1 };
  }
  return { startLine, endLine };
}

/**
 * SEM001: Blocks newly introduced non-existent identifiers / components / hooks (TS2304 / TS2552).
 * Allows untouched downstream references to a local identifier that existed in `previousContent`
 * and was just removed/renamed in another hunk (2-step local variable refactor), letting `afterEdit`
 * surface the follow-up TS diagnostic without deadlocking.
 */
export const nonExistentSymbolRule: SemanticGateRule = {
  id: "SEM001",
  description: "Rejects newly introduced non-existent symbols (TS2304/TS2552)",
  evaluate: (ctx) => {
    const introduced = selectNewlyIntroducedDiagnostics(
      ctx.baselineDiagnostics,
      ctx.proposedDiagnostics,
      SEM001_CODES,
    );
    if (introduced.length === 0) return [];
    const prevDeclared =
      ctx.previousContent !== null
        ? collectDeclaredIdentifiers(ctx.relPath, ctx.previousContent)
        : null;
    const changedRange =
      ctx.previousContent !== null
        ? computeChangedProposedLineRange(ctx.previousContent, ctx.proposedContent)
        : null;

    const findings: SemanticGateFinding[] = [];
    for (const d of introduced) {
      if (prevDeclared !== null && changedRange !== null) {
        const nameMatch = CANNOT_FIND_NAME_RE.exec(d.message);
        const missingName = nameMatch?.[1];
        const outsideChangedHunk =
          d.line < changedRange.startLine || d.line > changedRange.endLine;
        if (missingName !== undefined && prevDeclared.has(missingName) && outsideChangedHunk) {
          continue;
        }
      }
      findings.push({
        ruleId: "SEM001",
        code: `TS${d.code}`,
        line: d.line,
        column: d.column,
        message: d.message,
        ...(d.hint !== undefined && d.hint.length > 0 ? { suggestion: d.hint } : {}),
        fingerprint: `SEM001:${diagFingerprint(d)}`,
      });
    }
    return findings;
  },
};

/**
 * SEM002: Blocks newly introduced non-existent exported members (TS2305 / TS2459 / TS2614 / TS2724)
 * and enriches the block with real exported names from the target module.
 * Allows relative `./` re-exports in barrel files (`index.ts`) so multi-file creation order never deadlocks.
 */
export const nonExistentExportRule: SemanticGateRule = {
  id: "SEM002",
  description: "Rejects newly introduced non-existent module exports (TS2305/TS2459/TS2614/TS2724)",
  evaluate: (ctx) => {
    const introduced = selectNewlyIntroducedDiagnostics(
      ctx.baselineDiagnostics,
      ctx.proposedDiagnostics,
      SEM002_CODES,
    );
    const findings: SemanticGateFinding[] = [];
    for (const d of introduced) {
      const specifier = extractModuleSpecifierFromMessage(d.message);
      // Allow barrel re-export of a relative sibling symbol being created in the next edit
      if (ctx.isBarrelFile && d.code === 2305 && specifier !== null && specifier.startsWith(".")) {
        continue;
      }
      const realExports =
        specifier !== null ? lookupModuleExports(ctx.tsEngine, ctx.absFile, specifier, 10) : [];
      const suggestion =
        realExports.length > 0
          ? `real exports from '${specifier}': ${realExports.join(", ")}`
          : d.hint;
      findings.push({
        ruleId: "SEM002",
        code: `TS${d.code}`,
        line: d.line,
        column: d.column,
        message: d.message,
        ...(suggestion !== undefined && suggestion.length > 0 ? { suggestion } : {}),
        fingerprint: `SEM002:${diagFingerprint(d)}`,
      });
    }
    return findings;
  },
};

/**
 * SEM003: Blocks newly introduced hallucinated properties/methods on external/imported types
 * (TS2339 / TS2551), attaching the real valid type members discovered by TsEngine.
 * Skips types declared in the SAME file being edited so multi-step same-file refactors
 * (field/method renames or top-down helper additions) never deadlock PreToolUse.
 */
export const nonExistentMemberRule: SemanticGateRule = {
  id: "SEM003",
  description: "Rejects newly introduced non-existent properties/methods on external types (TS2339/TS2551)",
  evaluate: (ctx) => {
    const introduced = selectNewlyIntroducedDiagnostics(
      ctx.baselineDiagnostics,
      ctx.proposedDiagnostics,
      SEM003_CODES,
    );
    if (introduced.length === 0) return [];
    const sameFileTypes = collectSameFileDeclaredTypeNames(ctx.relPath, ctx.proposedContent);
    const findings: SemanticGateFinding[] = [];
    for (const d of introduced) {
      const typeMatch = MEMBER_ON_TYPE_RE.exec(d.message);
      const rawTypeName = typeMatch?.[1];
      const baseTypeName = rawTypeName?.split("<")[0]?.trim();
      // Skip same-file types and composite union/intersection types (`A | B`, `A & B`)
      // so discriminated-union narrowing or multi-file intersection edits never deadlock PreToolUse.
      if (
        rawTypeName !== undefined &&
        (rawTypeName.includes(" | ") ||
          rawTypeName.includes(" & ") ||
          (baseTypeName !== undefined && sameFileTypes.has(baseTypeName)))
      ) {
        continue;
      }
      findings.push({
        ruleId: "SEM003",
        code: `TS${d.code}`,
        line: d.line,
        column: d.column,
        message: d.message,
        ...(d.hint !== undefined && d.hint.length > 0 ? { suggestion: d.hint } : {}),
        fingerprint: `SEM003:${diagFingerprint(d)}`,
      });
    }
    return findings;
  },
};

/**
 * SEM004: Blocks newly introduced unresolvable module paths (TS2307),
 * ignoring ambient runtime builtins (`bun:*`, `node:*` when @types absent) and static assets (`.scss`, `.svg`).
 */
export const unresolvableImportRule: SemanticGateRule = {
  id: "SEM004",
  description: "Rejects newly introduced unresolvable module specifiers (TS2307)",
  evaluate: (ctx) => {
    const introduced = selectNewlyIntroducedDiagnostics(
      ctx.baselineDiagnostics,
      ctx.proposedDiagnostics,
      SEM004_CODES,
    );
    const findings: SemanticGateFinding[] = [];
    for (const d of introduced) {
      const specifier = extractModuleSpecifierFromMessage(d.message);
      if (specifier !== null) {
        if (ASSET_SPECIFIER_RE.test(specifier)) continue;
        if (isUnfixableRuntimeBuiltinModule(ctx.workspaceRoot, specifier)) continue;
        if (ctx.isBarrelFile && specifier.startsWith(".")) continue;
      }
      findings.push({
        ruleId: "SEM004",
        code: `TS${d.code}`,
        line: d.line,
        column: d.column,
        message: d.message,
        ...(d.hint !== undefined && d.hint.length > 0 ? { suggestion: d.hint } : {}),
        fingerprint: `SEM004:${diagFingerprint(d)}`,
      });
    }
    return findings;
  },
};

/**
 * SEM005: Blocks newly introduced broken Python relative imports (`from .sibling import missing_symbol`)
 * on non-barrel `.py` files without touching disk.
 */
export const pythonBrokenRelativeImportRule: SemanticGateRule = {
  id: "SEM005",
  description: "Rejects newly introduced broken Python relative imports in non-barrel modules",
  evaluate: (ctx) => {
    if (!isPythonFilePath(ctx.relPath) || ctx.isBarrelFile) {
      return [];
    }
    const baselineRes =
      ctx.previousContent !== null
        ? checkPythonFileSanity(ctx.workspaceRoot, ctx.relPath, {
            sourceOverride: ctx.previousContent,
          })
        : Ok([]);
    const proposedRes = checkPythonFileSanity(ctx.workspaceRoot, ctx.relPath, {
      sourceOverride: ctx.proposedContent,
    });
    if (proposedRes.tag !== "Ok") {
      return [];
    }
    const baselineSet = new Set<string>(
      baselineRes.tag === "Ok" ? baselineRes.value.map((d) => `${d.code}:${d.message}`) : [],
    );
    const findings: SemanticGateFinding[] = [];
    for (const d of proposedRes.value) {
      const fp = `${d.code}:${d.message}`;
      if (baselineSet.has(fp)) continue;
      findings.push({
        ruleId: "SEM005",
        code: d.code,
        line: d.line,
        column: 1,
        message: d.message,
        fingerprint: `SEM005:${fp}`,
      });
    }
    return findings;
  },
};

// ---------- Pluggable Semantic Gate Rule Registry ----------

export class SemanticGateRegistry {
  private readonly rules = new Map<string, SemanticGateRule>();

  constructor(initialRules: readonly SemanticGateRule[] = []) {
    for (const rule of initialRules) {
      this.rules.set(rule.id, rule);
    }
  }

  register(rule: SemanticGateRule): void {
    this.rules.set(rule.id, rule);
  }

  unregister(ruleId: string): boolean {
    return this.rules.delete(ruleId);
  }

  list(): readonly SemanticGateRule[] {
    return [...this.rules.values()];
  }

  evaluate(ctx: SemanticRuleContext): readonly SemanticGateFinding[] {
    const all: SemanticGateFinding[] = [];
    const seen = new Set<string>();
    for (const rule of this.rules.values()) {
      for (const finding of rule.evaluate(ctx)) {
        if (!seen.has(finding.fingerprint)) {
          seen.add(finding.fingerprint);
          all.push(finding);
        }
      }
    }
    return all;
  }
}

export function createDefaultSemanticGateRegistry(): SemanticGateRegistry {
  return new SemanticGateRegistry([
    nonExistentSymbolRule,
    nonExistentExportRule,
    nonExistentMemberRule,
    unresolvableImportRule,
    pythonBrokenRelativeImportRule,
  ]);
}

// ---------- Formatting & Workspace Evaluation ----------

export function formatSemanticGateBlock(
  relPath: string,
  findings: readonly SemanticGateFinding[],
  maxFindings = DEFAULT_MAX_FINDINGS,
): string {
  const shown = findings.slice(0, Math.max(1, maxFindings));
  const lines = shown.map((f) => {
    const loc = `${relPath}:${f.line}:${f.column}`;
    const tip = f.suggestion !== undefined ? ` -> ${f.suggestion}` : "";
    return `  - [${f.ruleId}/${f.code}] ${loc}: ${f.message}${tip}`;
  });
  const extra =
    findings.length > shown.length ? `\n  (+${findings.length - shown.length} more semantic error(s))` : "";
  return (
    `${EDIT_WRITE_BLOCK_PREFIX}semantic-gate rejected ${findings.length} newly introduced nonexistent symbol/import error(s) before writing to disk:\n` +
    lines.join("\n") +
    extra +
    "\nFix the symbol/import name using real workspace exports or types, then retry."
  );
}

export function resolveProposedEditWriteContent(
  workspaceRoot: string,
  toolName: "write" | "edit",
  args: unknown,
): {
  readonly absFile: string;
  readonly relPath: string;
  readonly previousContent: string | null;
  readonly proposedContent: string;
} | null {
  if (!isRecord(args) || typeof args["path"] !== "string" || args["path"].trim().length === 0) {
    return null;
  }
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const rawPath = args["path"];
  const rawAbs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(canonicalRoot, rawPath);
  const absFile = resolveWorkspaceFile(canonicalRoot, rawAbs);
  const relPath = normalizePosixRelPath(relative(canonicalRoot, absFile));
  if (relPath.length === 0 || relPath.startsWith("..")) {
    return null;
  }

  let previousContent: string | null = null;
  if (existsSync(absFile)) {
    try {
      previousContent = readFileSync(absFile, "utf8");
    } catch {
      previousContent = null;
    }
  }

  if (toolName === "write") {
    if (typeof args["content"] !== "string") return null;
    return {
      absFile,
      relPath,
      previousContent,
      proposedContent: args["content"],
    };
  }

  if (typeof args["oldText"] !== "string" || typeof args["newText"] !== "string") {
    return null;
  }
  const oldText = args["oldText"];
  const newText = args["newText"];
  if (oldText.length === 0 || previousContent === null) {
    return null;
  }
  const firstIdx = previousContent.indexOf(oldText);
  if (firstIdx < 0) return null;
  const secondIdx = previousContent.indexOf(oldText, firstIdx + 1);
  if (secondIdx >= 0) return null;

  return {
    absFile,
    relPath,
    previousContent,
    proposedContent:
      previousContent.slice(0, firstIdx) + newText + previousContent.slice(firstIdx + oldText.length),
  };
}

/**
 * Evaluates all registered semantic pre-commit rules in-memory over the proposed edit/write
 * WITHOUT modifying disk. Uses TsEngine's ephemeral overlay (`checkSnippet`) so rejected edits
 * leave zero bytes written on disk.
 */
export function evaluateSemanticPreCommitGate(
  workspaceRoot: string,
  toolName: "write" | "edit",
  args: unknown,
  options: EvaluateSemanticGateOptions,
): Result<SemanticGateError, PreToolGateDecision> {
  if (!isSemanticGateEnabled()) {
    return Ok({ tag: "Allow" });
  }
  const resolved = resolveProposedEditWriteContent(workspaceRoot, toolName, args);
  if (resolved === null) {
    return Ok({ tag: "Allow" });
  }

  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const isTsFile = TS_SEMANTIC_EXT_RE.test(resolved.absFile);
  const isPyFile = isPythonFilePath(resolved.relPath);
  const registry = options.registry ?? createDefaultSemanticGateRegistry();

  if (!isTsFile && !isPyFile && registry.list().every((r) => r.id.startsWith("SEM00"))) {
    return Ok({ tag: "Allow" });
  }

  let baselineDiagnostics: readonly EnrichedDiagnostic[] = [];
  let proposedDiagnostics: readonly EnrichedDiagnostic[] = [];

  if (isTsFile && options.tsEngine !== null) {
    if (resolved.previousContent !== null) {
      const baseRes = options.tsEngine.checkSnippet({
        file: resolved.absFile,
        content: resolved.previousContent,
        includeWarnings: false,
        includeHints: false,
        maxDiagnostics: 40,
      });
      if (baseRes.tag === "Ok") {
        baselineDiagnostics = baseRes.value.diagnostics;
      }
    }
    const propRes = options.tsEngine.checkSnippet({
      file: resolved.absFile,
      content: resolved.proposedContent,
      includeWarnings: false,
      includeHints: true,
      maxDiagnostics: 40,
    });
    if (propRes.tag === "Ok") {
      proposedDiagnostics = propRes.value.diagnostics;
    }
  }

  const ctx: SemanticRuleContext = {
    workspaceRoot: canonicalRoot,
    absFile: resolved.absFile,
    relPath: resolved.relPath,
    previousContent: resolved.previousContent,
    proposedContent: resolved.proposedContent,
    isBarrelFile: BARREL_FILE_RE.test(resolved.relPath) || basename(resolved.relPath) === "index.ts",
    isTestFile: isTestFilePath(resolved.relPath),
    tsEngine: options.tsEngine,
    baselineDiagnostics,
    proposedDiagnostics,
  };

  const findings = registry.evaluate(ctx);
  if (findings.length === 0) {
    return Ok({ tag: "Allow" });
  }

  return Ok({
    tag: "Block",
    gate: "semantic",
    reason: formatSemanticGateBlock(
      resolved.relPath,
      findings,
      options.maxFindings ?? DEFAULT_MAX_FINDINGS,
    ),
  });
}
