// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { findNewestWingboxCoverageArtifact } from "./diff-coverage.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { execWingboxViaDaemon } from "./wingbox-daemon-client.ts";

// ---------- Domain Models & ADTs ----------

export interface CoverageTestEntry {
  readonly file: string;
  readonly kind: "direct" | "transitive";
  readonly distance: number;
  readonly productionCount: number;
  readonly specificity: number;
  readonly symbolRefs: readonly string[];
  readonly basis: string;
}

export interface CoverageForSummary {
  readonly target: string;
  readonly targetKind: string;
  readonly file: string | null;
  readonly symbol: string | null;
  readonly basis: string;
  readonly totalTests: number;
  readonly directTests: number;
  readonly transitiveTests: number;
  readonly tests: readonly CoverageTestEntry[];
}

export interface CoverageSourceEntry {
  readonly file: string;
  readonly kind: "direct" | "transitive";
  readonly distance: number;
  readonly symbols: readonly string[];
  readonly hitLines: number;
  readonly basis: string;
}

export interface CoverageOfSummary {
  readonly testFile: string;
  readonly basis: string;
  readonly directFiles: number;
  readonly transitiveFiles: number;
  readonly totalFiles: number;
  readonly totalSymbols: number;
  readonly specificity: number;
  readonly sources: readonly CoverageSourceEntry[];
}

export interface CoverageGapEntry {
  readonly scope: "file" | "symbol";
  readonly file: string;
  readonly symbol: string | null;
  readonly qualified: string | null;
  readonly kind: string | null;
  readonly line: number | null;
  readonly endLine: number | null;
  readonly coveringTests: number;
  readonly missedRanges: readonly string[];
  readonly basis: string;
}

export interface CoverageGapsSummary {
  readonly mode: string;
  readonly target: string | null;
  readonly diffRef: string | null;
  readonly basis: string;
  readonly totalChecked: number;
  readonly gapCount: number;
  readonly gaps: readonly CoverageGapEntry[];
}

export interface WingboxCoverageQueryOptions {
  readonly wingboxBin?: string;
  readonly fromReport?: string;
  readonly timeoutMs?: number;
}

const DEFAULT_COVERAGE_TIMEOUT_MS = 2500;

// ---------- Pure JSON Parsers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      out.push(item);
    }
  }
  return out;
}

function parseCoverageEnvelope(raw: string): Result<string, Readonly<Record<string, unknown>>> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Err("Empty wingbox coverage output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    return Err(`Invalid JSON from wingbox coverage: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed) || !isRecord(parsed["coverage"])) {
    return Err("Missing 'coverage' object in wingbox coverage JSON");
  }
  const cov = parsed["coverage"];
  if (cov["status"] !== "ok") {
    const msg = asString(cov["message"]) ?? asString(cov["error"]) ?? "coverage query failed";
    return Err(msg);
  }
  return Ok(cov);
}

export function parseWingboxCoverageForJson(raw: string): Result<string, CoverageForSummary> {
  const envRes = parseCoverageEnvelope(raw);
  if (envRes.tag === "Err") return envRes;
  const cov = envRes.value;
  if (cov["command"] !== "for") {
    return Err(`Expected coverage command 'for', got '${String(cov["command"] ?? "")}'`);
  }

  const rawTests = Array.isArray(cov["tests"]) ? cov["tests"] : [];
  const tests: CoverageTestEntry[] = [];
  for (const item of rawTests) {
    if (!isRecord(item)) continue;
    const file = asString(item["file"]);
    if (file === null) continue;
    tests.push({
      file,
      kind: item["kind"] === "direct" ? "direct" : "transitive",
      distance: asNumber(item["distance"], 1),
      productionCount: asNumber(item["production_count"], 0),
      specificity: asNumber(item["specificity"], 0),
      symbolRefs: asStringArray(item["symbol_refs"]),
      basis: asString(item["basis"]) ?? "static-graph",
    });
  }

  return Ok({
    target: asString(cov["target"]) ?? "",
    targetKind: asString(cov["target_kind"]) ?? "file",
    file: asString(cov["file"]),
    symbol: asString(cov["symbol"]),
    basis: asString(cov["basis"]) ?? "static-graph",
    totalTests: asNumber(cov["total_tests"], tests.length),
    directTests: asNumber(cov["direct_tests"], tests.filter((t) => t.kind === "direct").length),
    transitiveTests: asNumber(
      cov["transitive_tests"],
      tests.filter((t) => t.kind === "transitive").length,
    ),
    tests,
  });
}

export function parseWingboxCoverageOfJson(raw: string): Result<string, CoverageOfSummary> {
  const envRes = parseCoverageEnvelope(raw);
  if (envRes.tag === "Err") return envRes;
  const cov = envRes.value;
  if (cov["command"] !== "of") {
    return Err(`Expected coverage command 'of', got '${String(cov["command"] ?? "")}'`);
  }

  const rawSources = Array.isArray(cov["sources"]) ? cov["sources"] : [];
  const sources: CoverageSourceEntry[] = [];
  for (const item of rawSources) {
    if (!isRecord(item)) continue;
    const file = asString(item["file"]);
    if (file === null) continue;
    sources.push({
      file,
      kind: item["kind"] === "direct" ? "direct" : "transitive",
      distance: asNumber(item["distance"], 1),
      symbols: asStringArray(item["symbols"]),
      hitLines: asNumber(item["hit_lines"], 0),
      basis: asString(item["basis"]) ?? "static-graph",
    });
  }

  return Ok({
    testFile: asString(cov["test_file"]) ?? "",
    basis: asString(cov["basis"]) ?? "static-graph",
    directFiles: asNumber(cov["direct_files"], 0),
    transitiveFiles: asNumber(cov["transitive_files"], 0),
    totalFiles: asNumber(cov["total_files"], sources.length),
    totalSymbols: asNumber(cov["total_symbols"], 0),
    specificity: asNumber(cov["specificity"], 0),
    sources,
  });
}

export function parseWingboxCoverageGapsJson(raw: string): Result<string, CoverageGapsSummary> {
  const envRes = parseCoverageEnvelope(raw);
  if (envRes.tag === "Err") return envRes;
  const cov = envRes.value;
  if (cov["command"] !== "gaps") {
    return Err(`Expected coverage command 'gaps', got '${String(cov["command"] ?? "")}'`);
  }

  const rawGaps = Array.isArray(cov["gaps"]) ? cov["gaps"] : [];
  const gaps: CoverageGapEntry[] = [];
  for (const item of rawGaps) {
    if (!isRecord(item)) continue;
    const file = asString(item["file"]);
    if (file === null) continue;
    const line = typeof item["line"] === "number" ? item["line"] : null;
    const endLine = typeof item["end_line"] === "number" ? item["end_line"] : null;
    gaps.push({
      scope: item["scope"] === "symbol" ? "symbol" : "file",
      file,
      symbol: asString(item["symbol"]),
      qualified: asString(item["qualified"]),
      kind: asString(item["kind"]),
      line,
      endLine,
      coveringTests: asNumber(item["covering_tests"], 0),
      missedRanges: asStringArray(item["missed_ranges"]),
      basis: asString(item["basis"]) ?? "static-graph",
    });
  }

  return Ok({
    mode: asString(cov["mode"]) ?? "file",
    target: asString(cov["target"]),
    diffRef: asString(cov["diff_ref"]),
    basis: asString(cov["basis"]) ?? "static-graph",
    totalChecked: asNumber(cov["total_checked"], gaps.length),
    gapCount: asNumber(cov["gap_count"], gaps.length),
    gaps,
  });
}

/**
 * Pure formatting helper for compact PUSH coverage-gap hints.
 */
export function formatCoverageGapsHint(
  summary: CoverageGapsSummary,
  maxItems = 4,
): string | null {
  if (summary.gaps.length === 0) return null;
  const shown = summary.gaps.slice(0, Math.max(1, maxItems));
  const parts = shown.map((g) => {
    if (g.scope === "symbol" && g.symbol !== null) {
      const span =
        g.line !== null && g.endLine !== null
          ? ` (L${g.line}-${g.endLine})`
          : g.line !== null
            ? ` (L${g.line})`
            : "";
      return `${g.file}::${g.symbol}${span}`;
    }
    return g.file;
  });
  const extra =
    summary.gaps.length > shown.length ? ` (+${summary.gaps.length - shown.length} more)` : "";
  return formatUnifiedHint({
    kind: "inspect",
    detail: `uncovered ${summary.mode === "repo" ? "file(s)" : "symbol(s)"} (${summary.gapCount}/${summary.totalChecked}): ${parts.join(", ")}${extra}`,
    action: "verify or add focused unit tests for changed behavior",
  });
}

/**
 * Pure ranker: prioritizes direct high-specificity unit tests over broad integration suites.
 */
export function rankTestsByCoverageSpecificity(
  tests: readonly CoverageTestEntry[],
  limit = 6,
): readonly string[] {
  const sorted = [...tests].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "direct" ? -1 : 1;
    if (b.specificity !== a.specificity) return b.specificity - a.specificity;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.file.localeCompare(b.file);
  });
  return sorted.slice(0, Math.max(1, limit)).map((t) => t.file);
}

// ---------- Thin CLI Infrastructure Adapters ----------

function runWingboxCoverageCli(
  workspaceRoot: string,
  subArgs: readonly string[],
  options?: WingboxCoverageQueryOptions,
): Result<string, string> {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  if (!existsSync(join(canonicalRoot, ".wingbox", "index.sexp"))) {
    return Err("Missing .wingbox/index.sexp");
  }
  const resolvedReport =
    options?.fromReport ?? findNewestWingboxCoverageArtifact(canonicalRoot) ?? undefined;
  const args = [
    "coverage",
    ...subArgs,
    ...(resolvedReport !== undefined ? ["--from", resolvedReport] : []),
    "--root",
    canonicalRoot,
    "--no-refresh",
    "--json",
  ];
  const res = execWingboxViaDaemon(args, {
    cwd: canonicalRoot,
    ...(options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
    timeoutMs: options?.timeoutMs ?? DEFAULT_COVERAGE_TIMEOUT_MS,
  });
  if (res.tag === "Err") {
    return res;
  }
  if (res.value.exitCode !== 0) {
    const detail = res.value.stderr.trim() || res.value.stdout.trim();
    return Err(detail.length > 0 ? detail : `wingbox coverage exited ${res.value.exitCode}`);
  }
  return Ok(res.value.stdout);
}

export function queryWingboxCoverageFor(
  workspaceRoot: string,
  target: string,
  options?: WingboxCoverageQueryOptions,
): Result<string, CoverageForSummary> {
  const cliRes = runWingboxCoverageCli(workspaceRoot, ["for", target], options);
  if (cliRes.tag === "Err") return cliRes;
  return parseWingboxCoverageForJson(cliRes.value);
}

export function queryWingboxCoverageOf(
  workspaceRoot: string,
  testFile: string,
  options?: WingboxCoverageQueryOptions,
): Result<string, CoverageOfSummary> {
  const cliRes = runWingboxCoverageCli(workspaceRoot, ["of", testFile], options);
  if (cliRes.tag === "Err") return cliRes;
  return parseWingboxCoverageOfJson(cliRes.value);
}

export interface AddedPublicSymbol {
  readonly name: string;
  readonly qualified: string;
  readonly kind: "function" | "method" | "getter";
  readonly line: number;
}

export interface UntestedAddedSymbolsFinding {
  readonly file: string;
  readonly symbols: readonly AddedPublicSymbol[];
  readonly suggestedTestFile: string | null;
}

const JS_TS_COVERAGE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const IGNORED_LIFECYCLE_METHODS: ReadonlySet<string> = new Set<string>([
  "constructor",
  "render",
  "componentDidMount",
  "componentDidUpdate",
  "componentWillUnmount",
  "shouldComponentUpdate",
  "getSnapshotBeforeUpdate",
  "componentDidCatch",
  "toString",
  "valueOf",
  "toJSON",
  "dispose",
  "destroy",
]);

function hasModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods !== undefined && mods.some((m) => m.kind === kind);
}

function collectPublicCallableSymbols(
  relPath: string,
  content: string,
): readonly AddedPublicSymbol[] {
  if (!JS_TS_COVERAGE_EXT_RE.test(relPath) || content.trim().length === 0) {
    return [];
  }
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);
  const found: AddedPublicSymbol[] = [];
  const seen = new Set<string>();

  const push = (sym: AddedPublicSymbol): void => {
    if (seen.has(sym.qualified)) return;
    seen.add(sym.qualified);
    found.push(sym);
  };

  for (const stmt of sf.statements) {
    const isExported = hasModifierKind(stmt, ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      const name = stmt.name.text;
      if (!IGNORED_LIFECYCLE_METHODS.has(name)) {
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        push({ name, qualified: name, kind: "function", line });
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer !== undefined &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const name = decl.name.text;
          if (!IGNORED_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
            push({ name, qualified: name, kind: "function", line });
          }
        }
      }
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      const className = stmt.name.text;
      for (const member of stmt.members) {
        if (
          hasModifierKind(member, ts.SyntaxKind.PrivateKeyword) ||
          hasModifierKind(member, ts.SyntaxKind.ProtectedKeyword)
        ) {
          continue;
        }
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body !== undefined) {
          const name = member.name.text;
          if (!name.startsWith("_") && !IGNORED_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
            push({ name, qualified: `${className}.${name}`, kind: "method", line });
          }
        } else if (
          ts.isGetAccessorDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.body !== undefined
        ) {
          const name = member.name.text;
          if (!name.startsWith("_") && !IGNORED_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
            push({ name, qualified: `${className}.${name}`, kind: "getter", line });
          }
        }
      }
    }
  }

  return found;
}

/**
 * Pure AST diff: extracts exported functions and public class methods/getters present in
 * `afterContent` that were NOT present in `beforeContent`.
 */
export function extractNewlyAddedPublicSymbols(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
): readonly AddedPublicSymbol[] {
  const afterSyms = collectPublicCallableSymbols(relPath, afterContent);
  if (afterSyms.length === 0) return [];
  if (beforeContent === null) {
    return afterSyms;
  }
  const beforeNames = new Set<string>(
    collectPublicCallableSymbols(relPath, beforeContent).map((s) => s.qualified),
  );
  return afterSyms.filter((s) => !beforeNames.has(s.qualified));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks whether newly added public methods/functions/getters in `editedFile` are exercised
 * by ANY covering or edited test file. Returns `null` when all newly added symbols are
 * referenced in tests (or when no new public symbols were added).
 */
export function findUntestedNewlyAddedSymbols(params: {
  readonly workspaceRoot: string;
  readonly editedFile: string;
  readonly initialContent: string | null;
  readonly currentContent: string;
  readonly coveringTestFiles: readonly string[];
}): UntestedAddedSymbolsFinding | null {
  const added = extractNewlyAddedPublicSymbols(
    params.editedFile,
    params.initialContent,
    params.currentContent,
  );
  if (added.length === 0) return null;

  const testContents: string[] = [];
  for (const tf of params.coveringTestFiles.slice(0, 8)) {
    const abs = join(params.workspaceRoot, tf);
    if (!existsSync(abs)) continue;
    try {
      testContents.push(readFileSync(abs, "utf8"));
    } catch {
      // ignore unreadable test file
    }
  }

  const untested = added.filter((sym) => {
    const re = new RegExp(`\\b${escapeRegExp(sym.name)}\\b`);
    return !testContents.some((txt) => re.test(txt));
  });
  if (untested.length === 0) return null;

  return {
    file: params.editedFile,
    symbols: untested,
    suggestedTestFile: params.coveringTestFiles[0] ?? null,
  };
}

export function formatUntestedAddedSymbolsHint(
  finding: UntestedAddedSymbolsFinding,
  maxItems = 4,
): string {
  const shown = finding.symbols.slice(0, Math.max(1, maxItems));
  const parts = shown.map((s) => `${s.qualified} (L${s.line})`);
  const extra =
    finding.symbols.length > shown.length ? ` (+${finding.symbols.length - shown.length} more)` : "";
  const targetNote =
    finding.suggestedTestFile !== null
      ? `add focused unit tests in ${finding.suggestedTestFile} exercising these newly added methods/getters`
      : "add focused unit tests exercising these newly added methods/getters";
  return formatUnifiedHint({
    kind: "inspect",
    detail: `untested newly added symbol(s) in ${finding.file} (0 test references): ${parts.join(", ")}${extra}`,
    action: targetNote,
  });
}

export function queryWingboxCoverageGaps(
  workspaceRoot: string,
  params?: { readonly target?: string; readonly diffRef?: string },
  options?: WingboxCoverageQueryOptions,
): Result<string, CoverageGapsSummary> {
  const subArgs: string[] = ["gaps"];
  if (params?.target !== undefined && params.target.length > 0) {
    subArgs.push(params.target);
  }
  if (params?.diffRef !== undefined) {
    subArgs.push("--diff");
    if (params.diffRef.length > 0) {
      subArgs.push(params.diffRef);
    }
  }
  const cliRes = runWingboxCoverageCli(workspaceRoot, subArgs, options);
  if (cliRes.tag === "Err") return cliRes;
  return parseWingboxCoverageGapsJson(cliRes.value);
}
