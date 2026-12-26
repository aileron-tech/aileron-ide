// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import {
  doesTargetMatchTestFile,
  formatSurfaceFindingHint,
  normalizePosixRelPath,
  type NamedBarrelExportFinding,
  type SurfaceCategory,
  type SurfaceFinding,
  type SurfaceFindingCode,
} from "./wingbox-inspect.ts";

export type OpenProblemKind = "ts" | "py" | "arch" | "surface" | "barrel" | "test";

export interface OpenProblem {
  readonly key: string;
  readonly kind: OpenProblemKind;
  readonly file: string;
  readonly summary: string;
  readonly createdAtEpoch: number;
  readonly blastRadius?: number;
  readonly code?: string;
  readonly dependents?: readonly string[];
  readonly sourceFile?: string;
  readonly symbol?: string;
}

export interface OpenProblemsState {
  readonly entries: ReadonlyMap<string, OpenProblem>;
  readonly epoch: number;
}

export interface TsProblemInput {
  readonly file: string;
  readonly code: number;
  readonly line: number;
  readonly message: string;
  readonly blastRadius?: number;
}

export interface PyProblemInput {
  readonly file: string;
  readonly code: string;
  readonly line: number;
  readonly message: string;
  readonly blastRadius?: number;
}

export interface ArchProblemInput {
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly summary: string;
  readonly blastRadius?: number;
}

export interface SurfaceProblemKeyInput {
  readonly code: SurfaceFindingCode;
  readonly file: string;
  readonly line?: number;
  readonly surface?: SurfaceCategory;
  readonly method?: string;
  readonly path?: string;
  readonly target?: string;
  readonly capability?: string;
  readonly ownerService?: string;
}

export interface SurfaceProblemInput extends SurfaceProblemKeyInput {
  readonly line: number;
  readonly surface: SurfaceCategory;
  readonly dependents?: readonly string[];
  readonly summary: string;
}

export function createOpenProblemsState(): OpenProblemsState {
  return {
    entries: new Map<string, OpenProblem>(),
    epoch: 0,
  };
}

export function makeTsProblemKey(relFile: string, code: number, line: number): string {
  return `ts:${normalizePosixRelPath(relFile)}:${code}:${line}`;
}

export function makePyProblemKey(
  relFile: string,
  code: string,
  line: number,
  discriminator?: string,
): string {
  const base = `py:${normalizePosixRelPath(relFile)}:${code}:${line}`;
  return discriminator !== undefined && discriminator.length > 0 ? `${base}:${discriminator}` : base;
}

export function makeArchProblemKey(ruleId: string, relFile: string, target: string): string {
  return `arch:${ruleId || "arch"}:${normalizePosixRelPath(relFile)}:${normalizePosixRelPath(target)}`;
}

export function makeSurfaceProblemKey(input: SurfaceProblemKeyInput): string {
  const normFile = normalizePosixRelPath(input.file);
  if (input.code === "SURF001") {
    const method = (input.method ?? "").trim().toUpperCase();
    const routePath = (input.path ?? "").trim();
    const discriminator =
      method.length > 0 || routePath.length > 0
        ? `${method}:${routePath}`
        : `line:${input.line ?? 0}`;
    return `surface:SURF001:${normFile}:${discriminator}`;
  }
  if (input.code === "SURF002") {
    const surface = input.surface ?? "backend-api";
    const method = (input.method ?? "").trim().toUpperCase();
    const routePath = (input.path ?? "").trim();
    const target = (input.target ?? "").trim();
    const discriminator =
      method.length > 0 || routePath.length > 0
        ? `${surface}:${method}:${routePath}`
        : target.length > 0
          ? `${surface}:${target}`
          : `${surface}:line:${input.line ?? 0}`;
    return `surface:SURF002:${normFile}:${discriminator}`;
  }
  const capability = (input.capability ?? "data-access").trim();
  const owner = (input.ownerService ?? "").trim();
  const target = (input.target ?? "").trim();
  if (owner.length > 0) {
    const targetPart = target.length > 0 ? target : `line:${input.line ?? 0}`;
    return `surface:SURF003:${normFile}:${capability}:${owner}:${targetPart}`;
  }
  return `surface:SURF003:${normFile}:${capability}:${input.line ?? 0}`;
}

export function surfaceFindingToProblemInput(finding: SurfaceFinding): SurfaceProblemInput {
  return {
    code: finding.code,
    file: normalizePosixRelPath(finding.file),
    line: finding.line,
    surface: finding.surface,
    ...(finding.method !== undefined ? { method: finding.method } : {}),
    ...(finding.path !== undefined ? { path: finding.path } : {}),
    ...(finding.target !== undefined ? { target: finding.target } : {}),
    ...(finding.capability !== undefined ? { capability: finding.capability } : {}),
    ...(finding.ownerService !== undefined ? { ownerService: finding.ownerService } : {}),
    ...(finding.dependents.length > 0
      ? { dependents: finding.dependents.map((d) => normalizePosixRelPath(d)) }
      : {}),
    summary: formatSurfaceFindingHint(finding),
  };
}

export function makeBarrelProblemKey(relFile: string): string {
  return `insp:barrel:${normalizePosixRelPath(relFile)}`;
}

export function makeNamedBarrelProblemKey(
  barrelFile: string,
  sourceFile: string,
  symbol: string,
): string {
  return `insp:barrel:INSP002:${normalizePosixRelPath(barrelFile)}:${normalizePosixRelPath(sourceFile)}:${symbol}`;
}

export function makeTestProblemKey(testFile: string): string {
  return `test:${normalizePosixRelPath(testFile)}`;
}

/**
 * Reconcile active TypeScript error diagnostics for `checkedRelFile`:
 * clears all previously open `ts:` problems on `checkedRelFile` that are no longer present,
 * and upserts all current ones.
 */
export function reconcileFileTsProblems(
  state: OpenProblemsState,
  checkedRelFile: string,
  currentDiagnostics: readonly TsProblemInput[],
): OpenProblemsState {
  const normChecked = normalizePosixRelPath(checkedRelFile);
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "ts" && problem.file === normChecked) {
      continue;
    }
    next.set(key, problem);
  }

  for (const diag of currentDiagnostics) {
    const file = normalizePosixRelPath(diag.file);
    if (file !== normChecked) continue;
    const key = makeTsProblemKey(file, diag.code, diag.line);
    next.set(key, {
      key,
      kind: "ts",
      file,
      summary: `${file}:${diag.line} TS${diag.code} ${diag.message}`,
      createdAtEpoch: nextEpoch,
      ...(diag.blastRadius !== undefined ? { blastRadius: diag.blastRadius } : {}),
    });
  }

  return { entries: next, epoch: nextEpoch };
}

/**
 * Reconcile active Python sanity diagnostics for `checkedRelFile`:
 * clears all previously open `py:` problems on `checkedRelFile` that are no longer present,
 * and upserts all current ones.
 */
export function reconcileFilePyProblems(
  state: OpenProblemsState,
  checkedRelFile: string,
  currentDiagnostics: readonly PyProblemInput[],
): OpenProblemsState {
  const normChecked = normalizePosixRelPath(checkedRelFile);
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "py" && problem.file === normChecked) {
      continue;
    }
    next.set(key, problem);
  }

  for (const diag of currentDiagnostics) {
    const file = normalizePosixRelPath(diag.file);
    if (file !== normChecked) continue;
    const key = makePyProblemKey(file, diag.code, diag.line, diag.message);
    next.set(key, {
      key,
      kind: "py",
      file,
      code: diag.code,
      summary: `${file}:${diag.line} ${diag.code} ${diag.message}`,
      createdAtEpoch: nextEpoch,
      ...(diag.blastRadius !== undefined ? { blastRadius: diag.blastRadius } : {}),
    });
  }

  return { entries: next, epoch: nextEpoch };
}

/**
 * Reconcile active Wingbox architecture violations for `checkedRelFile`:
 * clears all previously open `arch:` problems on `checkedRelFile` and upserts active ones.
 */
export function reconcileFileArchProblems(
  state: OpenProblemsState,
  checkedRelFile: string,
  currentViolations: readonly ArchProblemInput[],
): OpenProblemsState {
  const normChecked = normalizePosixRelPath(checkedRelFile);
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "arch" && problem.file === normChecked) {
      continue;
    }
    next.set(key, problem);
  }

  for (const viol of currentViolations) {
    const file = normalizePosixRelPath(viol.file);
    const key = makeArchProblemKey(viol.ruleId, file, viol.target);
    next.set(key, {
      key,
      kind: "arch",
      file,
      summary: viol.summary,
      createdAtEpoch: nextEpoch,
    });
  }

  return { entries: next, epoch: nextEpoch };
}

function buildSurfaceOpenProblem(
  item: SurfaceProblemInput,
  createdAtEpoch: number,
): OpenProblem | null {
  const file = normalizePosixRelPath(item.file);
  if (file.length === 0) return null;
  const key = makeSurfaceProblemKey({ ...item, file });
  const normalizedDependents =
    item.dependents !== undefined && item.dependents.length > 0
      ? [...new Set(item.dependents.map((d) => normalizePosixRelPath(d)).filter((d) => d.length > 0))]
      : undefined;
  return {
    key,
    kind: "surface",
    file,
    summary: item.summary,
    createdAtEpoch,
    code: item.code,
    ...(normalizedDependents !== undefined && normalizedDependents.length > 0
      ? { dependents: normalizedDependents }
      : {}),
  };
}

/**
 * Reconcile active Wingbox 3-surface findings (`SURF001`, `SURF002`, `SURF003`) for `checkedRelFile`:
 * clears all previously open `surface` problems on `checkedRelFile` and upserts active ones.
 */
export function reconcileFileSurfaceProblems(
  state: OpenProblemsState,
  checkedRelFile: string,
  currentFindings: readonly SurfaceProblemInput[],
): OpenProblemsState {
  const normChecked = normalizePosixRelPath(checkedRelFile);
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "surface" && problem.file === normChecked) {
      continue;
    }
    next.set(key, problem);
  }

  for (const item of currentFindings) {
    const file = normalizePosixRelPath(item.file);
    if (file !== normChecked) continue;
    const built = buildSurfaceOpenProblem(item, nextEpoch);
    if (built !== null) {
      next.set(built.key, built);
    }
  }

  return { entries: next, epoch: nextEpoch };
}

/**
 * Reconcile Wingbox 3-surface findings across multiple checked files or the entire workspace.
 * - When `checkedFiles` is provided and non-empty: replaces `surface` problems only for those files.
 * - When `checkedFiles` is omitted or empty: replaces all `surface` problems in the workspace.
 */
export function reconcileWorkspaceSurfaceProblems(
  state: OpenProblemsState,
  currentFindings: readonly SurfaceProblemInput[],
  checkedFiles?: readonly string[],
): OpenProblemsState {
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();
  const scopedSet =
    checkedFiles !== undefined && checkedFiles.length > 0
      ? new Set<string>(
          checkedFiles.map((f) => normalizePosixRelPath(f)).filter((f) => f.length > 0),
        )
      : null;

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "surface") {
      if (scopedSet === null || scopedSet.has(problem.file)) {
        continue;
      }
    }
    next.set(key, problem);
  }

  for (const item of currentFindings) {
    const file = normalizePosixRelPath(item.file);
    if (scopedSet !== null && !scopedSet.has(file)) continue;
    const built = buildSurfaceOpenProblem(item, nextEpoch);
    if (built !== null) {
      next.set(built.key, built);
    }
  }

  return { entries: next, epoch: nextEpoch };
}

/**
 * Reconcile only specific surface finding codes (e.g. `["SURF001", "SURF003"]`) for `checkedFiles`
 * without disturbing open `SURF002` entries or already-acknowledged `SURF002` dependents.
 */
export function reconcileSurfaceFindingCodes(
  state: OpenProblemsState,
  checkedFiles: readonly string[],
  codes: readonly SurfaceFindingCode[],
  currentFindings: readonly SurfaceProblemInput[],
): OpenProblemsState {
  const scopedSet = new Set<string>(
    checkedFiles.map((f) => normalizePosixRelPath(f)).filter((f) => f.length > 0),
  );
  const codeSet = new Set<string>(codes);
  if (scopedSet.size === 0 || codeSet.size === 0) {
    return state;
  }

  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (
      problem.kind === "surface" &&
      scopedSet.has(problem.file) &&
      problem.code !== undefined &&
      codeSet.has(problem.code)
    ) {
      continue;
    }
    next.set(key, problem);
  }

  for (const item of currentFindings) {
    if (!codeSet.has(item.code)) continue;
    const file = normalizePosixRelPath(item.file);
    if (!scopedSet.has(file)) continue;
    const built = buildSurfaceOpenProblem(item, nextEpoch);
    if (built !== null) {
      next.set(built.key, built);
    }
  }

  return { entries: next, epoch: nextEpoch };
}

/**
 * Mark `touchedRelFile` as addressed on any open `SURF002` cross-surface contract-impact problem
 * that lists it as a dependent. When all dependents of a `SURF002` problem have been touched,
 * the `SURF002` problem resolves and disappears from OpenProblems.
 */
export function acknowledgeSurfaceDependent(
  state: OpenProblemsState,
  touchedRelFile: string,
): OpenProblemsState {
  const normTouched = normalizePosixRelPath(touchedRelFile);
  if (normTouched.length === 0) return state;

  let changed = false;
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();

  for (const [key, problem] of state.entries.entries()) {
    if (
      problem.kind === "surface" &&
      problem.code === "SURF002" &&
      problem.dependents !== undefined &&
      problem.dependents.includes(normTouched)
    ) {
      changed = true;
      const remaining = problem.dependents.filter((dep) => dep !== normTouched);
      if (remaining.length === 0) {
        continue;
      }
      const baseSummary = problem.summary.replace(/\s*\(remaining dependents: [^)]+\)$/, "");
      next.set(key, {
        ...problem,
        dependents: remaining,
        summary: `${baseSummary} (remaining dependents: ${remaining.join(", ")})`,
        createdAtEpoch: nextEpoch,
      });
      continue;
    }
    next.set(key, problem);
  }

  return changed ? { entries: next, epoch: nextEpoch } : state;
}

/**
 * Set or clear a barrel-export problem (`insp:barrel:<file>`) for `relFile`.
 */
export function reconcileBarrelProblem(
  state: OpenProblemsState,
  relFile: string,
  summaryOrNull: string | null,
): OpenProblemsState {
  const normFile = normalizePosixRelPath(relFile);
  const key = makeBarrelProblemKey(normFile);
  const hadKey = state.entries.has(key);

  if (summaryOrNull === null) {
    if (!hadKey) return state;
    const next = new Map(state.entries);
    next.delete(key);
    return { entries: next, epoch: state.epoch + 1 };
  }

  const nextEpoch = state.epoch + 1;
  const next = new Map(state.entries);
  next.set(key, {
    key,
    kind: "barrel",
    file: normFile,
    summary: summaryOrNull,
    createdAtEpoch: nextEpoch,
  });
  return { entries: next, epoch: nextEpoch };
}

/**
 * Upsert symbol-level named-barrel export problems (`INSP002`) into `OpenProblemsState`.
 * Existing unresolved `INSP002` entries for other symbols or files are preserved until
 * explicitly cleared via `pruneResolvedNamedBarrelProblems`.
 */
export function upsertNamedBarrelProblems(
  state: OpenProblemsState,
  findings: readonly NamedBarrelExportFinding[],
): OpenProblemsState {
  if (findings.length === 0) return state;
  const nextEpoch = state.epoch + 1;
  const next = new Map(state.entries);
  for (const finding of findings) {
    const barrelFile = normalizePosixRelPath(finding.barrelFile);
    const sourceFile = normalizePosixRelPath(finding.sourceFile);
    if (barrelFile.length === 0 || sourceFile.length === 0 || finding.symbol.length === 0) continue;
    const key = makeNamedBarrelProblemKey(barrelFile, sourceFile, finding.symbol);
    next.set(key, {
      key,
      kind: "barrel",
      code: finding.code,
      file: barrelFile,
      sourceFile,
      symbol: finding.symbol,
      summary: finding.hint,
      createdAtEpoch: nextEpoch,
    });
  }
  return { entries: next, epoch: nextEpoch };
}

/**
 * Remove any `INSP002` named-barrel problems for which `isResolved` returns `true`
 * (e.g. once the barrel re-exports the symbol or another source file imports it).
 */
export function pruneResolvedNamedBarrelProblems(
  state: OpenProblemsState,
  isResolved: (
    problem: OpenProblem & { readonly sourceFile: string; readonly symbol: string },
  ) => boolean,
): OpenProblemsState {
  let changed = false;
  const next = new Map<string, OpenProblem>();
  for (const [key, problem] of state.entries.entries()) {
    if (
      problem.kind === "barrel" &&
      problem.code === "INSP002" &&
      problem.sourceFile !== undefined &&
      problem.symbol !== undefined
    ) {
      if (
        isResolved({
          ...problem,
          sourceFile: problem.sourceFile,
          symbol: problem.symbol,
        })
      ) {
        changed = true;
        continue;
      }
    }
    next.set(key, problem);
  }
  return changed ? { entries: next, epoch: state.epoch + 1 } : state;
}

/**
 * Reconcile affected-test problems after a passing test run:
 * - Full suite pass clears ALL `test:*` problems immediately.
 * - Targeted pass clears any `test:*` problem matching `passedTests`.
 * - Any remaining `untestedTests` are registered under `test:<testFile>`.
 */
export function reconcileAffectedTestProblems(
  state: OpenProblemsState,
  params: {
    readonly fullSuitePassed?: boolean;
    readonly passedTests?: readonly string[];
    readonly untestedTests?: readonly string[];
    readonly cwdPrefix?: string;
  },
): OpenProblemsState {
  const nextEpoch = state.epoch + 1;
  const next = new Map<string, OpenProblem>();
  const passed = params.passedTests ?? [];

  for (const [key, problem] of state.entries.entries()) {
    if (problem.kind === "test") {
      if (params.fullSuitePassed === true) {
        continue;
      }
      const isNowPassed = passed.some(
        (p) =>
          normalizePosixRelPath(p) === problem.file ||
          doesTargetMatchTestFile(p, problem.file, params.cwdPrefix),
      );
      if (isNowPassed) {
        continue;
      }
    }
    next.set(key, problem);
  }

  for (const rawTest of params.untestedTests ?? []) {
    const testFile = normalizePosixRelPath(rawTest);
    if (testFile.length === 0) continue;
    const key = makeTestProblemKey(testFile);
    next.set(key, {
      key,
      kind: "test",
      file: testFile,
      summary: `Untested affected test: ${testFile}`,
      createdAtEpoch: nextEpoch,
    });
  }

  return { entries: next, epoch: nextEpoch };
}

const PROBLEM_KIND_PRIORITY: Readonly<Record<OpenProblemKind, number>> = {
  arch: 0,
  ts: 1,
  py: 1,
  surface: 2,
  barrel: 3,
  test: 4,
};

/**
 * Pure enricher: attaches computed downstream blast-radius counts to all open problems
 * so root-cause errors in high-impact core modules always rank above leaf errors.
 */
export function applyBlastRadiusToOpenProblems(
  state: OpenProblemsState,
  getBlastRadius: (relFile: string) => number,
): OpenProblemsState {
  if (state.entries.size === 0) return state;
  const next = new Map<string, OpenProblem>();
  for (const [key, problem] of state.entries.entries()) {
    const targetFile = problem.sourceFile ?? problem.file;
    const score = targetFile.length > 0 ? Math.max(0, getBlastRadius(targetFile)) : 0;
    next.set(key, score > 0 ? { ...problem, blastRadius: score } : problem);
  }
  return { entries: next, epoch: state.epoch };
}

export function listOpenProblems(state: OpenProblemsState): readonly OpenProblem[] {
  return [...state.entries.values()].sort((a, b) => {
    // Keep code/arch/type problems ahead of test reminders
    const aIsTest = a.kind === "test" ? 1 : 0;
    const bIsTest = b.kind === "test" ? 1 : 0;
    if (aIsTest !== bIsTest) return aIsTest - bIsTest;
    // Within code problems (and within test problems), highest blast radius ranks FIRST
    const blastDiff = (b.blastRadius ?? 0) - (a.blastRadius ?? 0);
    if (blastDiff !== 0) return blastDiff;
    const pDiff = PROBLEM_KIND_PRIORITY[a.kind] - PROBLEM_KIND_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    return a.key.localeCompare(b.key);
  });
}

/**
 * Format compact "IDE Problems (N unresolved)" panel for pre-stop interception.
 * Returns null when zero open problems remain.
 */
export function formatOpenProblemsPanel(
  state: OpenProblemsState,
  maxItems = 8,
): string | null {
  const all = listOpenProblems(state);
  if (all.length === 0) {
    return null;
  }
  const shown = all.slice(0, Math.max(1, maxItems));
  const lines: string[] = [`IDE Problems (${all.length} unresolved):`];
  for (const item of shown) {
    const blastTag =
      item.blastRadius !== undefined && item.blastRadius > 0 ? `|blast=${item.blastRadius}` : "";
    lines.push(`- [${item.kind}${blastTag}] ${item.summary}`);
  }
  if (all.length > shown.length) {
    lines.push(`... +${all.length - shown.length} more unresolved problem(s)`);
  }
  lines.push("Resolve the remaining IDE problem(s) above and re-verify before finishing.");
  return lines.join("\n");
}
