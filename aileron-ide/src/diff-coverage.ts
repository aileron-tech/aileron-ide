// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import { Err, Ok, type Result } from "./result.ts";

export const WINGBOX_COVERAGE_REL_DIR = ".wingbox/coverage";

export const WINGBOX_COVERAGE_ARTIFACT_REL_PATHS: readonly string[] = [
  `${WINGBOX_COVERAGE_REL_DIR}/coverage-final.json`,
  `${WINGBOX_COVERAGE_REL_DIR}/lcov.info`,
  `${WINGBOX_COVERAGE_REL_DIR}/coverage.json`,
  `${WINGBOX_COVERAGE_REL_DIR}/cover.out`,
  `${WINGBOX_COVERAGE_REL_DIR}/coverage.cobertura.xml`,
  `${WINGBOX_COVERAGE_REL_DIR}/coverage.xml`,
  `${WINGBOX_COVERAGE_REL_DIR}/cobertura.xml`,
];

const ROOT_COVERAGE_ARTIFACT_REL_PATHS: readonly string[] = [
  "coverage/coverage-final.json",
  "coverage/lcov.info",
  "coverage.json",
  "cover.out",
  "lcov.info",
  "coverage.xml",
  "cobertura.xml",
];

export function resolveWingboxCoverageDir(workspaceRoot: string): string {
  return join(workspaceRoot, ".wingbox", "coverage");
}

export function ensureWingboxGitExcluded(workspaceRoot: string): void {
  const gitDir = join(workspaceRoot, ".git");
  if (!existsSync(gitDir)) return;
  try {
    if (!statSync(gitDir).isDirectory()) return;
    const infoDir = join(gitDir, "info");
    mkdirSync(infoDir, { recursive: true });
    const excludePath = join(infoDir, "exclude");
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    if (!/(?:^|\r?\n)\/?\.wingbox\/?(?:\r?\n|$)/.test(existing)) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      appendFileSync(excludePath, `${prefix}.wingbox/\n`, "utf8");
    }
  } catch {
    // ignore read-only .git/info
  }
}

function isGitTrackedPath(workspaceRoot: string, relPath: string): boolean {
  if (!existsSync(join(workspaceRoot, ".git"))) return false;
  try {
    const out = execFileSync("git", ["ls-files", "--", relPath], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Relocate untracked workspace-root coverage artifacts (e.g. `coverage/`, `lcov.info`,
 * `coverage.json`, `cover.out`) into `.wingbox/coverage/` and remove untracked root
 * coverage bloat (such as `coverage/lcov-report/*.png`) so git diffs stay clean.
 */
export function relocateUntrackedRootCoverageToWingbox(
  workspaceRoot: string,
  maxAgeMs?: number,
): readonly string[] {
  const now = Date.now();
  const relocated: string[] = [];
  const covDir = resolveWingboxCoverageDir(workspaceRoot);
  let createdCovDir = false;

  const ensureCovDir = (): void => {
    if (!createdCovDir) {
      ensureWingboxGitExcluded(workspaceRoot);
      mkdirSync(covDir, { recursive: true });
      createdCovDir = true;
    }
  };

  for (const rel of ROOT_COVERAGE_ARTIFACT_REL_PATHS) {
    const abs = join(workspaceRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile()) continue;
      if (maxAgeMs !== undefined && now - st.mtimeMs > maxAgeMs) continue;
      if (isGitTrackedPath(workspaceRoot, rel)) continue;
      ensureCovDir();
      const dstRel = `${WINGBOX_COVERAGE_REL_DIR}/${basename(rel)}`;
      copyFileSync(abs, join(workspaceRoot, dstRel));
      relocated.push(dstRel);
      if (!rel.startsWith("coverage/")) {
        rmSync(abs, { force: true });
      }
    } catch {
      // ignore unreadable or race-deleted coverage artifacts
    }
  }

  const rootCoverageDir = join(workspaceRoot, "coverage");
  if (existsSync(rootCoverageDir) && !isGitTrackedPath(workspaceRoot, "coverage")) {
    try {
      const st = statSync(rootCoverageDir);
      const isFresh = maxAgeMs === undefined || now - st.mtimeMs <= maxAgeMs || relocated.length > 0;
      if (st.isDirectory() && isFresh) {
        rmSync(rootCoverageDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  return relocated;
}

/**
 * Find the newest coverage artifact stored under `.wingbox/coverage/`.
 */
export function findNewestWingboxCoverageArtifact(
  workspaceRoot: string,
  maxAgeMs?: number,
): string | null {
  const now = Date.now();
  let newestPath: string | null = null;
  let newestMtime = 0;
  for (const rel of WINGBOX_COVERAGE_ARTIFACT_REL_PATHS) {
    const abs = join(workspaceRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile()) continue;
      if (maxAgeMs !== undefined && now - st.mtimeMs > maxAgeMs) continue;
      if (st.mtimeMs >= newestMtime) {
        newestMtime = st.mtimeMs;
        newestPath = abs;
      }
    } catch {
      // ignore stat errors
    }
  }
  return newestPath;
}

export type CoverageFormat =
  | "lcov"
  | "istanbul-json"
  | "python-json"
  | "cobertura-xml"
  | "go-cover";

export interface FileCoverageRecord {
  readonly file: string;
  readonly coveredLines: ReadonlySet<number>;
  readonly uncoveredLines: ReadonlySet<number>;
  readonly uncoveredBranchLines: ReadonlySet<number>;
}

export interface ParsedCoverageReport {
  readonly format: CoverageFormat;
  readonly files: ReadonlyMap<string, FileCoverageRecord>;
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface DiffCoverageGap {
  readonly file: string;
  readonly diffCoveredLines: number;
  readonly diffInstrumentedLines: number;
  readonly diffCoveragePct: number;
  readonly uncoveredRanges: readonly LineRange[];
  readonly uncoveredBranchLines: readonly number[];
}

export interface CoverageCommandPlan {
  readonly runner: "jest" | "vitest" | "bun" | "pytest" | "go" | "dotnet" | "cargo";
  readonly command: string;
  readonly format: CoverageFormat;
  readonly reportRelativePath: string;
}

export function normalizeCoveragePath(rawPath: string, workspaceRoot?: string): string {
  let cleaned = rawPath.trim().replaceAll("\\", "/");
  if (workspaceRoot !== undefined && workspaceRoot.length > 0 && isAbsolute(cleaned)) {
    const rel = relative(workspaceRoot, cleaned).replaceAll("\\", "/");
    if (!rel.startsWith("..")) {
      cleaned = rel;
    }
  }
  cleaned = cleaned.replace(/^\.\//, "");
  return cleaned;
}

function mergeFileRecord(
  map: Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>,
  file: string,
  coveredLine?: number,
  uncoveredLine?: number,
  uncoveredBranchLine?: number,
): void {
  let entry = map.get(file);
  if (entry === undefined) {
    entry = {
      covered: new Set<number>(),
      uncovered: new Set<number>(),
      uncoveredBranches: new Set<number>(),
    };
    map.set(file, entry);
  }
  if (coveredLine !== undefined && coveredLine > 0) {
    entry.covered.add(coveredLine);
    entry.uncovered.delete(coveredLine);
  }
  if (uncoveredLine !== undefined && uncoveredLine > 0 && !entry.covered.has(uncoveredLine)) {
    entry.uncovered.add(uncoveredLine);
  }
  if (uncoveredBranchLine !== undefined && uncoveredBranchLine > 0) {
    entry.uncoveredBranches.add(uncoveredBranchLine);
  }
}

function finalizeRecords(
  rawMap: Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>,
): ReadonlyMap<string, FileCoverageRecord> {
  const out = new Map<string, FileCoverageRecord>();
  for (const [file, data] of rawMap.entries()) {
    out.set(file, {
      file,
      coveredLines: data.covered,
      uncoveredLines: data.uncovered,
      uncoveredBranchLines: data.uncoveredBranches,
    });
  }
  return out;
}

/**
 * Parse LCOV (`lcov.info`) produced by Jest, Vitest, cargo-llvm-cov, llvm-cov, gcov, or coverage.py.
 */
export function parseLcovCoverage(
  raw: string,
  workspaceRoot?: string,
): Result<string, ParsedCoverageReport> {
  const map = new Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>();
  let currentFile = "";

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("SF:")) {
      currentFile = normalizeCoveragePath(trimmed.slice(3), workspaceRoot);
      continue;
    }
    if (trimmed === "end_of_record") {
      currentFile = "";
      continue;
    }
    if (currentFile.length === 0) continue;

    if (trimmed.startsWith("DA:")) {
      const parts = trimmed.slice(3).split(",");
      const lineNo = Number.parseInt(parts[0] ?? "", 10);
      const hits = Number.parseInt(parts[1] ?? "", 10);
      if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
        if (hits > 0) {
          mergeFileRecord(map, currentFile, lineNo, undefined, undefined);
        } else {
          mergeFileRecord(map, currentFile, undefined, lineNo, undefined);
        }
      }
      continue;
    }

    if (trimmed.startsWith("BRDA:")) {
      const parts = trimmed.slice(5).split(",");
      const lineNo = Number.parseInt(parts[0] ?? "", 10);
      const takenRaw = (parts[3] ?? "").trim();
      if (Number.isFinite(lineNo) && (takenRaw === "0" || takenRaw === "-")) {
        mergeFileRecord(map, currentFile, undefined, undefined, lineNo);
      }
    }
  }

  return Ok({ format: "lcov", files: finalizeRecords(map) });
}

interface IstanbulLocation {
  readonly start?: { readonly line?: number };
  readonly end?: { readonly line?: number };
}

interface IstanbulFileEntry {
  readonly path?: string;
  readonly statementMap?: Readonly<Record<string, IstanbulLocation>>;
  readonly s?: Readonly<Record<string, number>>;
  readonly branchMap?: Readonly<Record<string, { readonly line?: number; readonly loc?: IstanbulLocation }>>;
  readonly b?: Readonly<Record<string, readonly number[]>>;
}

function isPlainObject(val: unknown): val is Readonly<Record<string, unknown>> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Parse Istanbul / Jest / Vitest `coverage-final.json`.
 */
export function parseIstanbulJsonCoverage(
  raw: string,
  workspaceRoot?: string,
): Result<string, ParsedCoverageReport> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return Err(`Invalid Istanbul JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    return Err("Istanbul coverage root must be a JSON object");
  }

  const map = new Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>();
  for (const [key, entryVal] of Object.entries(parsed)) {
    if (!isPlainObject(entryVal)) continue;
    const entry = entryVal as IstanbulFileEntry;
    const file = normalizeCoveragePath(entry.path ?? key, workspaceRoot);
    const stmtMap = entry.statementMap;
    const sCounts = entry.s;
    if (isPlainObject(stmtMap) && isPlainObject(sCounts)) {
      for (const [id, loc] of Object.entries(stmtMap)) {
        const hits = sCounts[id];
        if (typeof hits !== "number") continue;
        const startLine = loc?.start?.line;
        const endLine = loc?.end?.line ?? startLine;
        if (typeof startLine !== "number" || startLine <= 0) continue;
        const safeEnd = typeof endLine === "number" && endLine >= startLine ? endLine : startLine;
        for (let ln = startLine; ln <= safeEnd; ln += 1) {
          if (hits > 0) {
            mergeFileRecord(map, file, ln, undefined, undefined);
          } else {
            mergeFileRecord(map, file, undefined, ln, undefined);
          }
        }
      }
    }
    const brMap = entry.branchMap;
    const bCounts = entry.b;
    if (isPlainObject(brMap) && isPlainObject(bCounts)) {
      for (const [id, br] of Object.entries(brMap)) {
        const counts = bCounts[id];
        if (!Array.isArray(counts)) continue;
        const hasUncovered = counts.some((c) => typeof c === "number" && c === 0);
        if (!hasUncovered) continue;
        const lineNo = br?.line ?? br?.loc?.start?.line;
        if (typeof lineNo === "number" && lineNo > 0) {
          mergeFileRecord(map, file, undefined, undefined, lineNo);
        }
      }
    }
  }

  return Ok({ format: "istanbul-json", files: finalizeRecords(map) });
}

interface PythonCoverageFile {
  readonly executed_lines?: readonly number[];
  readonly missing_lines?: readonly number[];
  readonly missing_branches?: readonly (readonly number[])[];
}

/**
 * Parse Python `coverage.py` JSON report (`coverage json` / `pytest --cov-report=json`).
 */
export function parsePythonCoverageJson(
  raw: string,
  workspaceRoot?: string,
): Result<string, ParsedCoverageReport> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return Err(`Invalid Python coverage JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.files)) {
    return Err("Python coverage JSON must contain a 'files' object");
  }

  const map = new Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>();
  for (const [rawFile, entryVal] of Object.entries(parsed.files)) {
    if (!isPlainObject(entryVal)) continue;
    const entry = entryVal as PythonCoverageFile;
    const file = normalizeCoveragePath(rawFile, workspaceRoot);
    if (Array.isArray(entry.executed_lines)) {
      for (const ln of entry.executed_lines) {
        if (typeof ln === "number") mergeFileRecord(map, file, ln, undefined, undefined);
      }
    }
    if (Array.isArray(entry.missing_lines)) {
      for (const ln of entry.missing_lines) {
        if (typeof ln === "number") mergeFileRecord(map, file, undefined, ln, undefined);
      }
    }
    if (Array.isArray(entry.missing_branches)) {
      for (const br of entry.missing_branches) {
        const fromLine = Array.isArray(br) ? br[0] : undefined;
        if (typeof fromLine === "number" && fromLine > 0) {
          mergeFileRecord(map, file, undefined, undefined, fromLine);
        }
      }
    }
  }

  return Ok({ format: "python-json", files: finalizeRecords(map) });
}

/**
 * Parse Go `go test -coverprofile=cover.out` format (`file.go:start.col,end.col numStmt count`).
 */
export function parseGoCoverProfile(
  raw: string,
  workspaceRoot?: string,
): Result<string, ParsedCoverageReport> {
  const map = new Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>();
  const lineRe = /^(.+?):(\d+)\.\d+,(\d+)\.\d+\s+\d+\s+(\d+)\s*$/;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("mode:")) continue;
    const m = lineRe.exec(trimmed);
    if (m === null) continue;
    const file = normalizeCoveragePath(m[1] ?? "", workspaceRoot);
    const startLine = Number.parseInt(m[2] ?? "", 10);
    const endLine = Number.parseInt(m[3] ?? "", 10);
    const count = Number.parseInt(m[4] ?? "", 10);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || !Number.isFinite(count)) continue;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (count > 0) {
        mergeFileRecord(map, file, ln, undefined, undefined);
      } else {
        mergeFileRecord(map, file, undefined, ln, undefined);
      }
    }
  }

  return Ok({ format: "go-cover", files: finalizeRecords(map) });
}

/**
 * Parse Cobertura / .NET XPlat / JaCoCo-converted / PHPUnit Clover XML coverage reports.
 */
export function parseCoberturaXmlCoverage(
  raw: string,
  workspaceRoot?: string,
): Result<string, ParsedCoverageReport> {
  const map = new Map<string, { covered: Set<number>; uncovered: Set<number>; uncoveredBranches: Set<number> }>();
  const fileOpenRe = /<(?:class|file)\b[^>]*\b(?:filename|name)="([^"]+)"[^>]*>/g;
  const lineTagRe = /<line\b([^>]+?)\/?>/g;
  const numRe = /\b(?:number|num)="(\d+)"/;
  const hitsRe = /\b(?:hits|count)="(\d+)"/;
  const condCovRe = /\bcondition-coverage="(\d+)%/;

  const fileMatches: Array<{ file: string; start: number }> = [];
  let fm: RegExpExecArray | null = fileOpenRe.exec(raw);
  while (fm !== null) {
    fileMatches.push({
      file: normalizeCoveragePath(fm[1] ?? "", workspaceRoot),
      start: fm.index + fm[0].length,
    });
    fm = fileOpenRe.exec(raw);
  }

  for (let i = 0; i < fileMatches.length; i += 1) {
    const cur = fileMatches[i];
    if (cur === undefined) continue;
    const nextStart = fileMatches[i + 1]?.start ?? raw.length;
    const slice = raw.slice(cur.start, nextStart);
    let lm: RegExpExecArray | null = lineTagRe.exec(slice);
    while (lm !== null) {
      const attrs = lm[1] ?? "";
      const nm = numRe.exec(attrs);
      const hm = hitsRe.exec(attrs);
      if (nm !== null && hm !== null) {
        const lineNo = Number.parseInt(nm[1] ?? "", 10);
        const hits = Number.parseInt(hm[1] ?? "", 10);
        if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
          if (hits > 0) {
            mergeFileRecord(map, cur.file, lineNo, undefined, undefined);
          } else {
            mergeFileRecord(map, cur.file, undefined, lineNo, undefined);
          }
          const cm = condCovRe.exec(attrs);
          if (cm !== null) {
            const pct = Number.parseInt(cm[1] ?? "", 10);
            if (Number.isFinite(pct) && pct < 100) {
              mergeFileRecord(map, cur.file, undefined, undefined, lineNo);
            }
          }
        }
      }
      lm = lineTagRe.exec(slice);
    }
    lineTagRe.lastIndex = 0;
  }

  return Ok({ format: "cobertura-xml", files: finalizeRecords(map) });
}

/**
 * Auto-detect and parse any supported polyglot coverage report artifact.
 */
export function parseCoverageArtifact(
  raw: string,
  workspaceRoot?: string,
  formatHint?: CoverageFormat,
): Result<string, ParsedCoverageReport> {
  if (formatHint === "lcov") return parseLcovCoverage(raw, workspaceRoot);
  if (formatHint === "istanbul-json") return parseIstanbulJsonCoverage(raw, workspaceRoot);
  if (formatHint === "python-json") return parsePythonCoverageJson(raw, workspaceRoot);
  if (formatHint === "cobertura-xml") return parseCoberturaXmlCoverage(raw, workspaceRoot);
  if (formatHint === "go-cover") return parseGoCoverProfile(raw, workspaceRoot);

  const trimmed = raw.trimStart();
  if (trimmed.startsWith("mode:")) {
    return parseGoCoverProfile(raw, workspaceRoot);
  }
  if (trimmed.startsWith("TN:") || trimmed.startsWith("SF:")) {
    return parseLcovCoverage(raw, workspaceRoot);
  }
  if (trimmed.startsWith("<")) {
    return parseCoberturaXmlCoverage(raw, workspaceRoot);
  }
  if (trimmed.startsWith("{")) {
    if (raw.includes('"executed_lines"') || raw.includes('"missing_lines"')) {
      return parsePythonCoverageJson(raw, workspaceRoot);
    }
    return parseIstanbulJsonCoverage(raw, workspaceRoot);
  }
  return Err("Unrecognized coverage artifact format");
}

/**
 * Parse `git diff -U0` unified diff into added/modified 1-based line numbers per relative file.
 */
export function parseGitDiffAddedLines(unifiedDiff: string): ReadonlyMap<string, ReadonlySet<number>> {
  const out = new Map<string, Set<number>>();
  let currentFile = "";
  const hunkRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim().replaceAll("\\", "/");
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    if (currentFile.length === 0) continue;
    const m = hunkRe.exec(line);
    if (m === null) continue;
    const start = Number.parseInt(m[1] ?? "", 10);
    const count = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
    if (!Number.isFinite(start) || !Number.isFinite(count) || count <= 0) continue;
    let set = out.get(currentFile);
    if (set === undefined) {
      set = new Set<number>();
      out.set(currentFile, set);
    }
    for (let ln = start; ln < start + count; ln += 1) {
      set.add(ln);
    }
  }

  return out;
}

export function compressLineRanges(lines: readonly number[]): readonly LineRange[] {
  if (lines.length === 0) return [];
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges: LineRange[] = [];
  let start = sorted[0] ?? 0;
  let end = start;
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i] ?? 0;
    if (cur <= end + 1) {
      end = cur;
    } else {
      ranges.push({ start, end });
      start = cur;
      end = cur;
    }
  }
  ranges.push({ start, end });
  return ranges;
}

function findMatchingCoverageRecord(
  diffFile: string,
  files: ReadonlyMap<string, FileCoverageRecord>,
): FileCoverageRecord | undefined {
  const exact = files.get(diffFile);
  if (exact !== undefined) return exact;
  // Suffix match for Go module-prefixed paths (e.g. github.com/org/repo/pkg/foo.go -> pkg/foo.go)
  // or subpackage-relative Jest/Cobertura paths.
  for (const [covFile, record] of files.entries()) {
    if (covFile.endsWith(`/${diffFile}`) || diffFile.endsWith(`/${covFile}`)) {
      return record;
    }
  }
  return undefined;
}

/**
 * Intersect `git diff` added/modified lines with runtime coverage to find unexecuted diff code.
 */
export function computeDiffCoverageGaps(
  diffAddedLines: ReadonlyMap<string, ReadonlySet<number>>,
  report: ParsedCoverageReport,
  options?: {
    readonly minUncoveredLines?: number;
    readonly ignoreFilePredicate?: (relPath: string) => boolean;
  },
): readonly DiffCoverageGap[] {
  const minUncovered = options?.minUncoveredLines ?? 1;
  const gaps: DiffCoverageGap[] = [];

  for (const [file, addedLines] of diffAddedLines.entries()) {
    if (options?.ignoreFilePredicate?.(file) === true) continue;
    const record = findMatchingCoverageRecord(file, report.files);
    if (record === undefined) continue;

    let diffCovered = 0;
    const uncovered: number[] = [];
    const uncoveredBranches: number[] = [];

    for (const ln of addedLines) {
      if (record.coveredLines.has(ln)) {
        diffCovered += 1;
      } else if (record.uncoveredLines.has(ln)) {
        uncovered.push(ln);
      }
      if (record.uncoveredBranchLines.has(ln)) {
        uncoveredBranches.push(ln);
      }
    }

    const totalInstrumented = diffCovered + uncovered.length;
    if (totalInstrumented === 0) continue;
    if (uncovered.length < minUncovered && uncoveredBranches.length === 0) continue;

    uncoveredBranches.sort((a, b) => a - b);
    gaps.push({
      file,
      diffCoveredLines: diffCovered,
      diffInstrumentedLines: totalInstrumented,
      diffCoveragePct: Math.round((diffCovered / totalInstrumented) * 100),
      uncoveredRanges: compressLineRanges(uncovered),
      uncoveredBranchLines: uncoveredBranches,
    });
  }

  gaps.sort((a, b) => a.diffCoveragePct - b.diffCoveragePct || a.file.localeCompare(b.file));
  return gaps;
}

function extractCleanTestSegment(rawCommand: string): string {
  // Remove trailing `; ...` clauses (e.g. `; echo "exit=$?"`) and output pipes (`| tail -20`, `| head -80`, `2>&1`)
  const beforeSemi = rawCommand.split(/\s*;\s*/)[0] ?? rawCommand;
  // If chained with `&&`, preserve leading `cd <dir> &&` plus the segment containing the test runner
  const andParts = beforeSemi.split(/\s*&&\s*/).map((s) => s.trim()).filter((s) => s.length > 0);
  const runnerRe =
    /\b(?:jest|vitest|bun\s+test|pytest|go\s+test|dotnet\s+test|cargo\s+llvm-cov|(?:yarn|pnpm|npm)\s+(?:run\s+)?test)\b/i;
  let cdSegment = "";
  let runnerSegment = "";
  for (const part of andParts) {
    if (cdSegment.length === 0 && /^cd\s+/.test(part)) {
      cdSegment = part;
      continue;
    }
    if (runnerRe.test(part)) {
      runnerSegment = part;
      break;
    }
  }
  if (runnerSegment.length === 0) return "";
  // Strip any shell pipe or fd redirection on the runner segment (e.g. `2>&1 | tail -25`)
  const strippedRunner = runnerSegment
    .split(/\s*\|\s*/)[0]!
    .replace(/\s*(?:\d?>&?\d+|>>?\s*\S+)\s*$/g, "")
    .trim();
  if (strippedRunner.length === 0) return "";
  return cdSegment.length > 0 ? `${cdSegment} && ${strippedRunner}` : strippedRunner;
}

function detectPackageJsonTestRunner(
  workspaceRoot: string | undefined,
  cdPrefix: string | undefined,
): "jest" | "vitest" | null {
  if (workspaceRoot === undefined || workspaceRoot.length === 0) return null;
  const dirs = cdPrefix !== undefined && cdPrefix.length > 0
    ? [join(workspaceRoot, cdPrefix), workspaceRoot]
    : [workspaceRoot];
  for (const dir of dirs) {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly scripts?: Readonly<Record<string, unknown>>;
      };
      const testScript = typeof parsed.scripts?.["test"] === "string" ? parsed.scripts["test"] : "";
      if (/\bkarma\b/i.test(testScript)) return null;
      if (/\bvitest\b/i.test(testScript)) return "vitest";
      if (/\bjest\b/i.test(testScript)) return "jest";
    } catch {
      // ignore invalid package.json
    }
  }
  return null;
}

/**
 * Rewrite an existing test command to emit a scoped coverage artifact in `reportDir`
 * without modifying any tracked repository configuration file.
 */
export function buildPolyglotCoverageCommand(
  baseCommand: string,
  changedProdFiles: readonly string[],
  reportDir: string = WINGBOX_COVERAGE_REL_DIR,
  workspaceRoot?: string,
): CoverageCommandPlan | null {
  const cleaned = extractCleanTestSegment(baseCommand.trim());
  if (cleaned.length === 0 || changedProdFiles.length === 0) return null;

  // Strip `--no-coverage` if the agent passed it when running Jest/Vitest
  const withoutNoCov = cleaned.replace(/\s+--no-coverage\b/g, "");
  const cdPrefixMatch = /^\s*cd\s+['"]?([^'"&;\s]+)['"]?\s*&&/.exec(withoutNoCov);
  let cdPrefix = cdPrefixMatch?.[1]?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (cdPrefix !== undefined && cdPrefix.length > 0) {
    if (isAbsolute(cdPrefix) && workspaceRoot !== undefined && workspaceRoot.length > 0) {
      const rel = relative(workspaceRoot, cdPrefix).replaceAll("\\", "/").replace(/\/+$/, "");
      cdPrefix = rel === "." || rel.startsWith("..") ? "" : rel;
    } else if (cdPrefix === ".") {
      cdPrefix = "";
    } else {
      cdPrefix = cdPrefix.replace(/^\.\//, "");
    }
  }
  const scopedChangedFiles = changedProdFiles.map((f) => {
    const clean = f.replaceAll("\\", "/").replace(/^\.\//, "");
    if (cdPrefix !== undefined && cdPrefix.length > 0 && clean.startsWith(`${cdPrefix}/`)) {
      return clean.slice(cdPrefix.length + 1);
    }
    return clean;
  });

  const pkgRunner =
    !/\b(?:jest|vitest|bun\s+test|pytest|go\s+test|dotnet\s+test|cargo\s+llvm-cov)\b/i.test(
      withoutNoCov,
    ) && /\b(?:yarn|pnpm|npm)\s+(?:run\s+)?test\b/i.test(withoutNoCov)
      ? detectPackageJsonTestRunner(workspaceRoot, cdPrefix)
      : null;

  const npmSep =
    pkgRunner !== null && /\bnpm\s+(?:run\s+)?test\b/i.test(withoutNoCov) && !/\s--\s/.test(withoutNoCov)
      ? " --"
      : "";

  if (/\bjest\b/i.test(withoutNoCov) || pkgRunner === "jest") {
    const collectArgs = scopedChangedFiles
      .slice(0, 6)
      .map((f) => `--collectCoverageFrom='${f}'`)
      .join(" ");
    return {
      runner: "jest",
      command: `${withoutNoCov}${npmSep} --coverage --coverageDirectory='${reportDir}' --coverageReporters=json ${collectArgs}`,
      format: "istanbul-json",
      reportRelativePath: `${reportDir}/coverage-final.json`,
    };
  }

  if (/\bvitest\b/i.test(withoutNoCov) || pkgRunner === "vitest") {
    return {
      runner: "vitest",
      command: `${withoutNoCov}${npmSep} --coverage --coverage.reporter=json --coverage.reportsDirectory='${reportDir}'`,
      format: "istanbul-json",
      reportRelativePath: `${reportDir}/coverage-final.json`,
    };
  }

  if (/\bbun\s+test\b/.test(withoutNoCov)) {
    return {
      runner: "bun",
      command: `${withoutNoCov} --coverage --coverage-reporter=lcov --coverage-dir='${reportDir}'`,
      format: "lcov",
      reportRelativePath: `${reportDir}/lcov.info`,
    };
  }

  if (/\bpytest\b/i.test(withoutNoCov)) {
    return {
      runner: "pytest",
      command: `${withoutNoCov} --cov=. --cov-report=json:'${reportDir}/coverage.json'`,
      format: "python-json",
      reportRelativePath: `${reportDir}/coverage.json`,
    };
  }

  if (/\bgo\s+test\b/.test(withoutNoCov)) {
    return {
      runner: "go",
      command: `${withoutNoCov} -coverprofile='${reportDir}/cover.out'`,
      format: "go-cover",
      reportRelativePath: `${reportDir}/cover.out`,
    };
  }

  if (/\bdotnet\s+test\b/.test(withoutNoCov)) {
    return {
      runner: "dotnet",
      command: `${withoutNoCov} --collect:"XPlat Code Coverage" --results-directory '${reportDir}'`,
      format: "cobertura-xml",
      reportRelativePath: `${reportDir}/coverage.cobertura.xml`,
    };
  }

  if (/\bcargo\s+llvm-cov\b/.test(withoutNoCov)) {
    return {
      runner: "cargo",
      command: `${withoutNoCov} --lcov --output-path '${reportDir}/lcov.info'`,
      format: "lcov",
      reportRelativePath: `${reportDir}/lcov.info`,
    };
  }

  return null;
}

function formatLineRanges(ranges: readonly LineRange[]): string {
  return ranges
    .slice(0, 4)
    .map((r) => (r.start === r.end ? `L${r.start}` : `L${r.start}-${r.end}`))
    .join(", ");
}

/**
 * Format concise `RCOV001` push-hint for uncovered diff lines/branches.
 */
export function formatDiffCoverageHint(gaps: readonly DiffCoverageGap[]): string {
  if (gaps.length === 0) return "";
  const lines: string[] = [];
  for (const gap of gaps.slice(0, 3)) {
    const rangeStr = formatLineRanges(gap.uncoveredRanges);
    const branchStr =
      gap.uncoveredBranchLines.length > 0
        ? `; partial branches at ${gap.uncoveredBranchLines
            .slice(0, 4)
            .map((l) => `L${l}`)
            .join(", ")}`
        : "";
    const firstLine = gap.uncoveredRanges[0]?.start ?? gap.uncoveredBranchLines[0];
    const target = firstLine !== undefined ? `${gap.file}:${firstLine}` : gap.file;
    const detail =
      `RCOV001 runtime diff coverage ${gap.diffCoveragePct}% ` +
      `(${gap.diffCoveredLines}/${gap.diffInstrumentedLines} edited lines hit` +
      `${rangeStr.length > 0 ? `; 0 hits on ${rangeStr}` : ""}${branchStr})`;
    lines.push(
      formatUnifiedHint({
        kind: "inspect",
        target,
        detail,
        action: `Add or run a test case that exercises ${rangeStr.length > 0 ? rangeStr : "the new branch"} in ${gap.file}.`,
      }),
    );
  }
  return lines.join("\n");
}
