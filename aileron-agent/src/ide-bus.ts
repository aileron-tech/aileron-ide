// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { WingboxReuseGate } from "../../aileron-ide/src/wingbox-reuse.ts";
import { extractBehaviorIRFromFiles } from "../../aileron-ide/src/behavior-engine.ts";
import {
  linkBehaviorProgram,
  type IRModule,
  type IRProgram,
} from "../../aileron-ide/src/graph-evaluator.ts";
import type { BehavioralDeltaSpec } from "../../aileron-ide/src/behavior-ir-v2/delta-spec.ts";
import {
  createDeltaSession,
  evaluateStopReadiness,
  recordDeltaCheckpoint,
  type DeltaCheckpoint,
  type DeltaSessionError,
  type DeltaSessionState,
  type DeltaStopReadiness,
} from "../../aileron-ide/src/behavior-ir-v2/delta-session.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { taskMap } from "./task-map.ts";
import { gitAllows } from "../../aileron-ide/src/public-import.ts";
import { allowed, explainMissingExport } from "../../aileron-ide/src/complete-edit.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { evaluateBooleanComplexityGate } from "../../aileron-ide/src/boolean-complexity-gate.ts";
import {
  buildPolyglotCoverageCommand,
  computeDiffCoverageGaps,
  ensureWingboxGitExcluded,
  findNewestWingboxCoverageArtifact,
  formatDiffCoverageHint,
  parseCoverageArtifact,
  parseGitDiffAddedLines,
  relocateUntrackedRootCoverageToWingbox,
  resolveWingboxCoverageDir,
  type DiffCoverageGap,
  type ParsedCoverageReport,
} from "../../aileron-ide/src/diff-coverage.ts";
import { readIdeEnv } from "../../aileron-ide/src/env.ts";
import {
  EphemeralOverlayFileSystemProvider,
  type FileSystemProvider,
} from "../../aileron-ide/src/fs-provider.ts";
import {
  detectPreExistingTestTampering,
  formatHeadTestTamperHint,
  hasSnapshotUpdateFlag,
  readGitHeadFileContent,
  runLiveHeadTestOracle,
  stripSnapshotUpdateFlags,
} from "../../aileron-ide/src/head-test-oracle.ts";
import { formatUnifiedHint } from "../../aileron-ide/src/hint-format.ts";
import {
  detectShadowedSymbols,
  formatSymbolShadowingHint,
  type ExistingSymbolCandidate,
} from "../../aileron-ide/src/symbol-shadowing.ts";
import {
  formatMagicNumbersHint,
  inspectMagicNumbersInWorkspace,
} from "../../aileron-ide/src/magic-numbers.ts";
import {
  formatReactInspectionsHint,
  inspectReactCode,
  isReactActiveForFile,
} from "../../aileron-ide/src/react-inspections.ts";
import {
  evaluateDestructiveGitPreGate,
  evaluateNodeModulesPreGate,
  evaluatePolicyWriteProtectionPreGate,
  evaluatePreEditWriteInWorkspace,
  resolveBehavioralGateMode,
  evaluateWorkspaceContainmentPreGate,
  parseArchConfigYaml,
  type ParsedArchRules,
  type PreToolGateDecision,
} from "../../aileron-ide/src/pre-tool-gate.ts";
import {
  canonicalizeWorkspaceRoot,
  type EnrichedDiagnostic,
} from "../../aileron-ide/src/protocol.ts";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";
import {
  createDefaultSemanticGateRegistry,
  evaluateSemanticPreCommitGate,
  isSemanticGateEnabled,
  type SemanticGateRegistry,
} from "../../aileron-ide/src/semantic-gate.ts";
import {
  createSessionHistoryIndex,
  evaluatePreStopNudge,
  evaluateRedTestExitGuard,
  evaluateUntestedDiffSymbols,
  evaluateUnverifiedEditedTests,
  extractDiffCallableSymbols,
  extractFailedTestPathsFromOutput,
  formatUntestedDiffSymbolsHint,
  isZeroTestsFoundOutput,
  recordFileEdit,
  recordPreStopNudge,
  recordTestRun,
  type EditedSourceDiffInput,
  type PreStopNudgeSeverity,
  type SessionHistoryIndex,
  type SessionTestFileSnapshot,
  type TestRunOutcome,
  type UntestedDiffSymbolsFinding,
} from "../../aileron-ide/src/session-history-index.ts";
import {
  extractCompactTestFailures,
  ShellIdeEngine,
} from "../../aileron-ide/src/shell-ide.ts";
import {
  clearSharedImmutableCache,
  resolveWorkspaceFile,
  TsEngine,
  type TsEngineMemoryStats,
} from "../../aileron-ide/src/ts-engine.ts";
import {
  formatPredictiveTypeHints,
  planPredictiveTypeInference,
} from "../../aileron-ide/src/predictive-type-vfs.ts";
import {
  evaluateTypeContractGates,
  formatTypeContractHints,
} from "../../aileron-ide/src/type-contracts.ts";
import {
  isVfsAutoHealEnabled,
  planVfsAutoHealForEditWrite,
  type VfsAutoHealPlan,
} from "../../aileron-ide/src/vfs-auto-heal.ts";
import { collectWingboxArchDiagnostics } from "../../aileron-ide/src/wingbox-arch.ts";
import {
  formatCoverageGapsHint,
  queryWingboxCoverageGaps,
} from "../../aileron-ide/src/wingbox-coverage.ts";
import {
  formatWingboxImpactHint,
  isSnapshotFilePath,
  isTestFilePath,
  isTestFixtureFilePath,
  isTrackedTestArtifactPath,
} from "../../aileron-ide/src/wingbox-impact.ts";
import {
  acknowledgeSurfaceDependent,
  applyBlastRadiusToOpenProblems,
  createOpenProblemsState,
  formatOpenProblemsPanel,
  listOpenProblems,
  pruneResolvedNamedBarrelProblems,
  reconcileAffectedTestProblems,
  reconcileBarrelProblem,
  reconcileFileArchProblems,
  reconcileFilePyProblems,
  reconcileFileSurfaceProblems,
  reconcileFileTsProblems,
  reconcileSurfaceFindingCodes,
  surfaceFindingToProblemInput,
  upsertNamedBarrelProblems,
  type OpenProblem,
  type OpenProblemsState,
} from "../../aileron-ide/src/open-problems.ts";
import {
  checkPythonFileSanity,
  findUntestedPythonDefaults,
  isPythonFilePath,
} from "../../aileron-ide/src/python-sanity.ts";
import {
  classifyTestCommand,
  createAffectedTestSessionState,
  doesTargetMatchTestFile,
  evaluateAffectedTestInspection,
  formatBarrelExportHint,
  formatNamedBarrelExportHint,
  formatSurfaceFindingHint,
  getDirtyEditedSourceFiles,
  getEditedProdWithoutTests,
  hasPositiveTestPassEvidence,
  hasShellPipe,
  hasTestFailureOutput,
  hasZeroTestsOutput,
  inspectBarrelExportInWorkspace,
  inspectNewExportedSymbolsInBarrel,
  inspectSurfacesInWorkspace,
  isNamedBarrelSymbolResolvedInWorkspace,
  isSurfaceInspectableFile,
  markProdFileCoveredByTests,
  queryAffectedTestsInWorkspace,
  recordEditedSourceFile,
  recordFullSuitePass,
  recordPassedTestsFromRun,
  WorkspaceJsTsImportGraph,
  type AffectedTestSessionState,
  type AffectedTestsSummary,
} from "../../aileron-ide/src/wingbox-inspect.ts";
import { WingboxMemoryGraph } from "../../aileron-ide/src/wingbox-memory.ts";
import {
  formatQualityGateFindingSummary,
  PRE_STOP_QUALITY_GATE_CHECKS,
  queryWingboxQualityGates,
  selectHighSignalPreStopFindings,
  type QualityGateFinding,
  type QualityGateQueryError,
  type QualityGateReport,
} from "../../aileron-ide/src/wingbox-quality-gates.ts";

export type IdeModule = "ts" | "shell" | "impact" | "arch" | "inspect" | "refactor";

export const ALL_IDE_MODULES: readonly IdeModule[] = [
  "ts",
  "shell",
  "impact",
  "arch",
  "inspect",
] as const;

export const SUPPORTED_IDE_MODULES: readonly IdeModule[] = [
  ...ALL_IDE_MODULES,
  "refactor",
] as const;

const VALID_MODULES: ReadonlySet<string> = new Set<string>(SUPPORTED_IDE_MODULES);
const TS_EXTENSION_RE = /\.(?:ts|tsx|mts|cts)$/i;
const MAX_CACHED_TS_ENGINES = 2;
const DEFAULT_MAX_TS_DIAGNOSTICS = 5;
const DEFAULT_MAX_PY_DIAGNOSTICS = 5;
const TS_ENGINE_FETCH_LIMIT = 50;
const MAX_SHELL_MAP_HINTS = 6;
const MAX_OPEN_PROBLEM_AFFECTED_TESTS = 8;
const MAX_FALLBACK_TRANSITIVE_TESTS = 5;
const SUPPRESSED_EDIT_TS_CODES: ReadonlySet<number> = new Set<number>([6133]);
const TS2307_MODULE_RE = /Cannot find module ['"]([^'"]+)['"]/;
const GENERIC_TEST_STEMS: ReadonlySet<string> = new Set<string>([
  "index",
  "main",
  "app",
  "utils",
  "util",
  "types",
  "type",
  "constants",
  "helpers",
  "helper",
  "common",
  "init",
  "__init__",
  "mod",
  "lib",
]);

const PROMPT_STOP_WORDS: ReadonlySet<string> = new Set<string>([
  "the",
  "and",
  "for",
  "that",
  "this",
  "with",
  "from",
  "have",
  "has",
  "had",
  "not",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "can",
  "may",
  "might",
  "must",
  "into",
  "onto",
  "about",
  "above",
  "below",
  "after",
  "before",
  "between",
  "under",
  "over",
  "when",
  "where",
  "which",
  "while",
  "what",
  "who",
  "why",
  "how",
  "all",
  "any",
  "both",
  "each",
  "more",
  "most",
  "other",
  "some",
  "such",
  "only",
  "own",
  "same",
  "than",
  "too",
  "very",
  "just",
  "also",
  "then",
  "there",
  "their",
  "they",
  "them",
  "these",
  "those",
  "your",
  "you",
  "our",
  "out",
  "but",
  "use",
  "using",
  "used",
  "make",
  "made",
  "fix",
  "bug",
  "issue",
  "problem",
  "error",
  "fail",
  "fails",
  "failing",
  "failed",
  "test",
  "tests",
  "code",
  "file",
  "files",
  "line",
  "lines",
  "need",
  "needs",
  "want",
  "please",
  "ensure",
  "check",
  "update",
  "change",
  "changes",
  "add",
  "added",
  "remove",
  "removed",
  "return",
  "returns",
  "returned",
  "expected",
  "actual",
  "instead",
  "currently",
  "behavior",
  "behaviour",
  "following",
  "example",
  "reproduce",
  "steps",
  "description",
  "summary",
  "details",
]);

export interface IdeHintCounts {
  readonly total: number;
  readonly ts: number;
  readonly impact: number;
  readonly arch: number;
  readonly shell: number;
  readonly map: number;
  readonly inspect: number;
}

export interface IdeHintResult {
  readonly formatted: string;
  readonly counts: IdeHintCounts;
}

export const EMPTY_HINT_COUNTS: IdeHintCounts = {
  total: 0,
  ts: 0,
  impact: 0,
  arch: 0,
  shell: 0,
  map: 0,
  inspect: 0,
};

export const EMPTY_HINT_RESULT: IdeHintResult = {
  formatted: "",
  counts: EMPTY_HINT_COUNTS,
};

/**
 * Codegraph-Adaptive Thinking Budget: scale per-turn maxTokens proportionally
 * to the blast radius (`totalCallers`) of the currently touched file.
 * Leaf/test files get a tight budget to prevent 5-minute overthinking spirals;
 * high-centrality hubs get an expanded budget for multi-caller contract changes.
 */
export function computeAdaptiveMaxTokens(totalCallers: number): number {
  if (totalCallers <= 2) return 8_192;
  if (totalCallers <= 9) return 12_288;
  return 20_480;
}

export interface AdaptiveBudgetDecision {
  readonly path: string;
  readonly callers: number;
  readonly maxTokens: number;
}

export function parseModulesFlag(raw: string): Result<string, ReadonlySet<IdeModule>> {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "" || trimmed === "none") {
    return Ok(new Set<IdeModule>());
  }
  if (trimmed === "all") {
    return Ok(new Set<IdeModule>(ALL_IDE_MODULES));
  }

  const out = new Set<IdeModule>();
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (token.length === 0) continue;
    if (token === "all") {
      for (const m of ALL_IDE_MODULES) out.add(m);
      continue;
    }
    if (token === "none") {
      continue;
    }
    if (!VALID_MODULES.has(token)) {
      return Err(
        `Unknown module "${token}". Expected "none", "all", or a comma-separated subset of: ${SUPPORTED_IDE_MODULES.join(",")}.`,
      );
    }
    out.add(token as IdeModule);
  }
  return Ok(out);
}

/**
 * Walk upward from the directory of `absFile` up to `workspaceRoot` (inclusive)
 * to locate the nearest package-level `tsconfig.json` (or `tsconfig.base.json`).
 * Enables accurate monorepo typechecking without loading unrelated packages.
 */
export function findPackageRootForFile(workspaceRoot: string, absFile: string): string {
  const canonicalWorkspace = canonicalizeWorkspaceRoot(workspaceRoot);
  const canonicalFile = resolveWorkspaceFile(canonicalWorkspace, absFile);
  let dir = dirname(canonicalFile);

  if (!dir.startsWith(canonicalWorkspace)) {
    return canonicalWorkspace;
  }

  while (true) {
    if (
      existsSync(join(dir, "tsconfig.json")) ||
      existsSync(join(dir, "tsconfig.base.json"))
    ) {
      return dir;
    }
    if (dir === canonicalWorkspace) {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir || !parent.startsWith(canonicalWorkspace)) {
      break;
    }
    dir = parent;
  }

  return canonicalWorkspace;
}

const GENERIC_CODE_NOISE_WORDS: ReadonlySet<string> = new Set<string>([
  "length",
  "value",
  "values",
  "type",
  "types",
  "number",
  "string",
  "boolean",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "unknown",
  "never",
  "object",
  "array",
  "input",
  "output",
  "change",
  "focus",
  "paste",
  "index",
  "offset",
  "result",
  "results",
  "context",
  "props",
  "prop",
  "state",
  "event",
  "events",
  "data",
  "item",
  "items",
  "name",
  "text",
  "key",
  "keys",
  "mode",
  "list",
  "map",
  "set",
  "get",
  "app",
  "src",
  "lib",
  "pkg",
  "packages",
  "components",
  "constants",
  "utils",
  "helpers",
  "common",
  "shared",
  "default",
  "pr_description",
]);

const GENERIC_ACRONYM_STOP_WORDS: ReadonlySet<string> = new Set<string>([
  "TITLE",
  "README",
  "TODO",
  "NOTE",
  "HTML",
  "CSS",
  "DOM",
  "API",
  "URL",
  "URI",
  "CLI",
  "NEW",
  "OLD",
  "YES",
  "ALL",
  "END",
  "UTC",
  "EST",
  "PST",
  "CET",
  "JSON",
  "YAML",
  "XML",
]);

/**
 * Extract high-signal technical keywords (file paths, PascalCase/camelCase identifiers,
 * technical acronyms, snake_case identifiers, and backticked domain symbols)
 * from a natural-language task prompt for Wingbox turn-0 map lookup.
 */
export function extractTaskKeywords(prompt: string): string {
  const weighted: string[] = [];
  const seen = new Set<string>();

  const pushToken = (raw: string, allowGenericCodeNoise = false): void => {
    const clean = raw.trim().replace(/^[`'"]+|[`'",.:;()[\]{}]+$/g, "");
    if (clean.length < 3 || clean.length > 64) return;
    const lower = clean.toLowerCase();
    if (PROMPT_STOP_WORDS.has(lower)) return;
    if (!allowGenericCodeNoise && GENERIC_CODE_NOISE_WORDS.has(lower)) return;
    if (/^\d+$/.test(lower)) return;
    if (seen.has(lower)) return;
    seen.add(lower);
    weighted.push(clean);
  };

  // 1. Explicit source file paths first (highest signal, e.g. packages/foo/Bar.tsx)
  const codePathRe =
    /\b[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)+\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs)\b/g;
  let m: RegExpExecArray | null = codePathRe.exec(prompt);
  while (m !== null && weighted.length < 10) {
    const segs = (m[0] ?? "").split("/");
    for (let i = segs.length - 1; i >= 0 && weighted.length < 10; i -= 1) {
      const seg = (segs[i] ?? "").replace(/\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs)$/i, "");
      pushToken(seg);
    }
    m = codePathRe.exec(prompt);
  }

  // 2. True multi-hump PascalCase, camelCase, and technical ALL-CAPS acronyms (e.g. SearchResultTile, ourEventsIndexes, TOTP)
  // Deliberately excludes single-capitalized English sentence starters like "When", "Friday", "Description".
  const compoundIdentRe =
    /\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[A-Z]{3,}[A-Z0-9]*)\b/g;
  m = compoundIdentRe.exec(prompt);
  while (m !== null && weighted.length < 14) {
    const tok = m[0] ?? "";
    if (!GENERIC_ACRONYM_STOP_WORDS.has(tok)) {
      pushToken(tok);
    }
    m = compoundIdentRe.exec(prompt);
  }

  // 3. snake_case identifiers (e.g. events_before, event_id)
  const snakeRe = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
  m = snakeRe.exec(prompt);
  while (m !== null && weighted.length < 16) {
    pushToken(m[0] ?? "");
    m = snakeRe.exec(prompt);
  }

  // 4. Backticked code tokens (excluding quoted example literals and generic prop noise)
  const backtickRe = /`([^`\n]{3,80})`/g;
  m = backtickRe.exec(prompt);
  while (m !== null && weighted.length < 18) {
    const inside = (m[1] ?? "").replace(/(["'])[^"']*\1/g, " ");
    for (const part of inside.split(/[\s/\\()[\]{},:;=<>]+/)) {
      if (weighted.length >= 18) break;
      pushToken(part.replace(/\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs)$/i, ""));
    }
    m = backtickRe.exec(prompt);
  }

  // 5. Fallback: domain words from PR title / heading or general prompt if still sparse
  if (weighted.length < 4) {
    const titleMatch = /(?:^|\n)#{1,3}\s*(?:Title[:\s]*)?([^\n]+)/i.exec(prompt);
    const titleSource = titleMatch?.[1] ?? prompt;
    for (const word of titleSource.split(/[^A-Za-z0-9_-]+/)) {
      if (weighted.length >= 10) break;
      pushToken(word);
    }
  }

  if (weighted.length < 3) {
    for (const word of prompt.split(/[^A-Za-z0-9_-]+/)) {
      if (weighted.length >= 8) break;
      pushToken(word, true);
    }
  }

  return weighted.slice(0, 12).join(" ");
}

export function formatTypeDiagnosticHint(
  workspaceRoot: string,
  diag: EnrichedDiagnostic,
): string {
  const relPath = (
    isAbsolute(diag.file) ? relative(workspaceRoot, diag.file) : diag.relativeFile
  ).replaceAll("\\", "/");
  const target = `${relPath.length > 0 ? relPath : diag.relativeFile}:${diag.line}:${diag.column}`;
  const detail = `TS${diag.code} ${diag.message}`;
  const action = diag.hint?.trim();
  return formatUnifiedHint({
    kind: "type",
    target,
    detail,
    ...(action !== undefined && action.length > 0 ? { action } : {}),
  });
}

export interface TsDiagnosticSnapshot {
  readonly byLine: ReadonlySet<string>;
  readonly byMessage: ReadonlySet<string>;
}

export interface SelectedTsDiagnostics {
  readonly lines: readonly string[];
  readonly emittedCount: number;
  readonly suppressedCount: number;
  readonly nextSnapshot: TsDiagnosticSnapshot;
}

function hasInstalledTypesPackage(
  workspaceRoot: string,
  startDir: string,
  packageNames: readonly string[],
): boolean {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  let dir = startDir.startsWith(canonicalRoot) ? startDir : canonicalRoot;
  while (true) {
    for (const pkg of packageNames) {
      if (existsSync(join(dir, "node_modules", pkg))) {
        return true;
      }
    }
    if (dir === canonicalRoot) {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir || !parent.startsWith(canonicalRoot)) {
      break;
    }
    dir = parent;
  }
  return false;
}

/**
 * Returns true for unfixable TS2307 diagnostics targeting runtime-provided module specifiers
 * (`bun:test`, `bun:*`, `node:*`) when the corresponding ambient types package
 * (`@types/bun`/`bun-types` or `@types/node`) is not installed in the workspace.
 */
export function isUnfixableRuntimeBuiltinTs2307(
  workspaceRoot: string,
  diag: Pick<EnrichedDiagnostic, "code" | "file" | "relativeFile" | "message">,
): boolean {
  if (diag.code !== 2307) {
    return false;
  }
  const match = TS2307_MODULE_RE.exec(diag.message);
  const spec = match?.[1];
  if (spec === undefined) {
    return false;
  }
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const absFile =
    isAbsolute(diag.file)
      ? resolveWorkspaceFile(canonicalRoot, diag.file)
      : resolveWorkspaceFile(canonicalRoot, join(canonicalRoot, diag.relativeFile));
  const startDir = dirname(absFile);

  if (spec === "bun:test" || spec.startsWith("bun:")) {
    return !hasInstalledTypesPackage(canonicalRoot, startDir, ["@types/bun", "bun-types"]);
  }
  if (spec.startsWith("node:")) {
    return !hasInstalledTypesPackage(canonicalRoot, startDir, ["@types/node"]);
  }
  return false;
}

function diagnosticPriorityTier(diag: EnrichedDiagnostic, diagRelPath: string, editedRelPath: string): number {
  const isError = diag.severity === "error";
  const isInEdited = diagRelPath === editedRelPath;
  if (isError && isInEdited) return 0;
  if (isError) return 1;
  if (isInEdited) return 2;
  return 3;
}

/**
 * Pure Biome-style Top-K TypeScript diagnostic selector:
 * 1. Prioritizes: (a) errors in the edited file, (b) other errors, (c) warnings/other codes.
 * 2. Deduplicates unchanged diagnostics against the previous edit snapshot for that file.
 * 3. Emits at most `maxDiagnostics` (default 5) hints and appends ONE trailing summary line
 *    when additional diagnostics are suppressed.
 */
export function selectTopTsDiagnostics(params: {
  readonly workspaceRoot: string;
  readonly editedRelPath: string;
  readonly diagnostics: readonly EnrichedDiagnostic[];
  readonly totalReportedCount?: number;
  readonly prevSnapshot?: TsDiagnosticSnapshot;
  readonly maxDiagnostics?: number;
}): SelectedTsDiagnostics {
  const limit = Math.max(1, params.maxDiagnostics ?? DEFAULT_MAX_TS_DIAGNOSTICS);
  const filtered = params.diagnostics.filter((d) => {
    if (SUPPRESSED_EDIT_TS_CODES.has(d.code)) return false;
    if (d.code === 2318 && d.relativeFile === "<project>") return false;
    if (isUnfixableRuntimeBuiltinTs2307(params.workspaceRoot, d)) return false;
    return true;
  });

  const withRel = filtered.map((d) => {
    const dRel = (
      isAbsolute(d.file) ? relative(params.workspaceRoot, d.file) : d.relativeFile
    ).replaceAll("\\", "/");
    return {
      diag: d,
      dRel: dRel.length > 0 ? dRel : d.relativeFile,
    };
  });

  withRel.sort((a, b) => {
    const aTier = diagnosticPriorityTier(a.diag, a.dRel, params.editedRelPath);
    const bTier = diagnosticPriorityTier(b.diag, b.dRel, params.editedRelPath);
    if (aTier !== bTier) return aTier - bTier;
    const pathCmp = a.dRel.localeCompare(b.dRel);
    if (pathCmp !== 0) return pathCmp;
    if (a.diag.line !== b.diag.line) return a.diag.line - b.diag.line;
    if (a.diag.column !== b.diag.column) return a.diag.column - b.diag.column;
    return a.diag.code - b.diag.code;
  });

  const currByLine = new Set<string>();
  const currByMessage = new Set<string>();
  const seenInBatch = new Set<string>();
  const fresh: EnrichedDiagnostic[] = [];

  for (const item of withRel) {
    const d = item.diag;
    const lineKey = `${item.dRel}|${d.code}|${d.line}`;
    const msgKey = `${item.dRel}|${d.code}|${d.message}`;
    const batchKey = `${lineKey}|${d.message}`;
    currByLine.add(lineKey);
    currByMessage.add(msgKey);

    if (seenInBatch.has(batchKey)) continue;
    seenInBatch.add(batchKey);

    if (
      params.prevSnapshot !== undefined &&
      (params.prevSnapshot.byLine.has(lineKey) || params.prevSnapshot.byMessage.has(msgKey))
    ) {
      continue;
    }
    fresh.push(d);
  }

  const emitted = fresh.slice(0, limit);
  const lines = emitted.map((d) => formatTypeDiagnosticHint(params.workspaceRoot, d));
  const extraTruncated =
    params.totalReportedCount !== undefined
      ? Math.max(0, params.totalReportedCount - params.diagnostics.length)
      : 0;
  const suppressedCount =
    Math.max(0, fresh.length - limit) + (fresh.length >= limit ? extraTruncated : 0);

  if (suppressedCount > 0) {
    lines.push(
      `... +${suppressedCount} more TS diagnostic(s) suppressed (showing top ${limit})`,
    );
  }

  return {
    lines,
    emittedCount: emitted.length,
    suppressedCount,
    nextSnapshot: {
      byLine: currByLine,
      byMessage: currByMessage,
    },
  };
}

export function extractWorkspacePackagePrefix(relPath: string): string | null {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const match = /^((?:packages|applications)\/[^/]+)\//.exec(norm);
  return match?.[1] ?? null;
}

function extractNormalizedSourceStem(relPath: string): string | null {
  const norm = relPath.replaceAll("\\", "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const dotIdx = base.lastIndexOf(".");
  const stem = (dotIdx > 0 ? base.slice(0, dotIdx) : base).toLowerCase();
  if (stem.length < 3 || GENERIC_TEST_STEMS.has(stem)) {
    return null;
  }
  return stem;
}

function extractNormalizedTestStem(testRelPath: string): string | null {
  const norm = testRelPath.replaceAll("\\", "/");
  let base = norm.slice(norm.lastIndexOf("/") + 1);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    base = base.slice(0, dotIdx);
  }
  const stripped = base
    .replace(/(?:[._-](?:test|spec|tests|specs))$/i, "")
    .replace(/^test_/i, "")
    .toLowerCase();
  if (stripped.length < 3 || GENERIC_TEST_STEMS.has(stripped)) {
    return null;
  }
  return stripped;
}

const BARREL_SOURCE_FILE_RE = /(?:^|\/)(?:index\.[cm]?[jt]sx?|__init__\.py|mod\.rs)$/i;

export function isBarrelSourceFile(relFile: string): boolean {
  return BARREL_SOURCE_FILE_RE.test(relFile.replaceAll("\\", "/"));
}

export function countTsDiagFingerprints(
  diagnostics: readonly EnrichedDiagnostic[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const d of diagnostics) {
    if (d.severity !== "error") continue;
    const fp = `${d.code}:${d.message}`;
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  return counts;
}

/**
 * Pure baseline diff: filters out TypeScript errors that ALREADY existed in the file
 * prior to the agent's first edit, preventing OpenProblems and afterEdit from nagging
 * or deadlocking on pre-existing repo type debt (e.g. Proton useLink.ts:301 TS2322).
 */
export function filterNewlyIntroducedTsDiagnostics(
  diagnostics: readonly EnrichedDiagnostic[],
  baselineCounts: ReadonlyMap<string, number> | undefined,
): readonly EnrichedDiagnostic[] {
  if (baselineCounts === undefined || baselineCounts.size === 0) {
    return diagnostics;
  }
  const remaining = new Map<string, number>(baselineCounts);
  const out: EnrichedDiagnostic[] = [];
  for (const d of diagnostics) {
    if (d.severity !== "error") {
      out.push(d);
      continue;
    }
    const fp = `${d.code}:${d.message}`;
    const prev = remaining.get(fp) ?? 0;
    if (prev > 0) {
      remaining.set(fp, prev - 1);
      continue;
    }
    out.push(d);
  }
  return out;
}

export function isStemMatchedTest(editedRelFile: string, testRelPath: string): boolean {
  const srcStem = extractNormalizedSourceStem(editedRelFile);
  if (srcStem === null) return false;
  const testStem = extractNormalizedTestStem(testRelPath);
  return testStem !== null && testStem === srcStem;
}

/**
 * Scope affected tests for `OpenProblems` to high-signal tier-1 `direct` tests:
 * - If `editedRelFile` lives under `packages/<pkg>/` or `applications/<app>/`,
 *   filter `direct` tests to the same monorepo workspace package (plus stem-matched tests).
 * - Prioritize stem-matched tests first, then remaining direct tests, capped at `maxTests` (default 8).
 * - Fall back to `transitive` tests ONLY when `summary.direct.length === 0 && summary.transitive.length <= 5`.
 */
export function selectHighSignalAffectedTests(
  editedRelFile: string,
  summary: AffectedTestsSummary,
  maxTests = MAX_OPEN_PROBLEM_AFFECTED_TESTS,
): readonly string[] {
  const limit = Math.max(1, maxTests);
  const pkgPrefix = extractWorkspacePackagePrefix(editedRelFile);
  const inSamePackage = (testPath: string): boolean =>
    pkgPrefix === null || testPath.startsWith(`${pkgPrefix}/`);

  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (testPath: string): void => {
    if (ordered.length >= limit || seen.has(testPath)) return;
    seen.add(testPath);
    ordered.push(testPath);
  };

  const isBarrel = isBarrelSourceFile(editedRelFile);
  const monorepoFeatureMatch =
    /^(?:packages|applications|apps|libs)\/[^/]+\/((?:containers|components|src|lib)\/[^/]+)\//.exec(
      editedRelFile,
    );
  const srcFeatureMatch = /^src\/([^/]+)\//.exec(editedRelFile);
  const featureDir =
    monorepoFeatureMatch !== null && monorepoFeatureMatch[1] !== undefined
      ? monorepoFeatureMatch[1]
      : srcFeatureMatch !== null && srcFeatureMatch[1] !== undefined
        ? srcFeatureMatch[1]
        : null;
  const inSameFeature = (testPath: string): boolean =>
    featureDir !== null &&
    (testPath.includes(`/${featureDir}/`) || testPath.startsWith(`test/${featureDir}/`));

  if (summary.direct.length > 0) {
    const sortedDirect = [...summary.direct].sort((a, b) => a.localeCompare(b));
    if (!isBarrel) {
      for (const t of sortedDirect) {
        if (inSamePackage(t) && isStemMatchedTest(editedRelFile, t)) {
          pushUnique(t);
        }
      }
      for (const t of sortedDirect) {
        if (isStemMatchedTest(editedRelFile, t)) {
          pushUnique(t);
        }
      }
      for (const t of [...summary.transitive].sort((a, b) => a.localeCompare(b))) {
        if (inSamePackage(t) && isStemMatchedTest(editedRelFile, t)) {
          pushUnique(t);
        }
      }
    }
    if (featureDir !== null) {
      for (const t of sortedDirect) {
        if (inSamePackage(t) && inSameFeature(t)) {
          pushUnique(t);
        }
      }
      if (summary.transitive.length <= 5) {
        for (const t of [...summary.transitive].sort((a, b) => a.localeCompare(b))) {
          if (inSamePackage(t) && inSameFeature(t)) {
            pushUnique(t);
          }
        }
      }
      // Strict feature scoping: NEVER leak unrelated sibling features (e.g. containers/calendar
      // into containers/payments) or barrel consumers (e.g. MessageEvent-test into voice-broadcast)
      if (monorepoFeatureMatch !== null || isBarrel || ordered.length > 0) {
        return ordered;
      }
    }
    if (isBarrel) {
      const barrelDir = dirname(editedRelFile).replaceAll("\\", "/");
      for (const t of sortedDirect) {
        if (inSamePackage(t) && (barrelDir === "." || t.startsWith(`${barrelDir}/`))) {
          pushUnique(t);
        }
      }
      return ordered;
    }
    for (const t of sortedDirect) {
      if (inSamePackage(t)) {
        pushUnique(t);
      }
    }
    return ordered;
  }

  if (summary.transitive.length > 0) {
    const sortedTransitive = [...summary.transitive].sort((a, b) => a.localeCompare(b));
    if (!isBarrel) {
      for (const t of sortedTransitive) {
        if (inSamePackage(t) && isStemMatchedTest(editedRelFile, t)) {
          pushUnique(t);
        }
      }
    }
    if (summary.transitive.length > MAX_FALLBACK_TRANSITIVE_TESTS) {
      return ordered;
    }
    if (featureDir !== null) {
      for (const t of sortedTransitive) {
        if (inSamePackage(t) && inSameFeature(t)) {
          pushUnique(t);
        }
      }
      if (monorepoFeatureMatch !== null || isBarrel || ordered.length > 0) {
        return ordered;
      }
    }
    if (isBarrel) {
      const barrelDir = dirname(editedRelFile).replaceAll("\\", "/");
      for (const t of sortedTransitive) {
        if (inSamePackage(t) && (barrelDir === "." || t.startsWith(`${barrelDir}/`))) {
          pushUnique(t);
        }
      }
      return ordered;
    }
    for (const t of sortedTransitive) {
      if (inSamePackage(t)) {
        pushUnique(t);
      }
    }
    if (ordered.length === 0) {
      for (const t of sortedTransitive) {
        if (isStemMatchedTest(editedRelFile, t)) {
          pushUnique(t);
        }
      }
    }
  }

  return ordered;
}

const MAX_COVERAGE_GAP_HINTS = 2;

export function extractFeatureScopeDir(relPath: string): string | null {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const monorepoMatch =
    /^(?:packages|applications|apps|libs)\/[^/]+\/((?:containers|components|src|lib)\/[^/]+)\//.exec(
      norm,
    );
  if (monorepoMatch !== null && monorepoMatch[1] !== undefined) {
    return monorepoMatch[1];
  }
  const srcMatch = /^(?:src|test|tests|__tests__)\/([^/]+)\//.exec(norm);
  if (srcMatch !== null && srcMatch[1] !== undefined) {
    return srcMatch[1];
  }
  return null;
}

/**
 * Pure check: returns true if the agent has already edited or created a test file
 * in the same directory, same feature scope, or matching the edited source file stem.
 */
export function hasEditedTestCoveringSourceFile(
  sourceRelPath: string,
  editedTestFiles: ReadonlySet<string>,
): boolean {
  if (editedTestFiles.size === 0) return false;
  const normSrc = sourceRelPath.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const srcDir = dirname(normSrc);
  const srcPkg = extractWorkspacePackagePrefix(normSrc);
  const srcFeature = extractFeatureScopeDir(normSrc);

  for (const rawTest of editedTestFiles) {
    const normTest = rawTest.replaceAll("\\", "/").replace(/^\.\/+/, "");
    if (isStemMatchedTest(normSrc, normTest)) {
      return true;
    }
    if (dirname(normTest) === srcDir) {
      return true;
    }
    const testPkg = extractWorkspacePackagePrefix(normTest);
    const samePkg = srcPkg === null || testPkg === null || srcPkg === testPkg;
    if (samePkg && srcFeature !== null) {
      const testFeature = extractFeatureScopeDir(normTest);
      if (
        testFeature === srcFeature ||
        normTest.includes(`/${srcFeature}/`) ||
        normTest.startsWith(`test/${srcFeature}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure selector for edited non-barrel production files that have zero high-signal
 * covering tests in the repository AND no test edited/created for them in this session.
 */
export function selectUncoveredEditedSourceFiles(
  dirtyFiles: readonly string[],
  highSignalByFile: ReadonlyMap<string, readonly string[]>,
  editedTestFiles: ReadonlySet<string>,
): readonly string[] {
  const uncovered: string[] = [];
  for (const file of dirtyFiles) {
    if (isTestFilePath(file) || isBarrelSourceFile(file)) {
      continue;
    }
    const covering = highSignalByFile.get(file) ?? [];
    if (covering.length > 0) {
      continue;
    }
    if (hasEditedTestCoveringSourceFile(file, editedTestFiles)) {
      continue;
    }
    uncovered.push(file);
  }
  return uncovered;
}

function normalizeRelativePath(workspaceRoot: string, filePath: string): {
  readonly absFile: string;
  readonly relPath: string;
} {
  const rawAbs = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const absFile = resolveWorkspaceFile(workspaceRoot, rawAbs);
  const relPath = relative(workspaceRoot, absFile).replaceAll("\\", "/");
  return { absFile, relPath };
}

export interface IdeBusOptions {
  readonly fsProvider?: FileSystemProvider;
  readonly semanticGateRegistry?: SemanticGateRegistry;
  readonly queryQualityGates?: (
    workspaceRoot: string,
  ) => Result<QualityGateQueryError, QualityGateReport>;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaSession?: DeltaSessionState;
  readonly onDeltaCheckpoint?: (checkpoint: DeltaCheckpoint) => void;
  readonly extractBehaviorIR?: (
    files: Readonly<Record<string, string>>,
  ) => Result<string, readonly IRModule[]>;
}

export interface PreStopEvaluation {
  readonly panel: string;
  readonly severity: PreStopNudgeSeverity;
  readonly hasHardError: boolean;
  readonly fingerprint: string;
  readonly problemFiles: readonly string[];
  readonly unresolvedCount: number;
}

function qualityGateFindingToOpenProblem(
  finding: QualityGateFinding,
  createdAtEpoch: number,
  blastRadius: number,
): OpenProblem {
  const kind: OpenProblem["kind"] =
    finding.ruleId === "TEST002"
      ? "arch"
      : finding.ruleId === "SURF004"
        ? "surface"
        : "test";
  const discriminator =
    finding.fingerprint.length > 0
      ? finding.fingerprint
      : finding.symbol.length > 0
        ? finding.symbol
        : "0";
  return {
    key: `gate:${finding.ruleId}:${finding.file}:${finding.line}:${discriminator}`,
    kind,
    file: finding.file,
    code: finding.ruleId,
    summary: formatQualityGateFindingSummary(finding),
    createdAtEpoch,
    ...(finding.symbol.length > 0 ? { symbol: finding.symbol } : {}),
    ...(blastRadius > 0 ? { blastRadius } : {}),
  };
}

export class IdeBus {
  private readonly reuseGate = new WingboxReuseGate();
  readonly workspaceRoot: string;
  readonly modules: ReadonlySet<IdeModule>;

  private readonly fsProvider: FileSystemProvider;
  private readonly semanticGateRegistry: SemanticGateRegistry;
  private readonly qualityGateQuery?: (
    workspaceRoot: string,
  ) => Result<QualityGateQueryError, QualityGateReport>;
  private readonly tsEngines = new Map<string, TsEngine>();
  private readonly shellEngine = new ShellIdeEngine();
  private readonly fallbackImportGraph: WorkspaceJsTsImportGraph;
  private readonly seenMapHints = new Set<string>();
  private readonly seenImpactFiles = new Set<string>();
  private readonly seenScopeFiles = new Set<string>();
  private readonly seenBarrelInspectFiles = new Set<string>();
  private readonly seenNamedBarrelHints = new Set<string>();
  private readonly seenSurfaceHints = new Set<string>();
  private readonly seenMagicNumberFiles = new Set<string>();
  private readonly seenReactHookFiles = new Set<string>();
  private readonly seenShadowingFiles = new Set<string>();
  private readonly seenDiffCoverageHintKeys = new Set<string>();
  private readonly headTestContentByPath = new Map<string, string | null>();
  private readonly tamperedHeadTestFiles = new Set<string>();
  private readonly snapshotUpdatedArtifacts = new Set<string>();
  private readonly lastPassingTestCommandByFile = new Map<string, string>();
  private snapshotUpdateFlagObserved = false;
  private cachedGitTrackedFiles: readonly string[] | null = null;
  private headTestOracleProblems: readonly OpenProblem[] = [];
  private headTestOracleRan = false;
  private diffCoveragePreStopProblems: readonly OpenProblem[] = [];
  private diffCoveragePreStopRan = false;
  private untestedStemTestProblems: readonly OpenProblem[] = [];
  private readonly lastTsDiagSnapshotByFile = new Map<string, TsDiagnosticSnapshot>();
  private readonly baselineTsDiagCountsByFile = new Map<string, ReadonlyMap<string, number>>();
  private readonly blastRadiusCache = new Map<string, number>();
  private readonly lastKnownFileContentByPath = new Map<string, string>();
  private readonly initialContentByPath = new Map<string, string | null>();
  private readonly createdFiles = new Set<string>();
  private readonly editedTestFiles = new Set<string>();
  private readonly executedTestFiles = new Set<string>();
  private readonly coverageGapHintedKeys = new Set<string>();
  private readonly symbolGapHintedKeys = new Set<string>();
  private readonly pendingAutoHealByRelPath = new Map<string, VfsAutoHealPlan>();
  private affectedTestState: AffectedTestSessionState = createAffectedTestSessionState();
  private sessionHistory: SessionHistoryIndex = createSessionHistoryIndex();
  private passedTestRunEpoch = 0;
  private fullSuitePassedEpoch = 0;
  private zeroExecutedTestProblem: OpenProblem | null = null;
  private unverifiedEditedTestProblems: readonly OpenProblem[] = [];
  private redTestFailureProblems: readonly OpenProblem[] = [];
  private coverageGapPreStopProblems: readonly OpenProblem[] = [];
  private coverageGapPreStopNudged = false;
  private qualityGatePreStopProblems: readonly OpenProblem[] = [];
  private qualityGatePreStopNudged = false;
  private openProblems: OpenProblemsState = createOpenProblemsState();
  private shellMapHintsEmitted = 0;
  private coverageGapHintsEmitted = 0;
  private deltaSpec: BehavioralDeltaSpec | null = null;
  private deltaSession: DeltaSessionState | null = null;
  private readonly deltaBaselineFiles = new Map<string, string>();
  private readonly deltaBaselineProgramFiles = new Set<string>();
  private readonly deltaCurrentFiles = new Map<string, string>();
  private readonly onDeltaCheckpoint?: (checkpoint: DeltaCheckpoint) => void;
  private readonly extractDeltaIR: (
    files: Readonly<Record<string, string>>,
  ) => Result<string, readonly IRModule[]>;

  constructor(workspaceRoot: string, modules: ReadonlySet<IdeModule>, options?: IdeBusOptions) {
    this.workspaceRoot = canonicalizeWorkspaceRoot(workspaceRoot);
    this.modules = new Set<IdeModule>(modules);
    this.fsProvider = options?.fsProvider ?? new EphemeralOverlayFileSystemProvider();
    this.semanticGateRegistry =
      options?.semanticGateRegistry ?? createDefaultSemanticGateRegistry();
    if (options?.queryQualityGates !== undefined) {
      this.qualityGateQuery = options.queryQualityGates;
    }
    this.onDeltaCheckpoint = options?.onDeltaCheckpoint;
    this.extractDeltaIR = options?.extractBehaviorIR ?? extractBehaviorIRFromFiles;
    if (options?.deltaSession !== undefined) {
      this.deltaSession = options.deltaSession;
      this.deltaSpec = options.deltaSession.spec;
      for (const mod of options.deltaSession.baselineProgram.modules.values()) {
        const norm = mod.file.replaceAll("\\", "/").replace(/^\.\//, "").trim();
        if (norm.length > 0) this.deltaBaselineProgramFiles.add(norm);
      }
      this.seedDeltaAllowedFilesFromDisk(options.deltaSession.spec);
    } else if (options?.deltaSpec !== undefined) {
      this.deltaSpec = options.deltaSpec;
      this.seedDeltaAllowedFilesFromDisk(options.deltaSpec);
    }
    this.fallbackImportGraph = new WorkspaceJsTsImportGraph(this.workspaceRoot);
  }

  private seedDeltaAllowedFilesFromDisk(spec: BehavioralDeltaSpec): void {
    for (const rel of spec.allowedFiles) {
      const norm = rel.replaceAll("\\", "/").replace(/^\.\//, "").trim();
      if (norm.length === 0 || this.deltaBaselineFiles.has(norm)) continue;
      const abs = resolve(this.workspaceRoot, norm);
      if (!existsSync(abs)) continue;
      try {
        const text = readFileSync(abs, "utf8");
        this.deltaBaselineFiles.set(norm, text);
        if (!this.deltaCurrentFiles.has(norm)) {
          this.deltaCurrentFiles.set(norm, text);
        }
      } catch {
        // Ignore unreadable optional baseline files
      }
    }
  }

  attachDeltaSpec(
    spec: BehavioralDeltaSpec,
    baselineProgram?: IRProgram,
  ): Result<DeltaSessionError, void> {
    this.deltaSpec = spec;
    this.seedDeltaAllowedFilesFromDisk(spec);
    if (baselineProgram !== undefined) {
      const created = createDeltaSession(spec, baselineProgram);
      if (created.tag === "Err") return created;
      this.deltaSession = created.value;
    } else {
      this.deltaSession = null;
    }
    return Ok(undefined);
  }

  attachDeltaSession(
    session: DeltaSessionState,
    baselineFiles?: Readonly<Record<string, string>>,
  ): void {
    this.deltaSession = session;
    this.deltaSpec = session.spec;
    this.deltaBaselineProgramFiles.clear();
    for (const mod of session.baselineProgram.modules.values()) {
      const norm = mod.file.replaceAll("\\", "/").replace(/^\.\//, "").trim();
      if (norm.length > 0) this.deltaBaselineProgramFiles.add(norm);
    }
    if (baselineFiles !== undefined) {
      for (const [rawPath, text] of Object.entries(baselineFiles)) {
        const norm = rawPath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
        if (norm.length === 0) continue;
        this.deltaBaselineFiles.set(norm, text);
        this.deltaCurrentFiles.set(norm, text);
        this.deltaBaselineProgramFiles.add(norm);
      }
    }
    this.seedDeltaAllowedFilesFromDisk(session.spec);
  }

  getDeltaSession(): DeltaSessionState | null {
    return this.deltaSession;
  }

  evaluateDeltaStopReadiness(): DeltaStopReadiness | null {
    if (this.deltaSession === null) return null;
    return evaluateStopReadiness(this.deltaSession);
  }

  private buildDeltaPreStopProblems(): readonly OpenProblem[] {
    if (this.deltaSession === null) return [];
    const readiness = evaluateStopReadiness(this.deltaSession);
    if (readiness.allowStop) return [];
    const out: OpenProblem[] = [];
    for (const missing of readiness.remainingRequirements) {
      const targetFile =
        missing.matchedProcs[0]?.split("::")[0] ??
        this.deltaSession.spec.allowedFiles[0] ??
        "delta-spec";
      out.push({
        key: `delta:missing:${this.deltaSession.spec.id}:${missing.requirementId}`,
        kind: "surface",
        file: targetFile,
        code: "DELTA001",
        summary: `DELTA001 (${this.deltaSession.spec.id}): missing ${missing.requirementId} (${missing.description}) - ${missing.evidence}`,
        createdAtEpoch: this.openProblems.epoch,
      });
    }
    for (const extra of readiness.extraDivergences) {
      out.push({
        key: `delta:extra:${this.deltaSession.spec.id}:${extra.kind}:${extra.procKey}`,
        kind: "surface",
        file: extra.file,
        code: "DELTA002",
        summary: `DELTA002 (${this.deltaSession.spec.id}): ${extra.kind}(${extra.procKey}) - ${extra.detail}`,
        createdAtEpoch: this.openProblems.epoch,
      });
    }
    return out;
  }

  private evaluateDeltaCheckpointAfterEdit(
    relPath: string,
    beforeEditText: string | null,
    currentDiskContent: string | undefined,
    isNewFile: boolean,
  ): string | null {
    if (this.deltaSession === null && this.deltaSpec === null) {
      return null;
    }
    if (relPath.length === 0 || relPath.startsWith("..") || currentDiskContent === undefined) {
      return null;
    }
    if (!/\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go)$/i.test(relPath)) {
      return null;
    }
    const activeSpec = this.deltaSession?.spec ?? this.deltaSpec;
    if (activeSpec?.allowTestFiles === true && isTestFilePath(relPath)) {
      return null;
    }
    if (!isNewFile && !this.deltaBaselineFiles.has(relPath) && beforeEditText !== null) {
      this.deltaBaselineFiles.set(relPath, beforeEditText);
    }
    const knownBaseline = this.deltaBaselineFiles.get(relPath);
    if (
      !isNewFile &&
      knownBaseline !== undefined &&
      currentDiskContent === knownBaseline &&
      !this.deltaBaselineProgramFiles.has(relPath)
    ) {
      this.deltaCurrentFiles.delete(relPath);
    } else {
      this.deltaCurrentFiles.set(relPath, currentDiskContent);
    }

    if (this.deltaSession === null && this.deltaSpec !== null) {
      const baseRecord: Record<string, string> = {};
      for (const [k, v] of this.deltaBaselineFiles.entries()) {
        baseRecord[k] = v;
        this.deltaBaselineProgramFiles.add(k);
      }
      const baseIrRes =
        Object.keys(baseRecord).length > 0
          ? this.extractDeltaIR(baseRecord)
          : Ok<string, readonly IRModule[]>([]);
      if (baseIrRes.tag === "Err") return null;
      const baseProg = linkBehaviorProgram(baseIrRes.value);
      const created = createDeltaSession(this.deltaSpec, baseProg);
      if (created.tag === "Err") return null;
      this.deltaSession = created.value;
    }

    if (this.deltaSession === null) return null;
    const currRecord: Record<string, string> = {};
    for (const [k, v] of this.deltaCurrentFiles.entries()) {
      currRecord[k] = v;
    }
    const currIrRes =
      Object.keys(currRecord).length > 0
        ? this.extractDeltaIR(currRecord)
        : Ok<string, readonly IRModule[]>([]);
    if (currIrRes.tag === "Err") return null;
    const currProg = linkBehaviorProgram(currIrRes.value);
    const stepRes = recordDeltaCheckpoint(this.deltaSession, currProg, relPath);
    if (stepRes.tag === "Err") return null;
    this.deltaSession = stepRes.value.session;
    this.onDeltaCheckpoint?.(stepRes.value.checkpoint);
    return stepRes.value.checkpoint.progressHint;
  }

  recordDeltaFileDeleted(filePath: string): string | null {
    if (this.deltaSession === null) return null;
    const { relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    if (relPath.length === 0 || relPath.startsWith("..")) return null;
    if (!this.deltaCurrentFiles.has(relPath)) return null;
    this.deltaCurrentFiles.delete(relPath);
    const currRecord: Record<string, string> = {};
    for (const [k, v] of this.deltaCurrentFiles.entries()) {
      currRecord[k] = v;
    }
    const currIrRes =
      Object.keys(currRecord).length > 0
        ? this.extractDeltaIR(currRecord)
        : Ok<string, readonly IRModule[]>([]);
    if (currIrRes.tag === "Err") return null;
    const currProg = linkBehaviorProgram(currIrRes.value);
    const stepRes = recordDeltaCheckpoint(this.deltaSession, currProg, `${relPath}(deleted)`);
    if (stepRes.tag === "Err") return null;
    this.deltaSession = stepRes.value.session;
    this.onDeltaCheckpoint?.(stepRes.value.checkpoint);
    return stepRes.value.checkpoint.progressHint;
  }

  getFileSystemProvider(): FileSystemProvider {
    return this.fsProvider;
  }

  getSemanticGateRegistry(): SemanticGateRegistry {
    return this.semanticGateRegistry;
  }

  getSessionHistory(): SessionHistoryIndex {
    return this.sessionHistory;
  }

  consumePendingAutoHeal(filePath: string): VfsAutoHealPlan | null {
    const { relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    const plan = this.pendingAutoHealByRelPath.get(relPath);
    if (plan === undefined) {
      return null;
    }
    this.pendingAutoHealByRelPath.delete(relPath);
    return plan;
  }

  private isBarrelInspectEnabled(): boolean {
    return this.modules.has("inspect") || this.modules.has("ts") || this.modules.has("shell");
  }

  private isAffectedTestInspectEnabled(): boolean {
    return this.modules.has("inspect") || this.modules.has("shell");
  }

  private isSurfaceInspectEnabled(): boolean {
    if (!this.modules.has("inspect")) return false;
    const envVal = readIdeEnv("SURFACES");
    if (envVal === "0") return false;
    if (envVal === "1") return true;
    return (
      this.getMemoryGraph() !== null ||
      existsSync(join(this.workspaceRoot, ".wingbox", "config.yaml"))
    );
  }

  /**
   * PreToolUse guard evaluated BEFORE a tool executes (100% silent on `--modules none`):
   * 1. Hard-blocks (`Block`) destructive git wipeout commands (`git stash`, `git reset --hard`,
   *    `git checkout -- .|<edited>`, `git restore .|<edited>`, `git clean -f`) when committed edits exist.
   * 2. Emits soft warning (`Warn`) on direct `read`/`bash` access to `node_modules` internals
   *    (allows `.d.ts`, `.bin/`, `-not -path`/`--exclude`, and compound `&&` commands touching `src/`).
   * 3. Hard-blocks (`Block`) `write`/`edit` introducing NEW local JS/TS syntax errors (~1ms in-memory).
   * 4. Hard-blocks (`Block`) `write`/`edit` introducing forbidden or deep-import (`ARCH004`) violations.
   */
  beforeToolCall(
    toolName: string,
    args: unknown,
    options?: {
      readonly committedFiles?: readonly string[];
      readonly deferSemanticGate?: boolean;
      readonly advisory?: boolean;
      readonly autofix?: boolean;
      readonly respect_gitignore?: boolean;
    },
  ): PreToolGateDecision {
    if (this.modules.size === 0) {
      return { tag: "Allow" };
    }

    if (
      toolName === "bash" &&
      typeof args === "object" &&
      args !== null &&
      !Array.isArray(args)
    ) {
      const rec = args as Readonly<Record<string, unknown>>;
      const rawCommand = typeof rec["command"] === "string" ? rec["command"] : "";

      if (this.modules.has("arch") || this.modules.has("shell")) {
        const policyDecision = evaluatePolicyWriteProtectionPreGate(
          toolName,
          rawCommand,
          this.workspaceRoot,
        );
        if (policyDecision.tag === "Block") {
          return policyDecision;
        }
      }

      if (this.modules.has("shell")) {
        const hasArchPolicy = existsSync(join(this.workspaceRoot, ".wingbox", "config.yaml"));
        const containmentDecision = evaluateWorkspaceContainmentPreGate(
          toolName,
          rawCommand,
          this.workspaceRoot,
          { allowTmpScratch: !hasArchPolicy },
        );
        if (containmentDecision.tag === "Block") {
          return containmentDecision;
        }
      }

      if (options?.committedFiles !== undefined && options.committedFiles.length > 0) {
        const gitDecision = evaluateDestructiveGitPreGate(toolName, rawCommand, {
          committedFiles: options.committedFiles,
        });
        if (gitDecision.tag === "Block") {
          return gitDecision;
        }
      }

      if (
        (this.modules.has("inspect") || this.modules.has("shell")) &&
        readIdeEnv("HEAD_TEST_ORACLE") !== "0" &&
        hasSnapshotUpdateFlag(rawCommand)
      ) {
        this.snapshotUpdateFlagObserved = true;
        return {
          tag: "Warn",
          gate: "policy",
          reason:
            "warning HTST001: snapshot-update flag (-u/--updateSnapshot) detected; modified HEAD snapshots will be verified against HEAD before stop.",
        };
      }
    }

    if (
      (toolName === "read" || toolName === "bash") &&
      this.modules.has("shell") &&
      typeof args === "object" &&
      args !== null &&
      !Array.isArray(args)
    ) {
      const rec = args as Readonly<Record<string, unknown>>;
      const rawTarget =
        toolName === "read"
          ? typeof rec["path"] === "string"
            ? rec["path"]
            : ""
          : typeof rec["command"] === "string"
            ? rec["command"]
            : "";
      const nmDecision = evaluateNodeModulesPreGate(toolName, rawTarget);
      if (nmDecision.tag === "Block" || nmDecision.tag === "Warn") {
        return nmDecision;
      }
    }

    if (toolName === "write" || toolName === "edit") {
      const enableSyntaxGate = this.modules.has("ts") || this.modules.has("inspect");
      const enableArchGate = this.modules.has("arch");
      const advisory = options?.advisory === true && options.autofix === true && !enableArchGate;
      const complete = options?.autofix === true && (advisory || !options.deferSemanticGate);
      const rawPath =
        typeof args === "object" && args !== null && !Array.isArray(args)
          ? (args as Readonly<Record<string, unknown>>)["path"]
          : undefined;
      let initialSource: string | null = null;
      if (typeof rawPath === "string" && rawPath.trim().length > 0) {
        const { absFile, relPath } = normalizeRelativePath(this.workspaceRoot, rawPath);
        this.pendingAutoHealByRelPath.delete(relPath);
        if (relPath.length > 0 && !relPath.startsWith("..")) {
          try {
            const diskText = existsSync(absFile) ? readFileSync(absFile, "utf8") : null;
            if (!this.initialContentByPath.has(relPath)) {
              this.initialContentByPath.set(relPath, diskText);
              if (toolName === "write" && diskText === null) {
                this.createdFiles.add(relPath);
              }
            }
            initialSource = this.initialContentByPath.get(relPath) ?? null;
            if (diskText !== null) {
              this.lastKnownFileContentByPath.set(relPath, diskText);
            }
          } catch {
            // ignore unreadable pre-edit baseline
          }
        }
      }

      if (enableSyntaxGate && this.modules.has("ts") && typeof rawPath === "string" && TS_EXTENSION_RE.test(rawPath)) {
        this.capturePreEditTsBaseline(rawPath);
      }

      const tsEngine =
        enableSyntaxGate && this.modules.has("ts") && typeof rawPath === "string" && TS_EXTENSION_RE.test(rawPath)
          ? this.getTsEngineForFile(rawPath)
          : null;

      const mode = resolveBehavioralGateMode(this.workspaceRoot);
      let warning: Extract<PreToolGateDecision, { tag: "Warn" }> | undefined;
      // Do not return early on Warn: semantic checks and auto-healing must still run.
      const finish = (decision: PreToolGateDecision = { tag: "Allow" }): PreToolGateDecision => {
        if (decision.tag === "Block") return decision;
        if (!warning) return decision;
        if (decision.tag === "Allow") return warning;
        return { ...decision, reason: decision.reason + "\n" + warning.reason };
      };
      let syntaxBlockDecision: PreToolGateDecision | null = null;
      let archBlock: PreToolGateDecision | null = null;
      if (enableSyntaxGate || enableArchGate) {
        const res = evaluatePreEditWriteInWorkspace(this.workspaceRoot, toolName, args, {
          reuseGate: this.reuseGate,
          enableSyntaxGate,
          enableArchGate,
          behavioralGate: mode,
          fsProvider: this.fsProvider,
        });
        if (res.tag === "Ok" && res.value.tag === "Warn") warning = res.value;
        if (res.tag === "Ok" && res.value.tag === "Block") {
          if (res.value.gate === "policy" || res.value.gate === "behavioral") return res.value;
          if (res.value.gate === "arch") {
            if (!options?.autofix || !tsEngine || options.deferSemanticGate) return res.value;
            archBlock = res.value;
          } else {
            syntaxBlockDecision = res.value;
          }
        }
      }

      let semanticBlockDecision: PreToolGateDecision | null = null;
      if (
        syntaxBlockDecision === null &&
        enableSyntaxGate &&
        isSemanticGateEnabled() &&
        options?.deferSemanticGate !== true
      ) {
        const semRes = evaluateSemanticPreCommitGate(this.workspaceRoot, toolName, args, {
          tsEngine,
          registry: this.semanticGateRegistry,
        });
        if (semRes.tag === "Ok" && semRes.value.tag === "Block") {
          semanticBlockDecision = semRes.value;
        }
      }

      if (
        archBlock === null &&
        (syntaxBlockDecision !== null || semanticBlockDecision !== null) &&
        enableSyntaxGate &&
        isVfsAutoHealEnabled()
      ) {
        const archRules = enableArchGate ? this.loadWorkspaceArchRules() : undefined;
        const memGraph = this.modules.has("inspect") ? this.getMemoryGraph() : null;
        const healPlan = planVfsAutoHealForEditWrite(this.workspaceRoot, toolName, args, {
          tsEngine,
          memGraph,
          ...(archRules !== undefined ? { archRules } : {}),
          registry: this.semanticGateRegistry,
          enableSyntaxHeal: true,
          enableSemanticHeal: this.modules.has("ts") && isSemanticGateEnabled(),
          initialSource,
          advisory,
          repairPublicImports: complete,
          respect_gitignore: options?.respect_gitignore,
          enableInspectionHeal: this.modules.has("inspect"),
        });
        if (healPlan !== null) {
          if (!advisory && this.modules.has("inspect") && readIdeEnv("COMP001") !== "0") {
            const proposed = this.resolveProposedEditWrite(toolName, args);
            const compDecision = evaluateBooleanComplexityGate({
              relPath: healPlan.relPath,
              beforeContent: proposed?.beforeContent ?? null,
              afterContent: healPlan.healedContent,
            });
            if (compDecision.tag === "Block") {
              return compDecision;
            }
            if (compDecision.tag === "Warn") {
              warning = warning
                ? { ...warning, reason: `${warning.reason}\n${compDecision.reason}` }
                : compDecision;
            }
          }
          if (healPlan.needsInput) warning = undefined;
          else if (mode !== "off" && healPlan.healedContent !== healPlan.expectedRawContent) {
            const checked = evaluatePreEditWriteInWorkspace(
              this.workspaceRoot,
              "write",
              { path: healPlan.relPath, content: healPlan.healedContent },
              { enableSyntaxGate: false, enableArchGate: false, behavioralGate: mode, fsProvider: this.fsProvider },
            );
            if (checked.tag === "Ok") {
              if (checked.value.tag === "Block") return checked.value;
              warning = checked.value.tag === "Warn" ? checked.value : undefined;
            }
          }
          this.pendingAutoHealByRelPath.set(healPlan.relPath, healPlan);
          if (healPlan.needsInput || !advisory || !semanticBlockDecision) return finish();
          const remaining = evaluateSemanticPreCommitGate(this.workspaceRoot,"write",
            {path:healPlan.relPath,content:healPlan.healedContent},{tsEngine,registry:this.semanticGateRegistry});
          if (remaining.tag !== "Ok" || remaining.value.tag !== "Block") return finish();
          semanticBlockDecision = remaining.value;
        }
      }

      // E reports syntax and complexity once, against the final transaction buffer.
      if (advisory && semanticBlockDecision?.tag === "Block") {
        const details = semanticBlockDecision.reason.split("\n").slice(1, -1).join("\n");
        return finish({ tag: "Warn", gate: "semantic", reason: "Warning. Check unresolved references:\n" + details });
      }
      if (syntaxBlockDecision !== null) {
        return advisory ? { tag: "Allow" } : syntaxBlockDecision;
      }
      if (semanticBlockDecision !== null) {
        return semanticBlockDecision;
      }

      if (!advisory && this.modules.has("inspect") && readIdeEnv("COMP001") !== "0") {
        const proposed = this.resolveProposedEditWrite(toolName, args);
        if (proposed !== null) {
          const compDecision = evaluateBooleanComplexityGate({
            relPath: proposed.relPath,
            beforeContent: proposed.beforeContent,
            afterContent: proposed.afterContent,
          });
          if (compDecision.tag === "Block") {
            return compDecision;
          }
          if (compDecision.tag === "Warn") {
            warning = warning
              ? { ...warning, reason: `${warning.reason}\n${compDecision.reason}` }
              : compDecision;
          }
        }
      }

      // Clean edit/new-write pass: CRLF -> LF + unambiguous inspection auto-heal (never churn clean code with formatting-only edits)
      if (enableSyntaxGate && isVfsAutoHealEnabled()) {
        const archRules = enableArchGate ? this.loadWorkspaceArchRules() : undefined;
        const memGraph = this.modules.has("inspect") ? this.getMemoryGraph() : null;
        const healPlan = planVfsAutoHealForEditWrite(this.workspaceRoot, toolName, args, {
          tsEngine,
          memGraph,
          ...(archRules !== undefined ? { archRules } : {}),
          registry: this.semanticGateRegistry,
          enableSyntaxHeal: true,
          enableSemanticHeal: false,
          initialSource,
          advisory,
          repairPublicImports: complete,
          respect_gitignore: options?.respect_gitignore,
          enableInspectionHeal: this.modules.has("inspect"),
          enableRangeFormat: false,
        });
        if (healPlan !== null && (!archBlock || healPlan.fixes.some(f => f.category === "public_import"))) {
          this.pendingAutoHealByRelPath.set(healPlan.relPath, healPlan);
          return finish();
        }
      }
      if (archBlock) return archBlock;
      if (advisory && tsEngine) {
        const proposal = this.resolveProposedEditWrite(toolName,args);
        const rules = this.loadWorkspaceArchRules();
        if (proposal && rules) {
          const message = explainMissingExport(this.workspaceRoot,proposal.relPath,proposal.afterContent,
            rules,tsEngine,options.respect_gitignore);
          if (message) return finish({ tag: "Warn", gate: "arch", reason: message });
        }
      }
      return finish();
    }

    return { tag: "Allow" };
  }

  private resolveProposedEditWrite(
    toolName: "write" | "edit",
    args: unknown,
  ): {
    readonly relPath: string;
    readonly beforeContent: string | null;
    readonly afterContent: string;
  } | null {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return null;
    }
    const rec = args as Readonly<Record<string, unknown>>;
    const rawPath = rec["path"];
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      return null;
    }

    const { absFile, relPath } = normalizeRelativePath(this.workspaceRoot, rawPath);
    if (relPath.length === 0 || relPath.startsWith("..")) {
      return null;
    }

    let beforeContent: string | null = null;
    const providerText = this.fsProvider.readFile(absFile);
    if (providerText !== undefined) {
      beforeContent = providerText;
    } else if (existsSync(absFile)) {
      try {
        beforeContent = readFileSync(absFile, "utf8");
      } catch {
        beforeContent = null;
      }
    }

    if (toolName === "write") {
      if (typeof rec["content"] !== "string") {
        return null;
      }
      return {
        relPath,
        beforeContent,
        afterContent: rec["content"],
      };
    }

    const oldText = rec["oldText"];
    const newText = rec["newText"];
    if (
      typeof oldText !== "string" ||
      typeof newText !== "string" ||
      oldText.length === 0 ||
      beforeContent === null
    ) {
      return null;
    }
    const firstIdx = beforeContent.indexOf(oldText);
    if (firstIdx < 0) {
      return null;
    }
    const secondIdx = beforeContent.indexOf(oldText, firstIdx + 1);
    if (secondIdx >= 0) {
      return null;
    }
    return {
      relPath,
      beforeContent,
      afterContent:
        beforeContent.slice(0, firstIdx) +
        newText +
        beforeContent.slice(firstIdx + oldText.length),
    };
  }

  /**
   * Automatic turn-0 relevant module map using WingboxMemoryGraph.querySearchMap.
   * Returns null when neither `impact` nor `shell` is enabled, or when no Wingbox index exists.
   */
  initialTaskMap(prompt: string, respectGitignore = true): string | null {
    if (!this.modules.has("impact") && !this.modules.has("shell")) return null;
    const graph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    if (!graph) return null;
    const checked = new Map<string,boolean>();
    const visible = (path: string) => {
      if (!/^[\w@+.-]+(?:\/[\w@+.-]+)*$/.test(path) ||
          path.split("/").some(part => part.startsWith(".") || part === "node_modules")) return false;
      // An index can describe a file before its directory exists in this checkout.
      const ok = checked.get(path) ?? (existsSync(dirname(join(this.workspaceRoot, path)))
        ? allowed(this.workspaceRoot, [path], respectGitignore)
        : !respectGitignore || gitAllows(this.workspaceRoot, [path]));
      checked.set(path, ok);
      return ok;
    };
    const hint = taskMap(prompt, extractTaskKeywords(prompt), graph, this.loadWorkspaceArchRules(),
      visible, file => this.fsProvider.readFile(join(this.workspaceRoot,file)));
    if (hint !== null) this.seenMapHints.add(hint);
    return hint;
  }

  getTsEngineForFile(filePath: string): TsEngine | null {
    const { absFile } = normalizeRelativePath(this.workspaceRoot, filePath);
    const packageRoot = findPackageRootForFile(this.workspaceRoot, absFile);
    return this.getOrCreateTsEngine(packageRoot);
  }

  getTsEngineForWorkspace(): TsEngine | null {
    return this.getOrCreateTsEngine(this.workspaceRoot);
  }

  getLoadedTsEngines(): readonly TsEngine[] {
    return [...this.tsEngines.values()];
  }

  /**
   * Disposes all cached in-process TsEngine instances and evicts bounded clean/immutable
   * buffer pools to maximize RAM headroom before spawning heavy external shell runners.
   */
  releaseTsEngines(): number {
    const count = this.tsEngines.size;
    for (const engine of this.tsEngines.values()) {
      engine.dispose();
    }
    this.tsEngines.clear();
    clearSharedImmutableCache();
    this.fsProvider.evictCleanBuffers?.();
    return count;
  }

  getTsEngineMemoryStats(): readonly TsEngineMemoryStats[] {
    return [...this.tsEngines.values()].map((engine) => engine.getMemoryStats());
  }

  getMemoryGraph(): WingboxMemoryGraph | null {
    return WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
  }

  getEditedFiles(): readonly string[] {
    return [...this.affectedTestState.editedFiles.keys()];
  }

  /**
   * Computes downstream blast radius (direct + transitive callers) for a workspace-relative file
   * from WingboxMemoryGraph in <1ms (cached per session). Used to prioritize root-cause errors
   * ahead of leaf errors in OpenProblems and virtual-tsc.
   */
  getFileBlastRadius(relFile: string): number {
    const norm = relFile.replaceAll("\\", "/").replace(/^\.\//, "");
    if (norm.length === 0) return 0;
    const cached = this.blastRadiusCache.get(norm);
    if (cached !== undefined) return cached;
    let score = 0;
    const graph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    if (graph !== null) {
      const impact = graph.queryImpactAndUsages(norm);
      if (impact !== null) {
        score = impact.totalCount;
      }
    }
    this.blastRadiusCache.set(norm, score);
    return score;
  }

  /**
   * Snapshots pre-existing TypeScript error fingerprints BEFORE a file's first edit
   * so afterEdit and OpenProblems only report/block on newly introduced errors.
   */
  capturePreEditTsBaseline(filePath: string): void {
    if (!this.modules.has("ts")) return;
    const { absFile, relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    if (relPath.length === 0 || relPath.startsWith("..") || !TS_EXTENSION_RE.test(absFile)) {
      return;
    }
    if (this.baselineTsDiagCountsByFile.has(relPath)) {
      return;
    }
    if (!existsSync(absFile)) {
      this.baselineTsDiagCountsByFile.set(relPath, new Map());
      return;
    }
    const packageRoot = findPackageRootForFile(this.workspaceRoot, absFile);
    const engine = this.getOrCreateTsEngine(packageRoot);
    if (engine === null) return;
    const content = this.fsProvider.readFile(absFile);
    if (content === undefined) return;
    const baseRes = engine.checkSnippet({
      file: absFile,
      content,
      includeWarnings: false,
      includeHints: false,
      maxDiagnostics: TS_ENGINE_FETCH_LIMIT,
    });
    if (baseRes.tag === "Ok") {
      this.baselineTsDiagCountsByFile.set(
        relPath,
        countTsDiagFingerprints(baseRes.value.diagnostics),
      );
    }
  }

  loadWorkspaceArchRules(): ParsedArchRules | undefined {
    const configPath = join(this.workspaceRoot, ".wingbox", "config.yaml");
    if (!existsSync(configPath)) {
      return undefined;
    }
    try {
      const yamlText = readFileSync(configPath, "utf8");
      const parsed = parseArchConfigYaml(yamlText);
      return parsed.tag === "Ok" ? parsed.value : undefined;
    } catch {
      return undefined;
    }
  }

  private getOrCreateTsEngine(packageRoot: string): TsEngine | null {
    const existing = this.tsEngines.get(packageRoot);
    if (existing !== undefined) {
      return existing;
    }
    const created = TsEngine.create(packageRoot, { fsProvider: this.fsProvider });
    if (created.tag === "Err") {
      return null;
    }
    const archRules = this.loadWorkspaceArchRules();
    if (archRules !== undefined) {
      created.value.setArchRules(archRules);
    }
    // Never retain multiple heavy scoped monorepo TsEngine instances concurrently in RAM
    if (created.value.isScopedWorkingSet()) {
      for (const [key, eng] of [...this.tsEngines.entries()]) {
        if (eng.isScopedWorkingSet()) {
          eng.dispose();
          this.tsEngines.delete(key);
        }
      }
    }
    if (this.tsEngines.size >= MAX_CACHED_TS_ENGINES) {
      const oldestKey = this.tsEngines.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.tsEngines.get(oldestKey);
        oldest?.dispose();
        this.tsEngines.delete(oldestKey);
      }
    }
    this.tsEngines.set(packageRoot, created.value);
    return created.value;
  }

  private runArchDiagnostics(absFile: string): readonly EnrichedDiagnostic[] {
    const prevArch = process.env["AILERON_IDE_ARCH"];
    process.env["AILERON_IDE_ARCH"] = "1";
    try {
      return collectWingboxArchDiagnostics(this.workspaceRoot, [absFile]);
    } finally {
      if (prevArch === undefined) {
        delete process.env["AILERON_IDE_ARCH"];
      } else {
        process.env["AILERON_IDE_ARCH"] = prevArch;
      }
    }
  }

  /**
   * Run enabled post-edit checks (`ts`, `impact`, `arch`, `inspect`) for a single modified file
   * and return compact unified hints (`hint-format.ts`, zero brackets/branding).
   */
  afterEdit(
    filePath: string,
    options?: { readonly isNewFile?: boolean; readonly beforeContent?: string },
  ): IdeHintResult {
    const runBarrelInspect = this.isBarrelInspectEnabled();
    const trackAffectedTests = this.isAffectedTestInspectEnabled();
    const hasDeltaTracking = this.deltaSession !== null || this.deltaSpec !== null;
    if (
      !this.modules.has("ts") &&
      !this.modules.has("impact") &&
      !this.modules.has("arch") &&
      !runBarrelInspect &&
      !trackAffectedTests &&
      !hasDeltaTracking
    ) {
      return EMPTY_HINT_RESULT;
    }

    const { absFile, relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    const lines: string[] = [];
    let tsCount = 0;
    let impactCount = 0;
    let archCount = 0;
    let inspectCount = 0;

    if (trackAffectedTests && relPath.length > 0 && !relPath.startsWith("..")) {
      this.affectedTestState = recordEditedSourceFile(this.affectedTestState, relPath);
      this.fallbackImportGraph.updateFile(relPath);
    }

    let currentDiskContent: string | undefined;
    if (relPath.length > 0 && !relPath.startsWith("..") && existsSync(absFile)) {
      try {
        currentDiskContent = readFileSync(absFile, "utf8");
      } catch {
        currentDiskContent = undefined;
      }
    }

    if (relPath.length > 0 && !relPath.startsWith("..")) {
      this.openProblems = acknowledgeSurfaceDependent(this.openProblems, relPath);
      const isTestArtifact = isTrackedTestArtifactPath(relPath);
      const isTestFile =
        isTestFilePath(relPath) && !isSnapshotFilePath(relPath) && !isTestFixtureFilePath(relPath);
      if (isTestFile) {
        this.editedTestFiles.add(relPath);
      }
      const beforeEditText =
        options?.isNewFile === true
          ? null
          : options?.beforeContent ?? this.lastKnownFileContentByPath.get(relPath) ?? null;
      if (!this.initialContentByPath.has(relPath)) {
        this.initialContentByPath.set(relPath, beforeEditText);
      }
      if (options?.isNewFile === true) {
        this.createdFiles.add(relPath);
      }
      const historyEditRes = recordFileEdit(this.sessionHistory, {
        file: relPath,
        isTestFile,
        beforeContent: beforeEditText,
        afterContent: currentDiskContent ?? null,
      });
      this.sessionHistory = historyEditRes.nextState;
      if (
        (this.modules.has("inspect") || this.modules.has("shell")) &&
        historyEditRes.diagnostic !== null
      ) {
        lines.push(historyEditRes.diagnostic.formatted);
        inspectCount += 1;
      }

      // Reset live pre-stop verification gates on every new edit so fixes are re-verified.
      this.headTestOracleRan = false;
      this.diffCoveragePreStopRan = false;

      // SHDW001: Polyglot duplicate-symbol / wrong-folder shadowing guard on newly created prod files.
      if (
        options?.isNewFile === true &&
        !isTestFile &&
        currentDiskContent !== undefined &&
        (this.modules.has("inspect") || this.modules.has("impact")) &&
        readIdeEnv("SYMBOL_SHADOWING") !== "0" &&
        !this.seenShadowingFiles.has(relPath)
      ) {
        const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
        const existingFiles =
          memGraph !== null ? memGraph.getIndexedPaths() : this.getWorkspaceTrackedFiles();
        const shadowFindings = detectShadowedSymbols({
          newFile: relPath,
          newContent: currentDiskContent,
          existingFiles,
          existingSymbolLookup: (symbol): readonly ExistingSymbolCandidate[] => {
            if (memGraph === null) return [];
            const res = memGraph.querySymbolUsagesByName(symbol);
            return res.defFiles.map((defFile) => {
              const importerCount = memGraph.getImporterCount(defFile);
              return {
                symbol,
                existingFile: defFile,
                callers: Math.max(importerCount, res.usages.length > 0 ? 1 : 0),
              };
            });
          },
        });
        const formattedShadow = formatSymbolShadowingHint(shadowFindings);
        if (formattedShadow.length > 0) {
          this.seenShadowingFiles.add(relPath);
          lines.push(formattedShadow);
          inspectCount += 1;
        }
      }

      // HTST001: Pre-existing HEAD test, snapshot, and fixture tampering guard.
      let htst001Emitted = false;
      if (
        isTestArtifact &&
        options?.isNewFile !== true &&
        currentDiskContent !== undefined &&
        (this.modules.has("inspect") || this.modules.has("shell")) &&
        readIdeEnv("HEAD_TEST_ORACLE") !== "0"
      ) {
        let headContent = this.headTestContentByPath.get(relPath);
        if (headContent === undefined) {
          const headRes = readGitHeadFileContent(this.workspaceRoot, relPath);
          headContent = headRes.tag === "Ok" ? headRes.value : null;
          this.headTestContentByPath.set(relPath, headContent);
        }
        if (headContent !== null) {
          const recentlyFailed =
            this.didTestRecentlyFail(relPath) || historyEditRes.weakeningDiagnostic !== null;
          const tamperFinding = detectPreExistingTestTampering({
            file: relPath,
            isTrackedInHead: true,
            beforeContent: headContent,
            afterContent: currentDiskContent,
            recentlyFailed,
          });
          if (tamperFinding !== null) {
            this.tamperedHeadTestFiles.add(relPath);
            lines.push(formatHeadTestTamperHint(tamperFinding));
            inspectCount += 1;
            htst001Emitted = true;
          } else if (historyEditRes.weakeningDiagnostic !== null) {
            this.tamperedHeadTestFiles.add(relPath);
          } else {
            this.tamperedHeadTestFiles.delete(relPath);
          }
        }
      }
      if (
        !htst001Emitted &&
        (this.modules.has("inspect") || this.modules.has("shell")) &&
        historyEditRes.weakeningDiagnostic !== null
      ) {
        lines.push(historyEditRes.weakeningDiagnostic.formatted);
        inspectCount += 1;
      }
    }

    // 1. TypeScript diagnostics (per-package tsconfig.json lookup, Biome-style Top-5 + cross-edit dedup)
    if (this.modules.has("ts") && TS_EXTENSION_RE.test(absFile) && existsSync(absFile)) {
      const packageRoot = findPackageRootForFile(this.workspaceRoot, absFile);
      const engine = this.getOrCreateTsEngine(packageRoot);
      if (engine !== null) {
        const diagRes = engine.getDiagnostics({
          files: [absFile],
          includeWarnings: false,
          includeHints: true,
          maxDiagnostics: TS_ENGINE_FETCH_LIMIT,
        });
        if (diagRes.tag === "Ok") {
          const baselineCounts = this.baselineTsDiagCountsByFile.get(relPath);
          const filteredDiags = filterNewlyIntroducedTsDiagnostics(
            diagRes.value.diagnostics,
            baselineCounts,
          );
          const prevSnapshot = this.lastTsDiagSnapshotByFile.get(relPath);
          const selected = selectTopTsDiagnostics({
            workspaceRoot: this.workspaceRoot,
            editedRelPath: relPath,
            diagnostics: filteredDiags,
            totalReportedCount: filteredDiags.length,
            ...(prevSnapshot !== undefined ? { prevSnapshot } : {}),
            maxDiagnostics: DEFAULT_MAX_TS_DIAGNOSTICS,
          });
          for (const line of selected.lines) {
            lines.push(line);
          }
          tsCount += selected.emittedCount;
          this.lastTsDiagSnapshotByFile.set(relPath, selected.nextSnapshot);

          const fileBlast = this.getFileBlastRadius(relPath);
          const activeTsForFile = filteredDiags
            .filter(
              (d) =>
                d.severity === "error" &&
                !SUPPRESSED_EDIT_TS_CODES.has(d.code) &&
                !(d.code === 2318 && d.relativeFile === "<project>") &&
                !isUnfixableRuntimeBuiltinTs2307(this.workspaceRoot, d),
            )
            .map((d) => {
              const dRel = (
                isAbsolute(d.file) ? relative(this.workspaceRoot, d.file) : d.relativeFile
              ).replaceAll("\\", "/");
              return {
                file: dRel.length > 0 ? dRel : d.relativeFile,
                code: d.code,
                line: d.line,
                message: d.message,
                ...(fileBlast > 0 ? { blastRadius: fileBlast } : {}),
              };
            });
          this.openProblems = reconcileFileTsProblems(this.openProblems, relPath, activeTsForFile);

          // 1a-ii. Predictive Type Witnesses (Curry-Howard TS2420/TS2322/TS2345/TS2304/TS2339) + TYPE001-TYPE004 Contracts
          if (readIdeEnv("TYPE_CONTRACTS") !== "0") {
            const program = engine.getProgram();
            if (program !== undefined) {
              const resolvedAbs = engine.resolveAbsPath(absFile);
              if (filteredDiags.length > 0) {
                const predPlan = planPredictiveTypeInference(program, resolvedAbs, relPath);
                if (predPlan.tag === "Ok" && predPlan.value.witnesses.length > 0) {
                  const witnessLines = formatPredictiveTypeHints(predPlan.value.witnesses, 2);
                  for (const wl of witnessLines) {
                    lines.push(wl);
                    tsCount += 1;
                  }
                }
              }
              const beforeText =
                options?.beforeContent ?? this.lastKnownFileContentByPath.get(relPath) ?? null;
              const contractRes = evaluateTypeContractGates(program, resolvedAbs, {
                relPath,
                workspaceRoot: this.workspaceRoot,
                beforeContent: beforeText,
                maxFindings: 2,
              });
              if (contractRes.tag === "Ok" && contractRes.value.length > 0) {
                const contractLines = formatTypeContractHints(contractRes.value, 2);
                for (const cl of contractLines) {
                  lines.push(cl);
                  tsCount += 1;
                }
              }
            }
          }
        }
      }
    }

    // 1b. Python syntax + local import/__all__ sanity check
    if (
      (this.modules.has("ts") || this.modules.has("inspect")) &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      isPythonFilePath(absFile) &&
      existsSync(absFile)
    ) {
      const pyRes = checkPythonFileSanity(this.workspaceRoot, relPath);
      if (pyRes.tag === "Ok") {
        const pyProblems = pyRes.value.map((d) => ({
          file: d.file,
          code: d.code,
          line: d.line,
          message: d.message,
        }));
        this.openProblems = reconcileFilePyProblems(this.openProblems, relPath, pyProblems);
        const emittedPy = pyRes.value.slice(0, DEFAULT_MAX_PY_DIAGNOSTICS);
        for (const diag of emittedPy) {
          lines.push(diag.formatted);
        }
        inspectCount += emittedPy.length;
        if (pyRes.value.length > emittedPy.length) {
          lines.push(
            `... +${pyRes.value.length - emittedPy.length} more Python diagnostic(s) suppressed (showing top ${DEFAULT_MAX_PY_DIAGNOSTICS})`,
          );
        }
      }
      // Cross-file Python fixes (e.g. adding a symbol imported by sibling __init__.py) clear open py problems
      this.recheckOpenPyProblems(relPath);
    }

    const runBarrelForThisEdit = runBarrelInspect && options?.isNewFile !== false;
    const memGraph =
      (this.modules.has("impact") || this.modules.has("inspect") || runBarrelForThisEdit) &&
      relPath.length > 0 &&
      !relPath.startsWith("..")
        ? WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot)
        : null;

    // 2. Wingbox in-memory impact + symbol usages + related tests (emit once per file per session)
    if (
      this.modules.has("impact") &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      !isTestFilePath(relPath) &&
      memGraph !== null
    ) {
      memGraph.reindexFile(relPath);
      if (!this.seenImpactFiles.has(relPath)) {
        const rawSummary = memGraph.queryImpactAndUsages(relPath);
        if (rawSummary !== null) {
          let scopedSummary = rawSummary;
          const srcFeat =
            /^src\/([^/]+)\//.exec(relPath)?.[1] ??
            /^(?:packages|applications|apps)\/[^/]+\/src\/(?:app\/)?(?:store\/|containers\/|components\/)?([^/]+)\//.exec(
              relPath,
            )?.[1] ??
            null;
          if (rawSummary.relatedTests.length > 4) {
            const stemMatches = rawSummary.relatedTests.filter((t) => isStemMatchedTest(relPath, t));
            const featureMatches =
              srcFeat !== null
                ? rawSummary.relatedTests.filter(
                    (t) => !stemMatches.includes(t) && (t.includes(`/${srcFeat}/`) || t.startsWith(`test/${srcFeat}/`)),
                  )
                : [];
            const narrowed = [...stemMatches, ...featureMatches];
            if (narrowed.length > 0) {
              scopedSummary = { ...scopedSummary, relatedTests: narrowed };
            }
          }
          if (
            srcFeat !== null &&
            (rawSummary.directCallers.length > 4 || rawSummary.transitiveCallers.length > 4)
          ) {
            const sameFeatDirect = rawSummary.directCallers.filter(
              (c) => c.includes(`/${srcFeat}/`) || c.startsWith(`src/${srcFeat}/`),
            );
            const sameFeatTrans = rawSummary.transitiveCallers.filter(
              (c) => c.includes(`/${srcFeat}/`) || c.startsWith(`src/${srcFeat}/`),
            );
            if (sameFeatDirect.length > 0 || sameFeatTrans.length > 0) {
              scopedSummary = {
                ...scopedSummary,
                directCallers: sameFeatDirect.length > 0 ? sameFeatDirect : scopedSummary.directCallers.slice(0, 3),
                transitiveCallers: sameFeatTrans,
              };
            }
          }
          const hint = formatWingboxImpactHint(scopedSummary);
          if (hint !== null) {
            this.seenImpactFiles.add(relPath);
            lines.push(hint);
            impactCount += 1;
          }
        }
      }
    }

    // 3. Barrel / Sibling Export Inspection (newly created files only; emit at most once per file per session)
    if (
      runBarrelForThisEdit &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      !this.seenBarrelInspectFiles.has(relPath)
    ) {
      const barrelRes = inspectBarrelExportInWorkspace(this.workspaceRoot, relPath, {
        ...(options?.isNewFile !== undefined ? { isNewFile: options.isNewFile } : {}),
        graph: memGraph,
      });
      if (barrelRes.tag === "Ok" && barrelRes.value !== null) {
        const formattedBarrel = formatBarrelExportHint(barrelRes.value);
        this.seenBarrelInspectFiles.add(relPath);
        lines.push(formattedBarrel);
        inspectCount += 1;
        this.openProblems = reconcileBarrelProblem(this.openProblems, relPath, formattedBarrel);
      } else if (barrelRes.tag === "Ok") {
        this.openProblems = reconcileBarrelProblem(this.openProblems, relPath, null);
      }
    }

    // 3b. Magic-number / hardcoded status-code (INSP003) & React hook transient Map/Set (INSP004)
    if (
      this.modules.has("inspect") &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      !isTestFilePath(relPath) &&
      existsSync(absFile)
    ) {
      const checkMagic =
        readIdeEnv("MAGIC_NUMBERS") !== "0" && !this.seenMagicNumberFiles.has(relPath);
      const checkReact =
        readIdeEnv("REACT_HOOK_HINTS") !== "0" && !this.seenReactHookFiles.has(relPath);
      if (checkMagic || checkReact) {
        try {
          const afterContent = readFileSync(absFile, "utf8");
          const prevContent =
            options?.beforeContent ?? this.lastKnownFileContentByPath.get(relPath) ?? null;

          if (checkMagic) {
            const magicFinding = inspectMagicNumbersInWorkspace({
              workspaceRoot: this.workspaceRoot,
              relPath,
              beforeContent: prevContent,
              afterContent,
              memGraph,
            });
            if (magicFinding !== null) {
              this.seenMagicNumberFiles.add(relPath);
              lines.push(formatMagicNumbersHint(magicFinding));
              inspectCount += 1;
            }
          }

          if (checkReact && isReactActiveForFile(this.workspaceRoot, relPath, afterContent)) {
            const reactFindings = inspectReactCode(relPath, prevContent, afterContent);
            const reactHint = formatReactInspectionsHint(reactFindings, 2);
            if (reactHint !== null) {
              this.seenReactHookFiles.add(relPath);
              lines.push(reactHint);
              inspectCount += 1;
            }
          }
        } catch {
          // Non-blocking inspections never fail edit flow
        }
      }
    }

    // 3b. Symbol-level Named-Barrel Export Inspection (`INSP002`) for edits to existing files
    if (
      runBarrelInspect &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      existsSync(absFile)
    ) {
      let currentContent: string | undefined;
      try {
        currentContent = readFileSync(absFile, "utf8");
      } catch {
        currentContent = undefined;
      }
      if (currentContent !== undefined) {
        const beforeContent = options?.beforeContent ?? this.lastKnownFileContentByPath.get(relPath);
        if (
          options?.isNewFile !== true &&
          beforeContent !== undefined &&
          beforeContent !== currentContent
        ) {
          const namedRes = inspectNewExportedSymbolsInBarrel(
            this.workspaceRoot,
            relPath,
            beforeContent,
            currentContent,
          );
          if (namedRes.tag === "Ok" && namedRes.value.length > 0) {
            this.openProblems = upsertNamedBarrelProblems(this.openProblems, namedRes.value);
            for (const finding of namedRes.value) {
              const dedupKey = `${finding.barrelFile}|${finding.sourceFile}|${finding.symbol}`;
              if (this.seenNamedBarrelHints.has(dedupKey)) continue;
              this.seenNamedBarrelHints.add(dedupKey);
              lines.push(formatNamedBarrelExportHint(finding));
              inspectCount += 1;
            }
          }
        }
        this.lastKnownFileContentByPath.set(relPath, currentContent);
      }
    } else if (
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      currentDiskContent !== undefined
    ) {
      this.lastKnownFileContentByPath.set(relPath, currentDiskContent);
    }

    // Live real-time resolution: re-check open `insp:barrel:*` problems when a barrel is edited,
    // and re-check `INSP002` named-barrel problems on any edit (barrel re-export OR external caller import)
    if (runBarrelInspect) {
      if (/(?:^|\/)(?:index\.[cm]?[jt]sx?|__init__\.py|mod\.rs|lib\.rs)$/i.test(relPath)) {
        this.recheckOpenBarrelProblems();
      } else {
        this.recheckOpenNamedBarrelProblems();
      }
    }

    // 4. Wingbox architecture boundary diagnostics
    if (this.modules.has("arch") && relPath.length > 0 && !relPath.startsWith("..")) {
      const archDiags = this.runArchDiagnostics(absFile);
      const activeArchForFile: Array<{
        readonly ruleId: string;
        readonly file: string;
        readonly line: number;
        readonly target: string;
        readonly summary: string;
      }> = [];
      for (const d of archDiags) {
        if (d.formatted.trim().length > 0) {
          lines.push(d.formatted.trim());
          archCount += 1;
          activeArchForFile.push({
            ruleId: `ARCH${String(d.code % 1000).padStart(3, "0")}`,
            file: d.relativeFile,
            line: d.line,
            target: `${d.relativeFile}:${d.line}`,
            summary: d.formatted.trim(),
          });
        }
      }
      this.openProblems = reconcileFileArchProblems(this.openProblems, relPath, activeArchForFile);
    }

    // 5. Wingbox 3-Surface Tracking System (`SURF001`, `SURF002`, `SURF003`)
    if (
      this.isSurfaceInspectEnabled() &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      isSurfaceInspectableFile(relPath)
    ) {
      const surfaceRes = inspectSurfacesInWorkspace(this.workspaceRoot, [relPath]);
      if (surfaceRes.tag === "Ok") {
        const problemInputs = surfaceRes.value.map((finding) =>
          surfaceFindingToProblemInput(finding),
        );
        this.openProblems = reconcileFileSurfaceProblems(this.openProblems, relPath, problemInputs);

        let emittedForFile = 0;
        for (const finding of surfaceRes.value) {
          if (emittedForFile >= 4) break;
          const formattedSurface = formatSurfaceFindingHint(finding);
          if (this.seenSurfaceHints.has(formattedSurface)) continue;
          this.seenSurfaceHints.add(formattedSurface);
          lines.push(formattedSurface);
          inspectCount += 1;
          emittedForFile += 1;
        }
      }
    }

    // 6. Optional BehaviorIR v2 DeltaSession live Lyapunov progress & extra-drift tracking
    if (hasDeltaTracking && relPath.length > 0 && !relPath.startsWith("..")) {
      const beforeForDelta =
        options?.isNewFile === true
          ? null
          : options?.beforeContent ?? this.initialContentByPath.get(relPath) ?? null;
      const deltaHint = this.evaluateDeltaCheckpointAfterEdit(
        relPath,
        beforeForDelta,
        currentDiskContent,
        options?.isNewFile === true,
      );
      if (deltaHint !== null && deltaHint.length > 0) {
        lines.push(deltaHint);
        inspectCount += 1;
      }
    }

    const total = tsCount + impactCount + archCount + inspectCount;
    return {
      formatted: lines.join("\n"),
      counts: {
        total,
        ts: tsCount,
        impact: impactCount,
        arch: archCount,
        shell: 0,
        map: 0,
        inspect: inspectCount,
      },
    };
  }

  /**
   * Run enabled post-shell analysis (`shell`, including `<1ms` `map:` on `grep`/`rg`/`find`,
   * plus high-SNR `inspect:` affected-test verification after targeted test passes).
   */
  afterShell(
    command: string,
    exitCode: number,
    stdout: string,
    stderr: string,
  ): IdeHintResult {
    const runShell = this.modules.has("shell");
    const runAffectedTests = this.isAffectedTestInspectEnabled();
    if (!runShell && !runAffectedTests) {
      return EMPTY_HINT_RESULT;
    }

    const formattedLines: string[] = [];
    let mapCount = 0;
    let shellCount = 0;
    let inspectCount = 0;

    // Detect pipe-masked test failures (e.g. `jest ... | tail -20` exiting 0 despite FAIL/0 tests)
    const testClassification = classifyTestCommand(command);
    const combinedOutput = stderr.length > 0 ? `${stdout}\n${stderr}` : stdout;
    const snapshotUpdateUsed = hasSnapshotUpdateFlag(command);
    const hasPositivePass =
      testClassification.kind !== "NotTest" &&
      hasPositiveTestPassEvidence(command, exitCode, combinedOutput);
    const isZeroTestsOutput =
      isZeroTestsFoundOutput(combinedOutput) || hasZeroTestsOutput(combinedOutput);
    const isPipedFailure =
      hasTestFailureOutput(stdout, stderr) ||
      (hasShellPipe(command) && !hasPositivePass && !isZeroTestsOutput);
    const effectiveExitCode =
      exitCode === 0 && testClassification.kind !== "NotTest" && isPipedFailure
        ? 1
        : exitCode;

    if (
      snapshotUpdateUsed &&
      (this.modules.has("inspect") || this.modules.has("shell")) &&
      readIdeEnv("HEAD_TEST_ORACLE") !== "0"
    ) {
      this.snapshotUpdateFlagObserved = true;
      this.headTestOracleRan = false;
      const strippedCmd = stripSnapshotUpdateFlags(command);
      const modifiedArtifacts = this.registerModifiedHeadTestArtifactsForCommand(strippedCmd);
      const artifactList =
        modifiedArtifacts.length > 0 ? ` (${modifiedArtifacts.slice(0, 3).join(", ")})` : "";
      formattedLines.push(
        formatUnifiedHint({
          kind: "inspect",
          detail: `HTST001 snapshot-update flag detected${artifactList}; modified HEAD snapshots/tests are queued for verification against HEAD`,
          action: "Inspect `git diff HEAD` on modified snapshots to confirm changes are intentional and not masking a regression.",
        }),
      );
      inspectCount += 1;
    }

    if (runShell) {
      const res = this.shellEngine.analyzeAfterShell(this.workspaceRoot, {
        command,
        exitCode: effectiveExitCode,
        stdout,
        stderr,
        maxHints: 4,
      });
      if (res.tag === "Ok" && res.value.hints.length > 0) {
        const rawLines = res.value.formatted
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        for (const line of rawLines) {
          if (line.startsWith("map:")) {
            if (this.shellMapHintsEmitted >= MAX_SHELL_MAP_HINTS || this.seenMapHints.has(line)) {
              continue;
            }
            this.seenMapHints.add(line);
            this.shellMapHintsEmitted += 1;
            mapCount += 1;
            formattedLines.push(line);
          } else {
            shellCount += 1;
            formattedLines.push(line);
          }
        }
      }
    }

    // Record every test command execution into SessionHistoryIndex (passed / failed / zero_tests)
    let recordedPassedTests: readonly string[] = [];
    if (runAffectedTests && hasPositivePass) {
      this.passedTestRunEpoch = this.affectedTestState.editEpoch;
      this.zeroExecutedTestProblem = null;
      this.redTestFailureProblems = [];
      if (testClassification.kind === "FullSuite") {
        this.fullSuitePassedEpoch = this.affectedTestState.editEpoch;
        this.affectedTestState = recordFullSuitePass(this.affectedTestState);
        this.openProblems = reconcileAffectedTestProblems(this.openProblems, {
          fullSuitePassed: true,
        });
      } else if (testClassification.kind === "Targeted") {
        const passedRec = recordPassedTestsFromRun(
          this.affectedTestState,
          testClassification,
          stdout,
          stderr,
        );
        recordedPassedTests = passedRec.passedTests;
        const cwdPrefix = testClassification.cwdPrefix;
        const recordExecutedTest = (rawPath: string): void => {
          const clean = rawPath.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
          if (clean.length === 0 || clean.startsWith("..")) return;
          const full =
            cwdPrefix !== undefined &&
            cwdPrefix.length > 0 &&
            !clean.startsWith(`${cwdPrefix}/`)
              ? `${cwdPrefix}/${clean}`
              : clean;
          this.executedTestFiles.add(full);
          if (full !== clean && existsSync(join(this.workspaceRoot, clean))) {
            this.executedTestFiles.add(clean);
          }
        };
        for (const passedTest of passedRec.passedTests) {
          recordExecutedTest(passedTest);
        }
        for (const targetArg of testClassification.targetArgs) {
          if (isTestFilePath(targetArg)) {
            recordExecutedTest(targetArg);
          }
        }
        const dirtyFiles = getDirtyEditedSourceFiles(this.affectedTestState);
        if (dirtyFiles.length > 0) {
          const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
          const affectedByFile = new Map<string, AffectedTestsSummary>();
          const highSignalAllowed = new Set<string>();
          const highSignalByFile = new Map<string, readonly string[]>();
          for (const dirtyFile of dirtyFiles) {
            const qRes = queryAffectedTestsInWorkspace(this.workspaceRoot, [dirtyFile], {
              graph: memGraph,
              fallbackGraph: this.fallbackImportGraph,
            });
            if (qRes.tag === "Ok") {
              affectedByFile.set(dirtyFile, qRes.value);
              const highSignal = selectHighSignalAffectedTests(
                dirtyFile,
                qRes.value,
                MAX_OPEN_PROBLEM_AFFECTED_TESTS,
              );
              highSignalByFile.set(dirtyFile, highSignal);
              for (const t of highSignal) {
                highSignalAllowed.add(t);
              }
            } else {
              highSignalByFile.set(dirtyFile, []);
            }
          }
          const evalRes = evaluateAffectedTestInspection(this.affectedTestState, {
            classification: testClassification,
            stdout,
            stderr,
            affectedTestsByFile: affectedByFile,
          });
          this.affectedTestState = evalRes.nextState;
          const scopedUntested = evalRes.untestedTests
            .filter((t) => highSignalAllowed.has(t))
            .slice(0, MAX_OPEN_PROBLEM_AFFECTED_TESTS);
          this.openProblems = reconcileAffectedTestProblems(this.openProblems, {
            passedTests: passedRec.passedTests,
            ...(readIdeEnv("OPEN_PROBLEMS_TESTS") === "1"
              ? { untestedTests: scopedUntested }
              : {}),
            ...(testClassification.cwdPrefix !== undefined
              ? { cwdPrefix: testClassification.cwdPrefix }
              : {}),
          });
          if (evalRes.hint !== null && scopedUntested.length > 0) {
            const shown = scopedUntested.slice(0, 5);
            const overflow =
              scopedUntested.length > shown.length
                ? ` (+${scopedUntested.length - shown.length} more)`
                : "";
            formattedLines.push(
              formatUnifiedHint({
                kind: "inspect",
                detail: `untested affected test(s) for edited files: ${shown.join(", ")}${overflow}`,
              }),
            );
            inspectCount += 1;
          } else if (
            this.modules.has("inspect") &&
            readIdeEnv("COVERAGE_GAPS") !== "0" &&
            this.coverageGapHintsEmitted < MAX_COVERAGE_GAP_HINTS
          ) {
            // 1. High-priority diff-symbol check: catch newly added exported/top-level functions
            // and untested modified functions with 0 references in session executed/edited tests.
            const allSymbolFindings = this.collectUntestedDiffSymbolFindings(
              dirtyFiles,
              highSignalByFile,
            );
            const symbolFindingFiles = new Set<string>(allSymbolFindings.map((f) => f.file));
            const unhintedSymbolFindings = allSymbolFindings.filter(
              (f) => !this.symbolGapHintedKeys.has(`${f.file}@${this.affectedTestState.editEpoch}`),
            );
            if (unhintedSymbolFindings.length > 0) {
              for (const finding of unhintedSymbolFindings.slice(0, 2)) {
                this.symbolGapHintedKeys.add(`${finding.file}@${this.affectedTestState.editEpoch}`);
                formattedLines.push(formatUntestedDiffSymbolsHint(finding, 4));
                inspectCount += 1;
              }
              this.coverageGapHintsEmitted += 1;
            }

            // 2. File-level coverage-gaps fallback for edited files without diff-symbol findings
            if (this.coverageGapHintsEmitted < MAX_COVERAGE_GAP_HINTS) {
              const uncoveredFiles = selectUncoveredEditedSourceFiles(
                dirtyFiles,
                highSignalByFile,
                this.editedTestFiles,
              ).filter(
                (f) =>
                  !symbolFindingFiles.has(f) &&
                  !this.coverageGapHintedKeys.has(`${f}@${this.affectedTestState.editEpoch}`),
              );
              if (uncoveredFiles.length > 0) {
                const fallbackFiles: string[] = [];
                let emittedForRun = 0;
                for (const uncoveredFile of uncoveredFiles.slice(0, 2)) {
                  this.coverageGapHintedKeys.add(
                    `${uncoveredFile}@${this.affectedTestState.editEpoch}`,
                  );
                  const gapRes = queryWingboxCoverageGaps(
                    this.workspaceRoot,
                    { target: uncoveredFile },
                    { timeoutMs: 1200 },
                  );
                  if (gapRes.tag === "Ok") {
                    const formattedGap = formatCoverageGapsHint(gapRes.value, 3);
                    if (formattedGap !== null) {
                      formattedLines.push(formattedGap);
                      inspectCount += 1;
                      emittedForRun += 1;
                      continue;
                    }
                  }
                  fallbackFiles.push(uncoveredFile);
                }
                if (emittedForRun === 0 && fallbackFiles.length > 0) {
                  formattedLines.push(
                    formatUnifiedHint({
                      kind: "inspect",
                      detail: `no covering unit test found for edited file(s): ${fallbackFiles.join(", ")}`,
                      action: "add or run a focused unit test verifying the changed behavior",
                    }),
                  );
                  inspectCount += 1;
                  emittedForRun += 1;
                }
                if (emittedForRun > 0) {
                  this.coverageGapHintsEmitted += 1;
                }
              }
            }
          }
        } else {
          this.affectedTestState = passedRec.nextState;
          this.openProblems = reconcileAffectedTestProblems(this.openProblems, {
            passedTests: passedRec.passedTests,
            ...(testClassification.cwdPrefix !== undefined
              ? { cwdPrefix: testClassification.cwdPrefix }
              : {}),
          });
        }
      }
    }

    if (runAffectedTests && testClassification.kind !== "NotTest") {
      const outcome: TestRunOutcome = hasPositivePass
        ? "passed"
        : hasTestFailureOutput(stdout, stderr)
          ? "failed"
          : isZeroTestsOutput
            ? "zero_tests"
            : effectiveExitCode !== 0
              ? "failed"
              : "zero_tests";
      const cwdPrefix =
        testClassification.kind === "Targeted" ? testClassification.cwdPrefix : undefined;
      const targetFiles =
        testClassification.kind === "Targeted"
          ? testClassification.targetArgs
              .map((arg) => {
                const clean = arg.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
                if (
                  cwdPrefix !== undefined &&
                  cwdPrefix.length > 0 &&
                  clean.length > 0 &&
                  !clean.startsWith(`${cwdPrefix}/`)
                ) {
                  return `${cwdPrefix}/${clean}`;
                }
                return clean;
              })
              .filter((arg) => arg.length > 0)
          : [];
      const failedFiles =
        outcome === "failed"
          ? extractFailedTestPathsFromOutput(combinedOutput).map((filePath) => {
              const clean = filePath.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
              if (
                cwdPrefix !== undefined &&
                cwdPrefix.length > 0 &&
                clean.length > 0 &&
                !clean.includes("::") &&
                !clean.startsWith(`${cwdPrefix}/`)
              ) {
                return `${cwdPrefix}/${clean}`;
              }
              return clean;
            })
          : [];
      const failureSummary =
        outcome === "failed" ? extractCompactTestFailures(combinedOutput, 1)[0] : undefined;
      this.sessionHistory = recordTestRun(this.sessionHistory, {
        command,
        outcome,
        isFullSuite: testClassification.kind === "FullSuite",
        targetFiles,
        passedFiles: outcome === "passed" ? recordedPassedTests : [],
        failedFiles,
        ...(cwdPrefix !== undefined ? { cwdPrefix } : {}),
        ...(failureSummary !== undefined ? { failureSummary } : {}),
      });

      if (outcome === "passed") {
        const verificationCmd = stripSnapshotUpdateFlags(command);
        this.lastPassingTestCommandByFile.set("__last__", verificationCmd);
        for (const pf of recordedPassedTests) {
          this.lastPassingTestCommandByFile.set(pf, verificationCmd);
        }
        for (const tf of targetFiles) {
          this.lastPassingTestCommandByFile.set(tf, verificationCmd);
        }
        if (this.modules.has("inspect") && readIdeEnv("LIVE_DIFF_COVERAGE") !== "0") {
          const gaps = this.collectFreshArtifactDiffCoverageGaps();
          const unseenGaps = gaps.filter((g) => {
            const key = `${g.file}:${g.diffCoveredLines}/${g.diffInstrumentedLines}`;
            if (this.seenDiffCoverageHintKeys.has(key)) return false;
            this.seenDiffCoverageHintKeys.add(key);
            return true;
          });
          const formattedCov = formatDiffCoverageHint(unseenGaps);
          if (formattedCov.length > 0) {
            formattedLines.push(formattedCov);
            inspectCount += 1;
          }
        }
      }
    }

    if (formattedLines.length === 0) {
      return EMPTY_HINT_RESULT;
    }

    return {
      formatted: formattedLines.join("\n"),
      counts: {
        total: mapCount + shellCount + inspectCount,
        ts: 0,
        impact: 0,
        arch: 0,
        shell: shellCount,
        map: mapCount,
        inspect: inspectCount,
      },
    };
  }

  /**
   * Static Closed-World Boundary Anchor on first `read` of a non-test source file.
   * Gives the agent a 1-line mathematical proof of callers + related tests from Wingbox
   * so it does not waste 40+ turns grepping the entire monorepo.
   */
  afterRead(filePath: string): IdeHintResult {
    const { absFile, relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    if (
      (this.isBarrelInspectEnabled() || this.isAffectedTestInspectEnabled()) &&
      relPath.length > 0 &&
      !relPath.startsWith("..") &&
      existsSync(absFile)
    ) {
      try {
        this.lastKnownFileContentByPath.set(relPath, readFileSync(absFile, "utf8"));
      } catch {
        // ignore read error
      }
    }
    if (!this.modules.has("impact")) {
      return EMPTY_HINT_RESULT;
    }
    if (
      relPath.length === 0 ||
      relPath.startsWith("..") ||
      isTestFilePath(relPath) ||
      this.seenScopeFiles.has(relPath)
    ) {
      return EMPTY_HINT_RESULT;
    }
    const graph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    if (graph === null) {
      return EMPTY_HINT_RESULT;
    }
    const summary = graph.queryImpactAndUsages(relPath);
    if (summary === null) {
      return EMPTY_HINT_RESULT;
    }
    this.seenScopeFiles.add(relPath);

    const callersPreview = summary.directCallers.slice(0, 4).join(", ");
    const detail =
      summary.directCallers.length > 0
        ? `${summary.totalCount} callers (${callersPreview}${summary.directCallers.length > 4 ? ", ..." : ""})`
        : "0 callers (leaf module)";
    const action =
      summary.relatedTests.length > 0
        ? `tests ${summary.relatedTests.slice(0, 2).join(", ")}`
        : undefined;
    const formatted = formatUnifiedHint({
      kind: "scope",
      target: relPath,
      detail,
      ...(action !== undefined ? { action } : {}),
    });

    return {
      formatted,
      counts: {
        total: 1,
        ts: 0,
        impact: 1,
        arch: 0,
        shell: 0,
        map: 0,
        inspect: 0,
      },
    };
  }

  /**
   * Compute dynamic per-turn thinking/output budget from Wingbox blast radius.
   * Returns null when `impact` is disabled or no Wingbox index exists.
   */
  adaptiveBudgetForFile(filePath: string): AdaptiveBudgetDecision | null {
    if (!this.modules.has("impact")) return null;
    const { relPath } = normalizeRelativePath(this.workspaceRoot, filePath);
    if (relPath.length === 0 || relPath.startsWith("..")) return null;
    if (isTestFilePath(relPath)) {
      return { path: relPath, callers: 0, maxTokens: computeAdaptiveMaxTokens(0) };
    }
    const graph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    if (graph === null) return null;
    const summary = graph.queryImpactAndUsages(relPath);
    if (summary === null) return null;
    return {
      path: relPath,
      callers: summary.totalCount,
      maxTokens: computeAdaptiveMaxTokens(summary.totalCount),
    };
  }

  private recheckOpenTsProblems(): void {
    if (!this.modules.has("ts")) return;
    const tsFiles = [
      ...new Set(
        listOpenProblems(this.openProblems)
          .filter((p) => p.kind === "ts")
          .map((p) => p.file),
      ),
    ];
    if (tsFiles.length === 0) return;

    for (const relFile of tsFiles) {
      const absFile = resolveWorkspaceFile(this.workspaceRoot, join(this.workspaceRoot, relFile));
      if (!existsSync(absFile)) {
        this.openProblems = reconcileFileTsProblems(this.openProblems, relFile, []);
        continue;
      }
      const packageRoot = findPackageRootForFile(this.workspaceRoot, absFile);
      const engine = this.getOrCreateTsEngine(packageRoot);
      if (engine === null) continue;
      const diagRes = engine.getDiagnostics({
        files: [absFile],
        includeWarnings: false,
        includeHints: false,
        maxDiagnostics: TS_ENGINE_FETCH_LIMIT,
      });
      if (diagRes.tag === "Ok") {
        const baselineCounts = this.baselineTsDiagCountsByFile.get(relFile);
        const filteredDiags = filterNewlyIntroducedTsDiagnostics(
          diagRes.value.diagnostics,
          baselineCounts,
        );
        const fileBlast = this.getFileBlastRadius(relFile);
        const activeTsForFile = filteredDiags
          .filter(
            (d) =>
              d.severity === "error" &&
              !SUPPRESSED_EDIT_TS_CODES.has(d.code) &&
              !(d.code === 2318 && d.relativeFile === "<project>") &&
              !isUnfixableRuntimeBuiltinTs2307(this.workspaceRoot, d),
          )
          .map((d) => {
            const dRel = (
              isAbsolute(d.file) ? relative(this.workspaceRoot, d.file) : d.relativeFile
            ).replaceAll("\\", "/");
            return {
              file: dRel.length > 0 ? dRel : d.relativeFile,
              code: d.code,
              line: d.line,
              message: d.message,
              ...(fileBlast > 0 ? { blastRadius: fileBlast } : {}),
            };
          });
        this.openProblems = reconcileFileTsProblems(this.openProblems, relFile, activeTsForFile);
      }
    }
  }

  private recheckOpenArchProblems(): void {
    if (!this.modules.has("arch")) return;
    const archFiles = [
      ...new Set(
        listOpenProblems(this.openProblems)
          .filter((p) => p.kind === "arch")
          .map((p) => p.file),
      ),
    ];
    if (archFiles.length === 0) return;

    for (const relFile of archFiles) {
      const absFile = resolveWorkspaceFile(this.workspaceRoot, join(this.workspaceRoot, relFile));
      if (!existsSync(absFile)) {
        this.openProblems = reconcileFileArchProblems(this.openProblems, relFile, []);
        continue;
      }
      const archDiags = this.runArchDiagnostics(absFile);
      const activeArchForFile: Array<{
        readonly ruleId: string;
        readonly file: string;
        readonly line: number;
        readonly target: string;
        readonly summary: string;
      }> = [];
      for (const d of archDiags) {
        if (d.formatted.trim().length > 0) {
          activeArchForFile.push({
            ruleId: `ARCH${String(d.code % 1000).padStart(3, "0")}`,
            file: d.relativeFile,
            line: d.line,
            target: `${d.relativeFile}:${d.line}`,
            summary: d.formatted.trim(),
          });
        }
      }
      this.openProblems = reconcileFileArchProblems(this.openProblems, relFile, activeArchForFile);
    }
  }

  private recheckOpenPyProblems(skipRelFile?: string): void {
    if (!this.modules.has("ts") && !this.modules.has("inspect")) return;
    const pyFiles = [
      ...new Set(
        listOpenProblems(this.openProblems)
          .filter((p) => p.kind === "py" && p.file !== skipRelFile)
          .map((p) => p.file),
      ),
    ];
    if (pyFiles.length === 0) return;

    for (const relFile of pyFiles) {
      const absFile = resolveWorkspaceFile(this.workspaceRoot, join(this.workspaceRoot, relFile));
      if (!existsSync(absFile)) {
        this.openProblems = reconcileFilePyProblems(this.openProblems, relFile, []);
        continue;
      }
      const pyRes = checkPythonFileSanity(this.workspaceRoot, relFile);
      if (pyRes.tag === "Ok") {
        const pyProblems = pyRes.value.map((d) => ({
          file: d.file,
          code: d.code,
          line: d.line,
          message: d.message,
        }));
        this.openProblems = reconcileFilePyProblems(this.openProblems, relFile, pyProblems);
      }
    }
  }

  private registerUntestedDirtyFilesForPreStop(): void {
    if (readIdeEnv("OPEN_PROBLEMS_TESTS") !== "1") return;
    if (!this.isAffectedTestInspectEnabled()) return;
    const dirtyFiles = getDirtyEditedSourceFiles(this.affectedTestState);
    if (dirtyFiles.length === 0) return;

    const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    const untestedOrdered: string[] = [];
    const untestedSet = new Set<string>();

    for (const dirtyFile of dirtyFiles) {
      if (untestedOrdered.length >= MAX_OPEN_PROBLEM_AFFECTED_TESTS) break;
      const requiredEpoch = this.affectedTestState.editedFiles.get(dirtyFile) ?? 0;
      const qRes = queryAffectedTestsInWorkspace(this.workspaceRoot, [dirtyFile], {
        graph: memGraph,
        fallbackGraph: this.fallbackImportGraph,
      });
      if (qRes.tag !== "Ok" || qRes.value.all.length === 0) continue;

      const highSignalTests = selectHighSignalAffectedTests(
        dirtyFile,
        qRes.value,
        MAX_OPEN_PROBLEM_AFFECTED_TESTS,
      );
      for (const testPath of highSignalTests) {
        if (untestedOrdered.length >= MAX_OPEN_PROBLEM_AFFECTED_TESTS) break;
        let latestTestedEpoch = this.affectedTestState.testedFilesEpoch.get(testPath) ?? 0;
        for (const [passedKey, epoch] of this.affectedTestState.testedFilesEpoch.entries()) {
          if (epoch <= latestTestedEpoch) continue;
          if (
            passedKey === testPath ||
            doesTargetMatchTestFile(passedKey, testPath) ||
            doesTargetMatchTestFile(testPath, passedKey)
          ) {
            latestTestedEpoch = epoch;
          }
        }
        if (latestTestedEpoch < requiredEpoch && !untestedSet.has(testPath)) {
          untestedSet.add(testPath);
          untestedOrdered.push(testPath);
        }
      }
    }

    if (untestedOrdered.length > 0) {
      this.openProblems = reconcileAffectedTestProblems(this.openProblems, {
        untestedTests: untestedOrdered,
      });
    }
  }

  private recheckOpenNamedBarrelProblems(): void {
    const hasNamedBarrel = listOpenProblems(this.openProblems).some(
      (p) => p.kind === "barrel" && p.code === "INSP002",
    );
    if (!hasNamedBarrel) return;
    this.openProblems = pruneResolvedNamedBarrelProblems(this.openProblems, (problem) => {
      const res = isNamedBarrelSymbolResolvedInWorkspace(
        this.workspaceRoot,
        problem.sourceFile,
        problem.file,
        problem.symbol,
      );
      return res.tag === "Ok" && res.value;
    });
  }

  private recheckOpenBarrelProblems(): void {
    const barrelItems = listOpenProblems(this.openProblems).filter(
      (p) => p.kind === "barrel" && p.code !== "INSP002",
    );
    if (barrelItems.length > 0) {
      const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
      for (const item of barrelItems) {
        const barrelRes = inspectBarrelExportInWorkspace(this.workspaceRoot, item.file, {
          isNewFile: true,
          graph: memGraph,
        });
        if (barrelRes.tag === "Ok" && barrelRes.value === null) {
          this.openProblems = reconcileBarrelProblem(this.openProblems, item.file, null);
        }
      }
    }
    this.recheckOpenNamedBarrelProblems();
  }

  private hasZeroExecutedPassingTestsForDirtyEdits(): boolean {
    if (!this.modules.has("shell") || !this.isAffectedTestInspectEnabled()) {
      return false;
    }
    const dirtyFiles = getDirtyEditedSourceFiles(this.affectedTestState);
    if (dirtyFiles.length === 0) {
      return false;
    }
    let latestDirtyEpoch = 0;
    for (const file of dirtyFiles) {
      const ep = this.affectedTestState.editedFiles.get(file) ?? 0;
      if (ep > latestDirtyEpoch) {
        latestDirtyEpoch = ep;
      }
    }
    return this.passedTestRunEpoch < latestDirtyEpoch;
  }

  private buildZeroExecutedTestProblem(): OpenProblem | null {
    if (!this.hasZeroExecutedPassingTestsForDirtyEdits()) {
      return null;
    }
    const hasExistingTestProblem = [...this.openProblems.entries.values()].some(
      (p) => p.kind === "test",
    );
    if (hasExistingTestProblem) {
      return null;
    }
    const dirtyFiles = getDirtyEditedSourceFiles(this.affectedTestState);
    const primaryFile = dirtyFiles[0] ?? "";
    const preview = dirtyFiles.slice(0, 4).join(", ");
    const extra = dirtyFiles.length > 4 ? ` (+${dirtyFiles.length - 4} more)` : "";
    const scopeSuffix = preview.length > 0 ? ` (${preview}${extra})` : "";
    return {
      key: "test:__zero_executed__",
      kind: "test",
      file: primaryFile,
      summary: `0 tests have executed edited source file(s)${scopeSuffix}; run a focused test to verify your changes`,
      createdAtEpoch: this.openProblems.epoch,
    };
  }

  private recheckOpenSurfaceProblems(): void {
    if (!this.isSurfaceInspectEnabled()) return;
    const recheckFiles = [
      ...new Set(
        listOpenProblems(this.openProblems)
          .filter(
            (p) =>
              p.kind === "surface" && (p.code === "SURF001" || p.code === "SURF003"),
          )
          .map((p) => p.file),
      ),
    ];
    if (recheckFiles.length === 0) return;
    const surfaceRes = inspectSurfacesInWorkspace(this.workspaceRoot, recheckFiles);
    if (surfaceRes.tag === "Ok") {
      const inputs = surfaceRes.value.map((finding) => surfaceFindingToProblemInput(finding));
      this.openProblems = reconcileSurfaceFindingCodes(
        this.openProblems,
        recheckFiles,
        ["SURF001", "SURF003"],
        inputs,
      );
    }
  }

  private collectUntestedDiffSymbolFindings(
    dirtyFiles: readonly string[],
    highSignalByFile: ReadonlyMap<string, readonly string[]>,
  ): readonly UntestedDiffSymbolsFinding[] {
    const sources: EditedSourceDiffInput[] = [];
    const candidateTestPaths = new Set<string>();

    for (const editedTest of this.editedTestFiles) {
      candidateTestPaths.add(editedTest);
    }
    for (const executedTest of this.executedTestFiles) {
      candidateTestPaths.add(executedTest);
    }
    for (const [testPath, entry] of this.sessionHistory.byTest.entries()) {
      if (entry.lastPassedEpoch > 0) {
        candidateTestPaths.add(testPath);
      }
    }

    for (const file of dirtyFiles) {
      if (isTestFilePath(file) || isBarrelSourceFile(file)) {
        continue;
      }
      const absFile = join(this.workspaceRoot, file);
      if (!existsSync(absFile)) continue;
      const initialContent = this.initialContentByPath.get(file);
      const isCreated = this.createdFiles.has(file);
      if (initialContent === undefined || (initialContent === null && !isCreated)) {
        continue;
      }
      let currentContent = "";
      try {
        currentContent = readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      const existingTests = highSignalByFile.get(file) ?? [];
      for (const tf of existingTests.slice(0, 8)) {
        candidateTestPaths.add(tf);
      }
      const suggestedTestFile =
        existingTests[0] ??
        [...this.editedTestFiles, ...this.executedTestFiles].find((tf) =>
          isStemMatchedTest(file, tf),
        ) ??
        null;
      sources.push({
        file,
        beforeContent: initialContent,
        afterContent: currentContent,
        suggestedTestFile,
      });
    }

    if (sources.length === 0) {
      return [];
    }

    const fullSuiteCoversEdits =
      this.fullSuitePassedEpoch > 0 &&
      this.fullSuitePassedEpoch >= this.affectedTestState.editEpoch;
    const testSnapshots: SessionTestFileSnapshot[] = [];
    for (const tf of [...candidateTestPaths].slice(0, 24)) {
      if (tf.length === 0 || tf.startsWith("..")) continue;
      const abs = join(this.workspaceRoot, tf);
      let content = "";
      if (existsSync(abs)) {
        try {
          content = readFileSync(abs, "utf8");
        } catch {
          content = "";
        }
      }
      const historyEntry = this.sessionHistory.byTest.get(tf);
      const wasEditedInSession = this.editedTestFiles.has(tf);
      const wasExecutedInSession =
        this.executedTestFiles.has(tf) ||
        (historyEntry !== undefined && historyEntry.lastPassedEpoch > 0) ||
        fullSuiteCoversEdits;
      testSnapshots.push({
        file: tf,
        content,
        wasEditedInSession,
        wasExecutedInSession,
      });
    }

    return evaluateUntestedDiffSymbols(sources, testSnapshots);
  }

  private buildCoverageGapPreStopProblems(): {
    readonly problems: readonly OpenProblem[];
    readonly hasTargetedSymbolGaps: boolean;
  } {
    if (
      !this.modules.has("inspect") ||
      readIdeEnv("COVERAGE_GAPS") === "0" ||
      this.coverageGapPreStopNudged ||
      this.passedTestRunEpoch === 0
    ) {
      return { problems: [], hasTargetedSymbolGaps: false };
    }
    // Invariant M2: a full-suite pass clears dirtyForRegressionTests,
    // but NEVER clears editedProdWithoutTests (0-test edited prod files).
    const dirty = new Set(getDirtyEditedSourceFiles(this.affectedTestState));
    const editedProdWithoutTests = new Set(getEditedProdWithoutTests(this.affectedTestState));
    const editedFiles = [...this.affectedTestState.editedFiles.keys()];
    if (editedFiles.length === 0) {
      return { problems: [], hasTargetedSymbolGaps: false };
    }
    const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    const highSignalByFile = new Map<string, readonly string[]>();
    const zeroCoveringProdFiles: string[] = [];

    for (const file of editedFiles) {
      const qRes = queryAffectedTestsInWorkspace(this.workspaceRoot, [file], {
        graph: memGraph,
        fallbackGraph: this.fallbackImportGraph,
      });
      const highSignal =
        qRes.tag === "Ok"
          ? selectHighSignalAffectedTests(file, qRes.value, MAX_OPEN_PROBLEM_AFFECTED_TESTS)
          : [];
      highSignalByFile.set(file, highSignal);
      if (highSignal.length > 0) {
        this.affectedTestState = markProdFileCoveredByTests(this.affectedTestState, file);
        editedProdWithoutTests.delete(file);
        continue;
      }
      if (
        editedProdWithoutTests.has(file) &&
        !isTestFilePath(file) &&
        !isBarrelSourceFile(file)
      ) {
        let hasStemPassed = false;
        for (const passedTest of this.affectedTestState.testedFilesEpoch.keys()) {
          if (isStemMatchedTest(file, passedTest)) {
            hasStemPassed = true;
            break;
          }
        }
        if (hasStemPassed) {
          this.affectedTestState = markProdFileCoveredByTests(this.affectedTestState, file);
          editedProdWithoutTests.delete(file);
          continue;
        }
        if (!hasEditedTestCoveringSourceFile(file, this.editedTestFiles)) {
          zeroCoveringProdFiles.push(file);
        }
      }
    }

    const symbolFindings = this.collectUntestedDiffSymbolFindings(editedFiles, highSignalByFile)
      .filter(
        (f) =>
          dirty.has(f.file) ||
          editedProdWithoutTests.has(f.file) ||
          f.addedSymbols.some((s) => s.visibility === "exported"),
      );
    const symbolFindingFiles = new Set<string>(symbolFindings.map((f) => f.file));
    const problems: OpenProblem[] = [];

    for (const file of editedFiles) {
      if (!file.endsWith(".py") || isTestFilePath(file) || problems.length >= 3) continue;
      const source = this.lastKnownFileContentByPath.get(file);
      if (!source || !source.includes("raise") || !source.includes("None")) continue;
      const added = extractDiffCallableSymbols(file,this.initialContentByPath.get(file) ?? null,source)
        .filter(s=>s.changeKind === "added" && s.visibility === "exported").map(s=>s.name);
      const tests = [...this.editedTestFiles].filter(path=>path.endsWith(".py"))
        .map(path=>this.lastKnownFileContentByPath.get(path) ?? "");
      const gaps = findUntestedPythonDefaults(source,tests,added);
      if (!gaps.length) continue;
      problems.push({
        key: `test:python_default:${file}`, kind:"test", code:"PY_DEFAULT", file,
        summary: `warning PY_DEFAULT: ${file} ${gaps.join(", ")} can raise with defaults. Edited tests supply optional arguments. Check the public call with those arguments omitted.`,
        createdAtEpoch: this.openProblems.epoch,
      });
    }
    for (const finding of symbolFindings.slice(0, 3 - problems.length)) {
      problems.push({
        key: `test:__untested_new_symbols__:${finding.file}`,
        kind: "test",
        code: "COV001",
        file: finding.file,
        summary: finding.summary,
        createdAtEpoch: this.openProblems.epoch,
      });
    }

    const remainingZeroCovering = zeroCoveringProdFiles.filter(
      (f) => !symbolFindingFiles.has(f),
    );
    if (remainingZeroCovering.length > 0 && problems.length < 3) {
      const shownFiles = remainingZeroCovering.slice(0, 3);
      problems.push({
        key: `test:__zero_covering_tests__:${shownFiles.join(",")}`,
        kind: "test",
        code: "COV001",
        file: shownFiles[0] ?? "",
        summary: `warning COV001: edited production file(s) have 0 covering unit tests (${shownFiles.join(", ")}); add and run a focused unit test verifying the changed behavior`,
        createdAtEpoch: this.openProblems.epoch,
      });
    }

    if (problems.length === 0) {
      return { problems: [], hasTargetedSymbolGaps: false };
    }
    this.coverageGapPreStopNudged = true;
    return {
      problems: problems.slice(0, 3),
      hasTargetedSymbolGaps: symbolFindings.length > 0,
    };
  }

  private collectAlreadyCoveredGapFiles(
    coverageGapProblems: readonly OpenProblem[],
  ): ReadonlySet<string> {
    const covered = new Set<string>();
    for (const p of coverageGapProblems) {
      if (p.file.length > 0) covered.add(p.file);
    }
    for (const key of this.coverageGapHintedKeys) {
      const atIdx = key.lastIndexOf("@");
      const file = atIdx > 0 ? key.slice(0, atIdx) : key;
      if (file.length > 0) covered.add(file);
    }
    for (const key of this.symbolGapHintedKeys) {
      const atIdx = key.lastIndexOf("@");
      const file = atIdx > 0 ? key.slice(0, atIdx) : key;
      if (file.length > 0) covered.add(file);
    }
    return covered;
  }

  private buildQualityGatePreStopProblems(
    alreadyCoveredFiles: ReadonlySet<string>,
    options?: { readonly suppressUnrelatedCov002?: boolean },
  ): readonly OpenProblem[] {
    if (
      !this.modules.has("inspect") ||
      readIdeEnv("QUALITY_GATES") === "0" ||
      this.qualityGatePreStopNudged
    ) {
      return [];
    }

    const res =
      this.qualityGateQuery !== undefined
        ? this.qualityGateQuery(this.workspaceRoot)
        : queryWingboxQualityGates(this.workspaceRoot, {
            checks: PRE_STOP_QUALITY_GATE_CHECKS,
            timeoutMs: 3000,
          });
    if (res.tag === "Err") {
      return [];
    }

    const editedFiles = new Set<string>([
      ...this.affectedTestState.editedFiles.keys(),
      ...this.sessionHistory.byFile.keys(),
    ]);
    const selected = selectHighSignalPreStopFindings(res.value, {
      alreadyCoveredFiles,
      editedFiles,
      suppressUnrelatedCov002: options?.suppressUnrelatedCov002 === true,
      maxUnrelatedCov002: 1,
      isFileAlreadyCovered: (relFile) => {
        if (this.editedTestFiles.size === 0) return false;
        for (const editedTest of this.editedTestFiles) {
          if (isStemMatchedTest(relFile, editedTest)) {
            return true;
          }
        }
        return false;
      },
      maxFindings: 4,
    });

    if (selected.length === 0) {
      return [];
    }

    this.qualityGatePreStopNudged = true;
    return selected.map((finding) =>
      qualityGateFindingToOpenProblem(
        finding,
        this.openProblems.epoch,
        finding.file.length > 0 ? this.getFileBlastRadius(finding.file) : 0,
      ),
    );
  }

  private buildRedTestFailurePreStopProblems(): readonly OpenProblem[] {
    if (!this.isAffectedTestInspectEnabled()) {
      return [];
    }
    const findings = evaluateRedTestExitGuard(this.sessionHistory);
    return findings.slice(0, 3).map((finding) => ({
      key: `test:TEST003:${finding.file.length > 0 ? finding.file : "__session__"}@e${finding.lastFailedEpoch}`,
      kind: "test",
      code: "TEST003",
      file: finding.file,
      summary: finding.summary,
      createdAtEpoch: finding.lastFailedEpoch,
    }));
  }

  private buildUnverifiedEditedTestPreStopProblems(): readonly OpenProblem[] {
    if (!this.isAffectedTestInspectEnabled()) {
      return [];
    }
    if (this.sessionHistory.nudges.warningNudgeCount >= this.sessionHistory.nudges.maxWarningNudges) {
      return [];
    }
    const findings = evaluateUnverifiedEditedTests(this.sessionHistory).filter((finding) =>
      existsSync(join(this.workspaceRoot, finding.file)),
    );
    return findings.slice(0, 3).map((finding) => ({
      key: `test:COV002:${finding.file}`,
      kind: "test",
      code: "COV002",
      file: finding.file,
      summary: finding.summary,
      createdAtEpoch: finding.lastEditedEpoch,
    }));
  }

  private getWorkspaceTrackedFiles(): readonly string[] {
    if (this.cachedGitTrackedFiles !== null) {
      return this.cachedGitTrackedFiles;
    }
    try {
      const out = execFileSync("git", ["ls-files"], {
        cwd: this.workspaceRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      this.cachedGitTrackedFiles = out
        .split(/\r?\n/)
        .map((l) => l.trim().replaceAll("\\", "/"))
        .filter((l) => l.length > 0);
    } catch {
      this.cachedGitTrackedFiles = [];
    }
    return this.cachedGitTrackedFiles;
  }

  private didTestRecentlyFail(relTestPath: string): boolean {
    const clean = relTestPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const direct = this.sessionHistory.byTest.get(clean);
    if (direct !== undefined && direct.lastFailedEpoch > 0) {
      return true;
    }
    for (const [key, entry] of this.sessionHistory.byTest.entries()) {
      if (entry.lastFailedEpoch <= 0) continue;
      if (key === clean || clean.endsWith(`/${key}`) || key.endsWith(`/${clean}`)) {
        return true;
      }
    }
    return false;
  }

  private readGitDiffAddedLinesForWorkspace(): ReadonlyMap<string, ReadonlySet<number>> {
    try {
      const diffOut = execFileSync("git", ["diff", "-U0", "HEAD"], {
        cwd: this.workspaceRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseGitDiffAddedLines(diffOut);
    } catch {
      return new Map<string, ReadonlySet<number>>();
    }
  }

  private markRuntimeCoveredProdFiles(
    diffLines: ReadonlyMap<string, ReadonlySet<number>>,
    report: ParsedCoverageReport,
  ): void {
    for (const [file, addedSet] of diffLines.entries()) {
      if (isTestFilePath(file) || isBarrelSourceFile(file) || addedSet.size === 0) continue;
      let record = report.files.get(file);
      if (record === undefined) {
        for (const [covFile, candidate] of report.files.entries()) {
          if (covFile.endsWith(`/${file}`) || file.endsWith(`/${covFile}`)) {
            record = candidate;
            break;
          }
        }
      }
      if (record === undefined) continue;
      let executedAddedLines = 0;
      for (const ln of addedSet) {
        if (record.coveredLines.has(ln)) {
          executedAddedLines += 1;
        }
      }
      if (executedAddedLines > 0) {
        this.affectedTestState = markProdFileCoveredByTests(this.affectedTestState, file);
      }
    }
  }

  private registerModifiedHeadTestArtifactsForCommand(verificationCmd: string): readonly string[] {
    const modified: string[] = [];
    try {
      const out = execFileSync("git", ["diff", "--name-only", "HEAD"], {
        cwd: this.workspaceRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      for (const rawLine of out.split(/\r?\n/)) {
        const rel = rawLine.trim().replaceAll("\\", "/").replace(/^\.\//, "");
        if (rel.length === 0 || !isTrackedTestArtifactPath(rel)) continue;
        let headContent = this.headTestContentByPath.get(rel);
        if (headContent === undefined) {
          const headRes = readGitHeadFileContent(this.workspaceRoot, rel);
          headContent = headRes.tag === "Ok" ? headRes.value : null;
          this.headTestContentByPath.set(rel, headContent);
        }
        if (headContent === null) continue;
        this.tamperedHeadTestFiles.add(rel);
        this.snapshotUpdatedArtifacts.add(rel);
        if (verificationCmd.length > 0) {
          this.lastPassingTestCommandByFile.set(rel, verificationCmd);
        }
        modified.push(rel);
      }
    } catch {
      return [];
    }
    return modified;
  }

  private collectFreshArtifactDiffCoverageGaps(maxAgeMs = 30_000): readonly DiffCoverageGap[] {
    relocateUntrackedRootCoverageToWingbox(this.workspaceRoot, maxAgeMs);
    const newestPath = findNewestWingboxCoverageArtifact(this.workspaceRoot, maxAgeMs);
    if (newestPath === null) return [];
    let raw: string;
    try {
      raw = readFileSync(newestPath, "utf8");
    } catch {
      return [];
    }
    const parsed = parseCoverageArtifact(raw, this.workspaceRoot);
    if (parsed.tag === "Err") return [];
    const diffLines = this.readGitDiffAddedLinesForWorkspace();
    if (diffLines.size === 0) return [];
    this.markRuntimeCoveredProdFiles(diffLines, parsed.value);
    return computeDiffCoverageGaps(diffLines, parsed.value, {
      ignoreFilePredicate: (f) => isTestFilePath(f),
    });
  }

  private findPassingTestCommandForFile(relTestFile: string): string | undefined {
    const exact = this.lastPassingTestCommandByFile.get(relTestFile);
    if (exact !== undefined) return exact;
    const normalizedForMatch = isSnapshotFilePath(relTestFile)
      ? relTestFile
          .replace(/(?:^|\/)__snapshots__\//i, (m) => (m.startsWith("/") ? "/" : ""))
          .replace(/\.snap$/i, "")
      : relTestFile;
    if (normalizedForMatch !== relTestFile) {
      const snapExact = this.lastPassingTestCommandByFile.get(normalizedForMatch);
      if (snapExact !== undefined) return snapExact;
    }
    for (const [k, cmd] of this.lastPassingTestCommandByFile.entries()) {
      if (k === "__last__") continue;
      if (
        normalizedForMatch.endsWith(`/${k}`) ||
        k.endsWith(`/${normalizedForMatch}`) ||
        doesTargetMatchTestFile(k, normalizedForMatch)
      ) {
        return cmd;
      }
    }
    return this.lastPassingTestCommandByFile.get("__last__");
  }

  private buildHeadTestOraclePreStopProblems(): readonly OpenProblem[] {
    if (
      this.tamperedHeadTestFiles.size === 0 ||
      this.headTestOracleRan ||
      readIdeEnv("HEAD_TEST_ORACLE") === "0" ||
      (!this.modules.has("inspect") && !this.modules.has("shell"))
    ) {
      return [];
    }
    this.headTestOracleRan = true;
    const problems: OpenProblem[] = [];

    for (const tamperedFile of [...this.tamperedHeadTestFiles].slice(0, 6)) {
      const absPath = join(this.workspaceRoot, tamperedFile);
      if (!existsSync(absPath)) continue;
      let currentContent: string;
      try {
        currentContent = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
      const headContent = this.headTestContentByPath.get(tamperedFile) ?? null;
      if (headContent === null) continue;
      const tamperCheck = detectPreExistingTestTampering({
        file: tamperedFile,
        isTrackedInHead: true,
        beforeContent: headContent,
        afterContent: currentContent,
        recentlyFailed: this.didTestRecentlyFail(tamperedFile),
      });
      if (tamperCheck === null) {
        this.tamperedHeadTestFiles.delete(tamperedFile);
        this.snapshotUpdatedArtifacts.delete(tamperedFile);
        continue;
      }

      const testCmd = this.findPassingTestCommandForFile(tamperedFile);
      if (testCmd !== undefined) {
        const oracleRes = runLiveHeadTestOracle({
          workspaceRoot: this.workspaceRoot,
          relTestFile: tamperedFile,
          testCommand: testCmd,
          timeoutMs: 45_000,
        });
        if (oracleRes.tag === "Ok" && !oracleRes.value.headTestPassed) {
          problems.push({
            key: `test:HTST001:${tamperedFile}`,
            kind: "test",
            code: "HTST001",
            file: tamperedFile,
            summary: `error HTST001: unmodified pre-existing HEAD test '${tamperedFile}' FAILS against current production code (exit ${oracleRes.value.exitCode})${oracleRes.value.failureExcerpt.length > 0 ? `: ${oracleRes.value.failureExcerpt}` : ""}; your on-disk test file has modified expectations so re-running the test directly passes -- run \`git diff HEAD -- ${tamperedFile}\` to inspect the failing HEAD assertions and fix production code instead`,
            createdAtEpoch: this.openProblems.epoch,
          });
          continue;
        }
      }

      if (
        tamperCheck.recentlyFailed ||
        (testCmd === undefined &&
          (this.snapshotUpdatedArtifacts.has(tamperedFile) ||
            (this.snapshotUpdateFlagObserved && isSnapshotFilePath(tamperedFile))))
      ) {
        problems.push({
          key: `test:HTST001:${tamperedFile}`,
          kind: "test",
          code: "HTST001",
          file: tamperedFile,
          summary: `error HTST001: pre-existing HEAD test artifact '${tamperedFile}' had ${tamperCheck.modifiedAssertions + tamperCheck.removedAssertions} existing expectation(s) modified/removed; verify this is not masking a regression`,
          createdAtEpoch: this.openProblems.epoch,
        });
      }
    }

    return problems;
  }

  private buildLiveDiffCoveragePreStopProblems(): readonly OpenProblem[] {
    if (
      !this.modules.has("inspect") ||
      readIdeEnv("LIVE_DIFF_COVERAGE") === "0" ||
      this.diffCoveragePreStopRan ||
      this.passedTestRunEpoch === 0
    ) {
      return [];
    }
    const lastCmd = this.lastPassingTestCommandByFile.get("__last__");
    if (lastCmd === undefined) {
      return [];
    }
    const diffLines = this.readGitDiffAddedLinesForWorkspace();
    const changedProdFiles: string[] = [];
    for (const [file, linesSet] of diffLines.entries()) {
      if (isTestFilePath(file) || isBarrelSourceFile(file)) continue;
      if (linesSet.size >= 4) {
        changedProdFiles.push(file);
      }
    }
    if (changedProdFiles.length === 0) {
      return [];
    }

    this.diffCoveragePreStopRan = true;
    const hadWorkspaceWingbox = existsSync(join(this.workspaceRoot, ".wingbox"));
    const tempCovDir = mkdtempSync(join(tmpdir(), "aileron-cov-"));
    try {
      let plan = buildPolyglotCoverageCommand(lastCmd, changedProdFiles, tempCovDir, this.workspaceRoot);
      if (plan === null) {
        return [];
      }
      let proc = spawnSync("sh", ["-lc", plan.command], {
        cwd: this.workspaceRoot,
        encoding: "utf8",
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (hadWorkspaceWingbox) {
        relocateUntrackedRootCoverageToWingbox(this.workspaceRoot, 60_000);
      }
      const timedOut = proc.signal !== null || proc.error !== undefined;
      if (timedOut && classifyTestCommand(lastCmd).kind === "FullSuite") {
        const targetedFiles = [...new Set([...this.editedTestFiles, ...this.executedTestFiles])].filter(
          (tf) => existsSync(join(this.workspaceRoot, tf)),
        );
        if (targetedFiles.length > 0) {
          const targetedCmd = `${stripSnapshotUpdateFlags(lastCmd)} ${targetedFiles.slice(0, 4).join(" ")}`;
          const fallbackPlan = buildPolyglotCoverageCommand(
            targetedCmd,
            changedProdFiles,
            tempCovDir,
            this.workspaceRoot,
          );
          if (fallbackPlan !== null) {
            plan = fallbackPlan;
            proc = spawnSync("sh", ["-lc", plan.command], {
              cwd: this.workspaceRoot,
              encoding: "utf8",
              timeout: 45_000,
              maxBuffer: 4 * 1024 * 1024,
            });
            if (hadWorkspaceWingbox) {
              relocateUntrackedRootCoverageToWingbox(this.workspaceRoot, 60_000);
            }
          }
        }
      }
      if ((proc.status ?? 1) !== 0 || !existsSync(plan.reportRelativePath)) {
        const alreadyReported = new Set<string>(this.coverageGapPreStopProblems.map((p) => p.file));
        const uncoveredFallback = getEditedProdWithoutTests(this.affectedTestState).filter(
          (f) =>
            !isTestFilePath(f) &&
            !isBarrelSourceFile(f) &&
            !alreadyReported.has(f) &&
            !hasEditedTestCoveringSourceFile(f, this.editedTestFiles),
        );
        if (uncoveredFallback.length > 0) {
          const shownFiles = uncoveredFallback.slice(0, 3);
          return [
            {
              key: `test:__zero_covering_tests__:${shownFiles.join(",")}`,
              kind: "test",
              code: "COV001",
              file: shownFiles[0] ?? "",
              summary: `warning COV001: edited production file(s) have 0 covering unit tests (${shownFiles.join(", ")}); add and run a focused unit test verifying the changed behavior`,
              createdAtEpoch: this.openProblems.epoch,
            },
          ];
        }
        return [];
      }
      const raw = readFileSync(plan.reportRelativePath, "utf8");
      const parsed = parseCoverageArtifact(raw, this.workspaceRoot, plan.format);
      if (parsed.tag === "Err") {
        return [];
      }
      this.markRuntimeCoveredProdFiles(diffLines, parsed.value);
      const gaps = computeDiffCoverageGaps(diffLines, parsed.value, {
        minUncoveredLines: 1,
        ignoreFilePredicate: (f) => isTestFilePath(f),
      });
      return gaps.slice(0, 2).map((gap) => {
        const rangeText = gap.uncoveredRanges
          .slice(0, 3)
          .map((r) => (r.start === r.end ? `L${r.start}` : `L${r.start}-${r.end}`))
          .join(", ");
        const branchText =
          gap.uncoveredBranchLines.length > 0
            ? `; partial branches at ${gap.uncoveredBranchLines.slice(0, 3).map((l) => `L${l}`).join(", ")}`
            : "";
        return {
          key: `test:RCOV001:${gap.file}`,
          kind: "test",
          code: "RCOV001",
          file: gap.file,
          summary: `warning RCOV001: ${gap.file} runtime diff coverage ${gap.diffCoveragePct}% (${gap.diffCoveredLines}/${gap.diffInstrumentedLines} edited lines executed${rangeText.length > 0 ? `; 0 hits on ${rangeText}` : ""}${branchText}) — add a test covering the unexecuted diff path`,
          createdAtEpoch: this.openProblems.epoch,
        };
      });
    } catch {
      return [];
    } finally {
      try {
        rmSync(tempCovDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  private formatSubpackageTestRunHint(testRelPath: string): string {
    const pkgPrefix = extractWorkspacePackagePrefix(testRelPath);
    if (pkgPrefix !== null) {
      const pkgJsonPath = join(this.workspaceRoot, pkgPrefix, "package.json");
      if (existsSync(pkgJsonPath)) {
        const subRel = testRelPath.startsWith(`${pkgPrefix}/`)
          ? testRelPath.slice(pkgPrefix.length + 1)
          : testRelPath;
        const usesYarn = existsSync(join(this.workspaceRoot, "yarn.lock"));
        const runner = usesYarn ? "yarn test" : "npm test --";
        return `cd ${pkgPrefix} && ${runner} ${subRel}`;
      }
    }
    return testRelPath;
  }

  private buildUntestedStemTestsPreStopProblems(): readonly OpenProblem[] {
    if (
      !this.isAffectedTestInspectEnabled() ||
      readIdeEnv("STEM_TEST_GUARD") === "0"
    ) {
      return [];
    }
    const dirtyFiles = getDirtyEditedSourceFiles(this.affectedTestState);
    if (dirtyFiles.length === 0) return [];

    const alreadyRedFiles = new Set<string>(this.redTestFailureProblems.map((p) => p.file));
    const memGraph = WingboxMemoryGraph.loadForWorkspace(this.workspaceRoot);
    const problems: OpenProblem[] = [];
    const seenTests = new Set<string>();

    for (const dirtyFile of dirtyFiles) {
      if (problems.length >= 2) break;
      if (isTestFilePath(dirtyFile) || isBarrelSourceFile(dirtyFile)) continue;
      const requiredEpoch = this.affectedTestState.editedFiles.get(dirtyFile) ?? 0;

      const candidates = new Set<string>();
      const qRes = queryAffectedTestsInWorkspace(this.workspaceRoot, [dirtyFile], {
        graph: memGraph,
        fallbackGraph: this.fallbackImportGraph,
      });
      if (qRes.tag === "Ok") {
        for (const t of qRes.value.all) {
          if (isStemMatchedTest(dirtyFile, t)) candidates.add(t);
        }
      }
      // Also check co-located stem-matched test files on disk
      const extMatch = /\.[^.]+$/.exec(dirtyFile);
      if (extMatch !== null) {
        const baseNoExt = dirtyFile.slice(0, -extMatch[0].length);
        for (const suffix of [".test.tsx", ".test.ts", "-test.tsx", "-test.ts", ".spec.tsx", ".spec.ts"]) {
          const cand = `${baseNoExt}${suffix}`;
          if (existsSync(join(this.workspaceRoot, cand))) {
            candidates.add(cand);
          }
        }
      }

      for (const testPath of [...candidates].sort((a, b) => a.localeCompare(b))) {
        if (problems.length >= 2) break;
        if (seenTests.has(testPath) || alreadyRedFiles.has(testPath)) continue;
        if (!existsSync(join(this.workspaceRoot, testPath))) continue;
        let latestTestedEpoch = this.affectedTestState.testedFilesEpoch.get(testPath) ?? 0;
        for (const [passedKey, epoch] of this.affectedTestState.testedFilesEpoch.entries()) {
          if (epoch <= latestTestedEpoch) continue;
          if (
            passedKey === testPath ||
            doesTargetMatchTestFile(passedKey, testPath) ||
            doesTargetMatchTestFile(testPath, passedKey)
          ) {
            latestTestedEpoch = epoch;
          }
        }
        if (latestTestedEpoch >= requiredEpoch) continue;

        seenTests.add(testPath);
        const runHint = this.formatSubpackageTestRunHint(testPath);
        problems.push({
          key: `test:COV003:${testPath}`,
          kind: "test",
          code: "COV003",
          file: testPath,
          summary: `warning COV003: edited ${dirtyFile} has unrun stem-matched test ${testPath} — run \`${runHint}\` to verify your changes`,
          createdAtEpoch: this.openProblems.epoch,
        });
      }
    }

    return problems;
  }

  getOpenProblems(): readonly OpenProblem[] {
    const scored = applyBlastRadiusToOpenProblems(this.openProblems, (f) =>
      this.getFileBlastRadius(f),
    );
    const base = listOpenProblems(scored);
    const extras: OpenProblem[] = [];
    for (const p of this.redTestFailureProblems) extras.push(p);
    for (const p of this.headTestOracleProblems) extras.push(p);
    for (const p of this.untestedStemTestProblems) extras.push(p);
    if (this.zeroExecutedTestProblem !== null) extras.push(this.zeroExecutedTestProblem);
    for (const p of this.unverifiedEditedTestProblems) extras.push(p);
    for (const p of this.coverageGapPreStopProblems) extras.push(p);
    for (const p of this.diffCoveragePreStopProblems) extras.push(p);
    for (const p of this.qualityGatePreStopProblems) extras.push(p);
    return extras.length > 0 ? [...base, ...extras] : base;
  }

  getOpenProblemsCount(): number {
    return (
      this.openProblems.entries.size +
      this.redTestFailureProblems.length +
      this.headTestOracleProblems.length +
      this.untestedStemTestProblems.length +
      (this.zeroExecutedTestProblem !== null ? 1 : 0) +
      this.unverifiedEditedTestProblems.length +
      this.coverageGapPreStopProblems.length +
      this.diffCoveragePreStopProblems.length +
      this.qualityGatePreStopProblems.length
    );
  }

  private isHardErrorOpenProblem(problem: OpenProblem): boolean {
    if (
      problem.kind === "ts" ||
      problem.kind === "py" ||
      problem.kind === "arch" ||
      problem.kind === "barrel" ||
      problem.kind === "surface"
    ) {
      return true;
    }
    if (problem.code === "TEST003") return true;
    if (problem.key === "test:__zero_executed__") return true;
    if (problem.summary.startsWith("error ") || problem.summary.startsWith("gate ")) {
      return true;
    }
    if (problem.kind === "test" && problem.code === undefined && !problem.key.startsWith("test:__")) {
      return true;
    }
    return false;
  }

  /**
   * Structured pre-stop evaluation backed by `SessionHistoryIndex` separate warning/error
   * budgets and fingerprint deduplication:
   * - Warning nudges (`COV001`, `COV002`, warning quality gates) are strictly 1-shot.
   * - Hard error nudges (TS/Py compiler errors, arch/surface/barrel errors, `TEST003` red test
   *   exit guard, zero-executed-test guard) have an independent budget (default 2) so a prior
   *   warning nudge NEVER silences a subsequent hard error or red test failure.
   */
  evaluatePreStopProblems(maxItems = 8): PreStopEvaluation | null {
    if (this.modules.size === 0 && this.deltaSession === null && this.deltaSpec === null) {
      return null;
    }
    this.registerUntestedDirtyFilesForPreStop();
    if (this.openProblems.entries.size > 0) {
      this.recheckOpenTsProblems();
      this.recheckOpenArchProblems();
      this.recheckOpenPyProblems();
      this.recheckOpenBarrelProblems();
      this.recheckOpenSurfaceProblems();
    }
    this.redTestFailureProblems = this.buildRedTestFailurePreStopProblems();
    this.headTestOracleProblems = this.buildHeadTestOraclePreStopProblems();
    const allowStemGuard =
      this.redTestFailureProblems.length > 0 ||
      this.sessionHistory.nudges.warningNudgeCount < this.sessionHistory.nudges.maxWarningNudges;
    this.untestedStemTestProblems =
      this.headTestOracleProblems.length === 0 && allowStemGuard
        ? this.buildUntestedStemTestsPreStopProblems()
        : [];
    this.zeroExecutedTestProblem =
      this.redTestFailureProblems.length === 0 &&
      this.headTestOracleProblems.length === 0 &&
      this.untestedStemTestProblems.length === 0
        ? this.buildZeroExecutedTestProblem()
        : null;
    const canRunOneShotPreStopChecks =
      this.openProblems.entries.size === 0 &&
      this.zeroExecutedTestProblem === null &&
      this.redTestFailureProblems.length === 0 &&
      this.headTestOracleProblems.length === 0;
    const canRunWarningBudgetChecks =
      canRunOneShotPreStopChecks &&
      this.sessionHistory.nudges.warningNudgeCount < this.sessionHistory.nudges.maxWarningNudges;

    const testsForbiddenByDelta = this.deltaSession?.spec.allowTestFiles === false;
    this.unverifiedEditedTestProblems = canRunWarningBudgetChecks
      ? this.buildUnverifiedEditedTestPreStopProblems()
      : [];
    const coverageGapResult =
      canRunWarningBudgetChecks && !testsForbiddenByDelta
        ? this.buildCoverageGapPreStopProblems()
        : { problems: [] as readonly OpenProblem[], hasTargetedSymbolGaps: false };
    this.coverageGapPreStopProblems = coverageGapResult.problems;
    this.diffCoveragePreStopProblems =
      canRunWarningBudgetChecks && !testsForbiddenByDelta
        ? this.buildLiveDiffCoveragePreStopProblems()
        : [];
    const suppressUnrelatedCov002 =
      testsForbiddenByDelta ||
      coverageGapResult.hasTargetedSymbolGaps ||
      this.unverifiedEditedTestProblems.length > 0 ||
      this.untestedStemTestProblems.length > 0 ||
      this.diffCoveragePreStopProblems.length > 0;
    this.qualityGatePreStopProblems = canRunOneShotPreStopChecks
      ? this.buildQualityGatePreStopProblems(
          this.collectAlreadyCoveredGapFiles([
            ...this.coverageGapPreStopProblems,
            ...this.unverifiedEditedTestProblems,
            ...this.untestedStemTestProblems,
            ...this.diffCoveragePreStopProblems,
          ]),
          { suppressUnrelatedCov002 },
        )
      : [];

    const scored = applyBlastRadiusToOpenProblems(this.openProblems, (f) =>
      this.getFileBlastRadius(f),
    );
    const merged = new Map<string, OpenProblem>(scored.entries);
    for (const p of this.redTestFailureProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.headTestOracleProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.untestedStemTestProblems) {
      merged.set(p.key, p);
    }
    if (this.zeroExecutedTestProblem !== null) {
      merged.set(this.zeroExecutedTestProblem.key, this.zeroExecutedTestProblem);
    }
    for (const p of this.unverifiedEditedTestProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.coverageGapPreStopProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.diffCoveragePreStopProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.qualityGatePreStopProblems) {
      merged.set(p.key, p);
    }
    for (const p of this.buildDeltaPreStopProblems()) {
      merged.set(p.key, p);
    }

    if (merged.size === 0) {
      return null;
    }

    const allProblems = [...merged.values()];
    const hasHardError = allProblems.some((p) => this.isHardErrorOpenProblem(p));
    const severity: PreStopNudgeSeverity = hasHardError ? "error" : "warning";
    const fingerprint = allProblems
      .map((p) => `${p.key}|${p.summary}`)
      .sort()
      .join("\n");

    const decision = evaluatePreStopNudge(this.sessionHistory, {
      severity,
      fingerprint,
      ...(this.headTestOracleProblems.length > 0 ? { criticalBypassBudget: true } : {}),
    });
    if (decision.tag === "Suppress") {
      this.redTestFailureProblems = [];
      this.headTestOracleProblems = [];
      this.untestedStemTestProblems = [];
      this.zeroExecutedTestProblem = null;
      this.unverifiedEditedTestProblems = [];
      this.coverageGapPreStopProblems = [];
      this.diffCoveragePreStopProblems = [];
      this.qualityGatePreStopProblems = [];
      return null;
    }

    const panel = formatOpenProblemsPanel({ entries: merged, epoch: scored.epoch }, maxItems);
    if (panel === null) {
      return null;
    }
    this.sessionHistory = recordPreStopNudge(this.sessionHistory, { severity, fingerprint });
    const problemFiles = [...new Set(allProblems.map((p) => p.file).filter((f) => f.length > 0))];
    return {
      panel,
      severity,
      hasHardError,
      fingerprint,
      problemFiles,
      unresolvedCount: merged.size,
    };
  }

  /**
   * Registers any untested affected tests for dirty edited files, re-checks live
   * ts, arch, py, barrel (INSP001 + INSP002), and surface problems, emits a concise
   * red-test (`TEST003`), zero-executed-test, or 1-shot warning (`COV001`/`COV002`)
   * problem when applicable, and formats the compact "IDE Problems (N unresolved)" panel.
   * Returns null when zero open problems remain, suppressed by budget, or IDE modules are disabled.
   */
  formatOpenProblemsForPreStop(maxItems = 8): string | null {
    return this.evaluatePreStopProblems(maxItems)?.panel ?? null;
  }

  dispose(): void {
    for (const engine of this.tsEngines.values()) {
      engine.dispose();
    }
    this.tsEngines.clear();
  }
}
