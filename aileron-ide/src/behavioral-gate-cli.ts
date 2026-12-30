#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Standalone Local Pre-Write Behavioral Gate CLI (Cycle 21).
 *
 * Pure local, zero code execution, strictly read-only on target repositories.
 * Evaluates either a git diff (`--git-diff [baseRef]`) or a single proposed
 * file edit (`--file <rel> --after <tmpfile>`) via `evaluatePreWriteBehavioralGate`.
 *
 * Exit codes:
 *   0 - allow or warn
 *   2 - block (strict mode)
 *   1 - invalid CLI usage or I/O error
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
  type BehavioralGateDecision,
  type BehavioralGateMode,
  type PreWriteBehavioralGateResult,
} from "./behavioral-pre-write-gate.ts";
import type { V2GateStats } from "./behavior-ir-v2/index.ts";
import { Err, Ok, type Result } from "./result.ts";

export type ParsedBehavioralGateCliArgs =
  | { readonly kind: "help" }
  | {
      readonly kind: "git-diff";
      readonly root: string;
      readonly baseRef?: string;
      readonly mode: BehavioralGateMode;
      readonly json: boolean;
      readonly includeTests: boolean;
    }
  | {
      readonly kind: "single-file";
      readonly root: string;
      readonly file: string;
      readonly afterPath: string;
      readonly beforePath?: string;
      readonly mode: BehavioralGateMode;
      readonly json: boolean;
    };

export interface BehavioralGateCliReport {
  readonly zeroCodeExecution: true;
  readonly root: string;
  readonly mode: BehavioralGateMode;
  readonly overallDecision: BehavioralGateDecision;
  readonly exitCode: 0 | 2;
  readonly filesChecked: number;
  readonly blockedCount: number;
  readonly warnedCount: number;
  readonly allowedCount: number;
  readonly totalElapsedMs: number;
  readonly v2Stats?: V2GateStats;
  readonly results: readonly {
    readonly result: PreWriteBehavioralGateResult;
    readonly feedback: string;
  }[];
}

const SUPPORTED_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".py", ".go"]);

function isTestPath(relPath: string): boolean {
  const base = relPath.split("/").pop()?.toLowerCase() ?? "";
  return (
    base.endsWith(".test.ts") ||
    base.endsWith(".spec.ts") ||
    base.endsWith(".test.tsx") ||
    base.endsWith(".spec.tsx") ||
    base.endsWith(".test.js") ||
    base.endsWith(".spec.js") ||
    base.endsWith("_test.go") ||
    base.startsWith("test_")
  );
}

function isSupportedCodePath(relPath: string): boolean {
  return SUPPORTED_EXTS.has(extname(relPath).toLowerCase());
}

export function parseBehavioralGateCliArgs(
  argv: readonly string[],
  defaultRoot: string = process.cwd(),
): Result<string, ParsedBehavioralGateCliArgs> {
  let root = defaultRoot;
  let mode: BehavioralGateMode = "strict";
  let json = false;
  let includeTests = false;
  let isGitDiff = false;
  let baseRef: string | undefined;
  let file: string | undefined;
  let afterPath: string | undefined;
  let beforePath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return Ok({ kind: "help" });
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--include-tests") {
      includeTests = true;
      continue;
    }
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return Err("Missing directory after '--root'.");
      root = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      root = arg.slice("--root=".length);
      continue;
    }
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (next !== "strict" && next !== "advisory") {
        return Err("Parameter '--mode' must be 'strict' or 'advisory'.");
      }
      mode = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length);
      if (val !== "strict" && val !== "advisory") {
        return Err("Parameter '--mode=' must be 'strict' or 'advisory'.");
      }
      mode = val;
      continue;
    }
    if (arg === "--git-diff") {
      isGitDiff = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        baseRef = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--git-diff=")) {
      isGitDiff = true;
      const val = arg.slice("--git-diff=".length).trim();
      if (val.length > 0) baseRef = val;
      continue;
    }
    if (arg === "--file") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return Err("Missing relative path after '--file'.");
      file = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--file=")) {
      file = arg.slice("--file=".length);
      continue;
    }
    if (arg === "--after") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return Err("Missing path after '--after'.");
      afterPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--after=")) {
      afterPath = arg.slice("--after=".length);
      continue;
    }
    if (arg === "--before") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return Err("Missing path after '--before'.");
      beforePath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--before=")) {
      beforePath = arg.slice("--before=".length);
      continue;
    }
    return Err(`Unknown argument: '${arg}'. Run with --help for usage.`);
  }

  const resolvedRoot = resolve(root);
  if (isGitDiff && file !== undefined) {
    return Err("Specify either '--git-diff' or '--file/--after', not both.");
  }
  if (isGitDiff) {
    return Ok({
      kind: "git-diff",
      root: resolvedRoot,
      ...(baseRef !== undefined ? { baseRef } : {}),
      mode,
      json,
      includeTests,
    });
  }
  if (file !== undefined) {
    if (afterPath === undefined) {
      return Err("Single-file mode requires '--after <tmpfile>'.");
    }
    return Ok({
      kind: "single-file",
      root: resolvedRoot,
      file,
      afterPath: resolve(afterPath),
      ...(beforePath !== undefined ? { beforePath: resolve(beforePath) } : {}),
      mode,
      json,
    });
  }
  return Err("Specify '--git-diff [baseRef]' or '--file <rel> --after <tmpfile>'. Run with --help for usage.");
}

function runGit(root: string, gitArgs: readonly string[]): Result<string, string> {
  const proc = spawnSync("git", ["-C", root, ...gitArgs], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (proc.error) {
    return Err(`git failed to launch: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    return Err(proc.stderr.trim() || `git exited ${proc.status}`);
  }
  return Ok(proc.stdout);
}

function gitShowSafe(root: string, ref: string, relFile: string): string {
  const res = runGit(root, ["show", `${ref}:${relFile}`]);
  return res.tag === "Ok" ? res.value : "";
}

interface GitEditEntry {
  readonly file: string;
  readonly contentBefore: string;
  readonly contentAfter: string;
}

function collectGitDiffEdits(
  root: string,
  baseRef: string | undefined,
  includeTests: boolean,
): Result<string, readonly GitEditEntry[]> {
  const edits: GitEditEntry[] = [];
  if (baseRef !== undefined) {
    const diffRes = runGit(root, ["diff", "--name-status", baseRef, "HEAD"]);
    if (diffRes.tag === "Err") return diffRes;
    for (const rawLine of diffRes.value.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      if (status.startsWith("D")) continue;
      const file = (status.startsWith("R") ? parts[2] : parts[1]) ?? "";
      const norm = file.replace(/\\/g, "/");
      if (!norm || !isSupportedCodePath(norm)) continue;
      if (!includeTests && isTestPath(norm)) continue;
      const oldPath = (status.startsWith("R") ? parts[1] : norm) ?? norm;
      const contentBefore = status.startsWith("A") ? "" : gitShowSafe(root, baseRef, oldPath);
      const contentAfter = gitShowSafe(root, "HEAD", norm);
      edits.push({ file: norm, contentBefore, contentAfter });
    }
    return Ok(edits);
  }

  // Working-tree staged + unstaged + untracked changes against HEAD
  const statusRes = runGit(root, ["status", "--porcelain"]);
  if (statusRes.tag === "Err") return statusRes;
  const seen = new Set<string>();
  for (const rawLine of statusRes.value.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    if (xy.includes("D")) continue;
    const pathPart = rawLine.slice(3).trim();
    const arrowIdx = pathPart.indexOf(" -> ");
    const file = (arrowIdx >= 0 ? pathPart.slice(arrowIdx + 4) : pathPart).replace(/\\/g, "/");
    if (!file || seen.has(file) || !isSupportedCodePath(file)) continue;
    if (!includeTests && isTestPath(file)) continue;
    seen.add(file);
    const absAfter = resolve(root, file);
    if (!existsSync(absAfter)) continue;
    const contentBefore = xy === "??" ? "" : gitShowSafe(root, "HEAD", file);
    const contentAfter = readFileSync(absAfter, "utf8");
    edits.push({ file, contentBefore, contentAfter });
  }
  return Ok(edits);
}

export function runBehavioralGateCli(
  parsed: Exclude<ParsedBehavioralGateCliArgs, { readonly kind: "help" }>,
): Result<string, BehavioralGateCliReport> {
  const t0 = performance.now();
  if (!existsSync(parsed.root)) {
    return Err(`Workspace root not found: ${parsed.root}`);
  }

  const results: Array<{
    readonly result: PreWriteBehavioralGateResult;
    readonly feedback: string;
  }> = [];

  if (parsed.kind === "single-file") {
    if (!existsSync(parsed.afterPath)) {
      return Err(`After file not found: ${parsed.afterPath}`);
    }
    const relFile = isAbsolute(parsed.file)
      ? relative(parsed.root, parsed.file).replace(/\\/g, "/")
      : parsed.file.replace(/\\/g, "/").replace(/^\.\//, "");
    const absExisting = resolve(parsed.root, relFile);
    let contentBefore = "";
    if (parsed.beforePath !== undefined) {
      if (!existsSync(parsed.beforePath)) {
        return Err(`Before file not found: ${parsed.beforePath}`);
      }
      contentBefore = readFileSync(parsed.beforePath, "utf8");
    } else if (existsSync(absExisting)) {
      contentBefore = readFileSync(absExisting, "utf8");
    }
    const contentAfter = readFileSync(parsed.afterPath, "utf8");
    const res = evaluatePreWriteBehavioralGate({
      workspaceRoot: parsed.root,
      editedFile: relFile,
      contentBefore,
      contentAfter,
      mode: parsed.mode,
    });
    results.push({ result: res, feedback: formatBehavioralGateFeedback(res) });
  } else {
    const editsRes = collectGitDiffEdits(parsed.root, parsed.baseRef, parsed.includeTests);
    if (editsRes.tag === "Err") return editsRes;
    for (const edit of editsRes.value) {
      const res = evaluatePreWriteBehavioralGate({
        workspaceRoot: parsed.root,
        editedFile: edit.file,
        contentBefore: edit.contentBefore,
        contentAfter: edit.contentAfter,
        mode: parsed.mode,
      });
      results.push({ result: res, feedback: formatBehavioralGateFeedback(res) });
    }
  }

  let blockedCount = 0;
  let warnedCount = 0;
  let allowedCount = 0;
  let hasV2Stats = false;
  let v2ProcsChecked = 0;
  let v2FastPathHits = 0;
  let v2PurePredicatesCleared = 0;
  let v2WrapperMigrationsCleared = 0;
  let v2Divergences = 0;
  let v2NewConcurrencyRaces = 0;
  let v2NewChaosFindings = 0;
  let v2ProdDriftFindings = 0;
  let v2ElapsedMs = 0;

  for (const item of results) {
    if (item.result.decision === "block") blockedCount += 1;
    else if (item.result.decision === "warn") warnedCount += 1;
    else allowedCount += 1;
    const vs = item.result.v2Stats;
    if (vs) {
      hasV2Stats = true;
      v2ProcsChecked += vs.procsChecked;
      v2FastPathHits += vs.fastPathHits;
      v2PurePredicatesCleared += vs.purePredicatesCleared;
      v2WrapperMigrationsCleared += vs.wrapperMigrationsCleared;
      v2Divergences += vs.v2Divergences;
      v2NewConcurrencyRaces += vs.newConcurrencyRaces;
      v2NewChaosFindings += vs.newChaosFindings;
      v2ProdDriftFindings += vs.prodDriftFindings;
      v2ElapsedMs += vs.elapsedMs;
    }
  }

  const aggregatedV2Stats: V2GateStats | undefined = hasV2Stats
    ? {
        procsChecked: v2ProcsChecked,
        fastPathHits: v2FastPathHits,
        purePredicatesCleared: v2PurePredicatesCleared,
        wrapperMigrationsCleared: v2WrapperMigrationsCleared,
        v2Divergences: v2Divergences,
        newConcurrencyRaces: v2NewConcurrencyRaces,
        newChaosFindings: v2NewChaosFindings,
        prodDriftFindings: v2ProdDriftFindings,
        elapsedMs: Number(v2ElapsedMs.toFixed(2)),
      }
    : undefined;

  const overallDecision: BehavioralGateDecision =
    blockedCount > 0 ? "block" : warnedCount > 0 ? "warn" : "allow";
  const exitCode: 0 | 2 = blockedCount > 0 ? 2 : 0;

  return Ok({
    zeroCodeExecution: true,
    root: parsed.root,
    mode: parsed.mode,
    overallDecision,
    exitCode,
    filesChecked: results.length,
    blockedCount,
    warnedCount,
    allowedCount,
    totalElapsedMs: Number((performance.now() - t0).toFixed(1)),
    ...(aggregatedV2Stats !== undefined ? { v2Stats: aggregatedV2Stats } : {}),
    results,
  });
}

export function formatBehavioralGateCliReport(report: BehavioralGateCliReport): string {
  const v2Suffix = report.v2Stats
    ? ` [v2: ${report.v2Stats.procsChecked} proc(s), ${report.v2Stats.fastPathHits} fast-path, ${report.v2Stats.purePredicatesCleared} pred-ok, ${report.v2Stats.wrapperMigrationsCleared} io-ok, ${report.v2Stats.v2Divergences} div, ${report.v2Stats.newConcurrencyRaces} race, ${report.v2Stats.newChaosFindings} chaos, drift=${report.v2Stats.prodDriftFindings}, ${report.v2Stats.elapsedMs}ms]`
    : "";
  const header = `[behavioral-gate] ${report.overallDecision.toUpperCase()} (${report.filesChecked} file(s): ${report.blockedCount} block, ${report.warnedCount} warn, ${report.allowedCount} allow; ${report.totalElapsedMs}ms)${v2Suffix}`;
  const parts: string[] = [header];
  for (const item of report.results) {
    if (item.feedback.length > 0) {
      parts.push(item.feedback);
    }
  }
  return parts.join("\n");
}

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  bun run src/behavioral-gate-cli.ts --root <repo> --git-diff [baseRef] [--mode strict|advisory] [--include-tests] [--json]",
      "  bun run src/behavioral-gate-cli.ts --root <repo> --file <rel> --after <tmpfile> [--before <tmpfile>] [--mode strict|advisory] [--json]",
      "",
      "Exit codes: 0 = allow/warn, 2 = strict block, 1 = error",
      "",
    ].join("\n"),
  );
}

function main(): void {
  const parsedRes = parseBehavioralGateCliArgs(process.argv.slice(2), process.cwd());
  if (parsedRes.tag === "Err") {
    process.stderr.write(`[behavioral-gate] ${parsedRes.error}\n`);
    printUsage();
    process.exitCode = 1;
    return;
  }
  if (parsedRes.value.kind === "help") {
    printUsage();
    return;
  }
  const runRes = runBehavioralGateCli(parsedRes.value);
  if (runRes.tag === "Err") {
    process.stderr.write(`[behavioral-gate] ${runRes.error}\n`);
    process.exitCode = 1;
    return;
  }
  const report = runRes.value;
  if (parsedRes.value.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    process.stdout.write(`${formatBehavioralGateCliReport(report)}\n`);
  }
  process.exitCode = report.exitCode;
}

if (import.meta.main) {
  main();
}
