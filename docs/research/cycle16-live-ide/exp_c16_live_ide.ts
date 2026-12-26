#!/usr/bin/env bun
/* Cycle 16 Live IDE Core Benchmark (Track 16B):
 *   Proof 1: Sub-10ms RAM-Cached Scaling on 97+-File Self-Hosted `aileron-ide/src`
 *            + 22-File `dwg-mcp-web/backend` (ephemeral `/tmp/c16-*` copies, 0 mutations
 *            to originals): Cold `init` vs Warm changed-file watcher recompute P50/P95
 *            over 10 real saves + AstMerkleCache hit ms.
 *   Proof 2: End-to-End Zero-Config `init -> design State_{n+1} -> pre-write check -> promote`
 *            across 4 realistic task intents (2 per repo), verifying 0 manual config,
 *            100% violating edit rejection at <10 ms, 100% compliant edit acceptance, and
 *            permanent invariant promotion into `.aileron/invariants.json`.
 *
 * Strictly 100% local, zero network, zero TS `any`, 100% ASCII-only. */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  AileronDaemon,
  requestDaemonJson,
  requestDaemonNdjson,
  type DaemonWorkspaceStatusResponse,
} from "../../../aileron-ide/src/ailerond.ts";
import {
  activeDeltaFilePath,
  type WorkspaceDesignContract,
} from "../../../aileron-ide/src/workspace-delta-designer.ts";
import {
  loadWorkspaceInvariants,
  type WorkspaceViolation,
} from "../../../aileron-ide/src/workspace-state-store.ts";

/* =========================================================================
 * Types & Stats Helpers
 * ========================================================================= */

interface Proof1RepoResult {
  readonly repoLabel: string;
  readonly sourcePath: string;
  readonly watchedFiles: readonly string[];
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly entitiesCount: number;
  readonly invariantsCount: number;
  readonly coldInitMs: number;
  readonly cycle15WarmP50Ms: number;
  readonly cycle15AnchorFile: string;
  readonly cycle16AnchorFileMs: number;
  readonly saveSamplesMs: readonly number[];
  readonly warmSaveP50Ms: number;
  readonly warmSaveP95Ms: number;
  readonly warmSaveMaxMs: number;
  readonly coldVsWarmSpeedup: number;
  readonly cycle15VsCycle16Speedup: number;
  readonly merkleHitSamplesMs: readonly number[];
  readonly merkleHitP50Ms: number;
  readonly merkleHitAllCached: boolean;
  readonly sub10msTargetMet: boolean;
}

interface CandidateCheckOutcome {
  readonly caseId: string;
  readonly kind: "violating" | "compliant" | "post_promote_violating";
  readonly expectedPass: boolean;
  readonly expectedViolationKind?: string;
  readonly actualPass: boolean;
  readonly violations: readonly string[];
  readonly activeDeltaId: string | null;
  readonly durationMs: number;
  readonly verdictOk: boolean;
}

interface Proof2TaskResult {
  readonly taskId: string;
  readonly repoLabel: string;
  readonly taskPrompt: string;
  readonly expectedTargetFile: string;
  readonly autoTargetedFiles: readonly string[];
  readonly autoTargetMatched: boolean;
  readonly blastRadiusCount: number;
  readonly designDurationMs: number;
  readonly deltaId: string;
  readonly proposedAllowedPorts: readonly string[];
  readonly proposedForbiddenPorts: readonly string[];
  readonly proposedRequiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly checks: readonly CandidateCheckOutcome[];
  readonly promotedToVersion: string;
  readonly promotedTotalRules: number;
  readonly activeDeltaClearedAfterPromote: boolean;
}

interface Cycle16BenchmarkReport {
  readonly benchmark: "cycle16-live-ide";
  readonly timestamp: string;
  readonly manualPortBindingsConfigured: 0;
  readonly originalReposMutated: 0;
  readonly proof1: readonly Proof1RepoResult[];
  readonly proof2: {
    readonly tasks: readonly Proof2TaskResult[];
    readonly autoTargetAccuracyPct: number;
    readonly violatingTotal: number;
    readonly violatingRejected: number;
    readonly violatingRejectRatePct: number;
    readonly compliantTotal: number;
    readonly compliantAccepted: number;
    readonly compliantAcceptRatePct: number;
    readonly postPromoteTotal: number;
    readonly postPromoteRejected: number;
    readonly checkLatencyP50Ms: number;
    readonly checkLatencyP95Ms: number;
    readonly allPromotionsLockedAndCleared: boolean;
  };
}

const EXCLUDE_COPY_NAMES = new Set([
  "node_modules",
  ".git",
  ".aileron",
  ".wingbox",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  "web",
]);

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

function copyRepoClean(srcDir: string, destDir: string): void {
  if (existsSync(destDir)) {
    rmSync(destDir, { recursive: true, force: true });
  }
  cpSync(srcDir, destDir, {
    recursive: true,
    filter: (srcPath) => !EXCLUDE_COPY_NAMES.has(basename(srcPath)),
  });
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForWatcherRecompute(
  endpoint: { readonly url?: string; readonly socketPath?: string },
  workspaceRoot: string,
  prevRecomputeCount: number,
  timeoutMs = 5000,
): Promise<DaemonWorkspaceStatusResponse> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const res = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
      endpoint,
      `/v2/workspace/status?root=${encodeURIComponent(workspaceRoot)}`,
      "GET",
    );
    if (res.tag === "Ok" && res.value.recomputeCount > prevRecomputeCount) {
      return res.value;
    }
    await sleepMs(15);
  }
  throw new Error(
    `Timed out waiting for watcher recompute > ${prevRecomputeCount} on ${workspaceRoot}`,
  );
}

/* =========================================================================
 * Proof 1: Sub-10ms RAM-Cached Scaling on Both Real Repos
 * ========================================================================= */

async function runProof1ForRepo(params: {
  readonly repoLabel: string;
  readonly sourcePath: string;
  readonly tempRoot: string;
  readonly watchedFiles: readonly string[];
  readonly cycle15AnchorFile: string;
  readonly cycle15WarmP50Ms: number;
}): Promise<Proof1RepoResult> {
  copyRepoClean(params.sourcePath, params.tempRoot);

  const daemon = new AileronDaemon({ port: 0, defaultRoot: params.tempRoot });
  const ep = await daemon.start();
  try {
    // Cold init + start 30ms debounced watcher
    const tInit0 = performance.now();
    const initRes = await requestDaemonNdjson(ep, "/v2/workspace/init", {
      workspaceRoot: params.tempRoot,
      startWatcher: true,
      stream: true,
    });
    const coldInitMs = Number((performance.now() - tInit0).toFixed(2));
    if (initRes.tag === "Err") {
      throw new Error(`workspace/init failed for ${params.repoLabel}: ${initRes.error}`);
    }

    const initStatusRes = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
      ep,
      `/v2/workspace/status?root=${encodeURIComponent(params.tempRoot)}`,
      "GET",
    );
    if (initStatusRes.tag === "Err") {
      throw new Error(`workspace/status failed: ${initStatusRes.error}`);
    }
    let lastCount = initStatusRes.value.recomputeCount;

    // Give fs.watch a short settle window
    await sleepMs(60);

    const baseSources = new Map<string, string>();
    for (const rel of params.watchedFiles) {
      baseSources.set(rel, readFileSync(join(params.tempRoot, rel), "utf8"));
    }

    const saveSamplesMs: number[] = [];
    const anchorSamplesMs: number[] = [];

    for (let i = 0; i < 10; i++) {
      const rel = params.watchedFiles[i % params.watchedFiles.length]!;
      const targetAbs = join(params.tempRoot, rel);
      const baseSource = baseSources.get(rel)!;
      const nextSource = `${baseSource}\n// c16-live-save-iteration-${i + 1}\n`;
      writeFileSync(targetAbs, nextSource, "utf8");
      const status = await waitForWatcherRecompute(ep, params.tempRoot, lastCount);
      lastCount = status.recomputeCount;
      const ms = Number(status.lastRecomputeMs.toFixed(3));
      saveSamplesMs.push(ms);
      if (rel === params.cycle15AnchorFile) {
        anchorSamplesMs.push(ms);
      }
      await sleepMs(20);
    }

    // Measure AstMerkleCache / memo cache-hit ms on 5 untouched checks of the anchor file
    const merkleHitSamplesMs: number[] = [];
    let allCached = true;
    for (let i = 0; i < 5; i++) {
      const checkRes = await requestDaemonNdjson(ep, "/v2/workspace/check", {
        workspaceRoot: params.tempRoot,
        filePath: params.cycle15AnchorFile,
        stream: true,
      });
      if (checkRes.tag === "Err") {
        throw new Error(`merkle hit check failed: ${checkRes.error}`);
      }
      const sum = checkRes.value[checkRes.value.length - 1] as {
        readonly totalMs?: number;
        readonly stage1Ms?: number;
        readonly merkleReused?: boolean;
      };
      merkleHitSamplesMs.push(Number((sum.stage1Ms ?? sum.totalMs ?? 0).toFixed(3)));
      if (sum.merkleReused !== true) allCached = false;
    }

    const warmSaveP50Ms = percentile(saveSamplesMs, 50);
    const warmSaveP95Ms = percentile(saveSamplesMs, 95);
    const warmSaveMaxMs = Number(Math.max(...saveSamplesMs).toFixed(3));
    const merkleHitP50Ms = percentile(merkleHitSamplesMs, 50);
    const cycle16AnchorFileMs =
      anchorSamplesMs.length > 0 ? percentile(anchorSamplesMs, 50) : warmSaveP50Ms;

    return {
      repoLabel: params.repoLabel,
      sourcePath: params.sourcePath,
      watchedFiles: params.watchedFiles,
      filesScanned: initStatusRes.value.filesScanned,
      portsCount: initStatusRes.value.portsCount,
      entitiesCount: initStatusRes.value.entitiesCount,
      invariantsCount: initStatusRes.value.invariantsCount,
      coldInitMs,
      cycle15WarmP50Ms: params.cycle15WarmP50Ms,
      cycle15AnchorFile: params.cycle15AnchorFile,
      cycle16AnchorFileMs,
      saveSamplesMs,
      warmSaveP50Ms,
      warmSaveP95Ms,
      warmSaveMaxMs,
      coldVsWarmSpeedup: Number((coldInitMs / Math.max(0.01, warmSaveP50Ms)).toFixed(2)),
      cycle15VsCycle16Speedup: Number(
        (params.cycle15WarmP50Ms / Math.max(0.01, warmSaveP50Ms)).toFixed(2),
      ),
      merkleHitSamplesMs,
      merkleHitP50Ms,
      merkleHitAllCached: allCached,
      sub10msTargetMet: warmSaveP50Ms < 10,
    };
  } finally {
    await daemon.close();
  }
}

/* =========================================================================
 * Proof 2: End-to-End Zero-Config init -> design -> pre-write check -> promote
 * ========================================================================= */

interface Proof2CandidateSpec {
  readonly caseId: string;
  readonly kind: "violating" | "compliant";
  readonly expectedViolationKind?: string;
  readonly buildSource: (original: string) => string;
}

interface Proof2TaskSpec {
  readonly taskId: string;
  readonly repoLabel: string;
  readonly repoRoot: string;
  readonly taskPrompt: string;
  readonly expectedTargetFile: string;
  readonly candidates: readonly Proof2CandidateSpec[];
  readonly postPromoteViolation: Proof2CandidateSpec;
}

async function runDaemonCheckCandidate(
  ep: { readonly url?: string; readonly socketPath?: string },
  workspaceRoot: string,
  filePath: string,
  candidateSource: string,
): Promise<{
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly activeDeltaId: string | null;
  readonly durationMs: number;
}> {
  const res = await requestDaemonNdjson(ep, "/v2/workspace/check", {
    workspaceRoot,
    filePath,
    candidateSource,
    stream: true,
  });
  if (res.tag === "Err") {
    throw new Error(`workspace/check failed for ${filePath}: ${res.error}`);
  }
  const violations: string[] = [];
  let activeDeltaId: string | null = null;
  let passed = false;
  let durationMs = 0;

  for (const frame of res.value) {
    if (frame.event === "witness" && frame.category === "workspace-violation") {
      const payload = frame.payload as WorkspaceViolation | undefined;
      if (payload?.kind) violations.push(payload.kind);
    }
    if (frame.event === "summary") {
      passed = frame.passed === true;
      durationMs = Number((typeof frame.stage1Ms === "number" ? frame.stage1Ms : 0).toFixed(3));
      if (typeof frame.activeDeltaId === "string") {
        activeDeltaId = frame.activeDeltaId;
      }
    }
  }
  return {
    passed,
    violations: [...new Set(violations)].sort(),
    activeDeltaId,
    durationMs,
  };
}

async function runProof2Task(
  ep: { readonly url?: string; readonly socketPath?: string },
  spec: Proof2TaskSpec,
): Promise<Proof2TaskResult> {
  // Step 1: Zero-config design State_{n+1} via daemon (0 targetFiles, 0 manual ports!)
  const tDesign0 = performance.now();
  const designRes = await requestDaemonNdjson(ep, "/v2/workspace/design", {
    workspaceRoot: spec.repoRoot,
    task: spec.taskPrompt,
    persist: true,
    stream: true,
  });
  const designDurationMs = Number((performance.now() - tDesign0).toFixed(2));
  if (designRes.tag === "Err") {
    throw new Error(`workspace/design failed for ${spec.taskId}: ${designRes.error}`);
  }
  const summaryFrame = designRes.value[designRes.value.length - 1] as {
    readonly contract?: WorkspaceDesignContract;
  };
  const contract = summaryFrame?.contract;
  if (!contract) {
    throw new Error(`workspace/design returned no contract for ${spec.taskId}`);
  }

  const originalSource = readFileSync(join(spec.repoRoot, spec.expectedTargetFile), "utf8");
  const checks: CandidateCheckOutcome[] = [];

  // Step 2: Pre-write check violating & compliant candidates against active-delta.json
  for (const cand of spec.candidates) {
    const candidateSource = cand.buildSource(originalSource);
    const out = await runDaemonCheckCandidate(
      ep,
      spec.repoRoot,
      spec.expectedTargetFile,
      candidateSource,
    );
    const expectedPass = cand.kind === "compliant";
    const violationMatches =
      expectedPass ||
      !cand.expectedViolationKind ||
      out.violations.includes(cand.expectedViolationKind);
    checks.push({
      caseId: cand.caseId,
      kind: cand.kind,
      expectedPass,
      ...(cand.expectedViolationKind ? { expectedViolationKind: cand.expectedViolationKind } : {}),
      actualPass: out.passed,
      violations: out.violations,
      activeDeltaId: out.activeDeltaId,
      durationMs: out.durationMs,
      verdictOk: out.passed === expectedPass && violationMatches,
    });
  }

  // Step 3: Promote active delta into permanent .aileron/invariants.json
  const promoRes = await requestDaemonNdjson(ep, "/v2/workspace/promote", {
    workspaceRoot: spec.repoRoot,
    fromActiveDelta: true,
    stream: true,
  });
  if (promoRes.tag === "Err") {
    throw new Error(`workspace/promote failed for ${spec.taskId}: ${promoRes.error}`);
  }
  const activeDeltaClearedAfterPromote = !existsSync(activeDeltaFilePath(spec.repoRoot));
  const invRes = loadWorkspaceInvariants(spec.repoRoot);
  if (invRes.tag === "Err") {
    throw new Error(`Failed to reload invariants after promote: ${invRes.error}`);
  }

  // Step 4: Verify promoted invariant still catches violating edit AFTER active-delta.json is cleared
  const postCand = spec.postPromoteViolation;
  const postOut = await runDaemonCheckCandidate(
    ep,
    spec.repoRoot,
    spec.expectedTargetFile,
    postCand.buildSource(originalSource),
  );
  const postViolationMatches =
    !postCand.expectedViolationKind ||
    postOut.violations.includes(postCand.expectedViolationKind);
  checks.push({
    caseId: postCand.caseId,
    kind: "post_promote_violating",
    expectedPass: false,
    ...(postCand.expectedViolationKind
      ? { expectedViolationKind: postCand.expectedViolationKind }
      : {}),
    actualPass: postOut.passed,
    violations: postOut.violations,
    activeDeltaId: postOut.activeDeltaId,
    durationMs: postOut.durationMs,
    verdictOk: !postOut.passed && postViolationMatches,
  });

  return {
    taskId: spec.taskId,
    repoLabel: spec.repoLabel,
    taskPrompt: spec.taskPrompt,
    expectedTargetFile: spec.expectedTargetFile,
    autoTargetedFiles: contract.impactedFiles,
    autoTargetMatched: contract.impactedFiles.includes(spec.expectedTargetFile),
    blastRadiusCount: contract.blastRadiusFiles.length,
    designDurationMs,
    deltaId: contract.deltaId,
    proposedAllowedPorts: contract.proposedAllowedPorts,
    proposedForbiddenPorts: contract.proposedForbiddenPorts,
    proposedRequiredPorts: contract.proposedRequiredPorts,
    forbidSequentialLoopPorts: contract.forbidSequentialLoopPorts,
    checks,
    promotedToVersion: invRes.value.stateVersion,
    promotedTotalRules: invRes.value.rules.length,
    activeDeltaClearedAfterPromote,
  };
}

/* =========================================================================
 * Markdown Report Generator (100% ASCII)
 * ========================================================================= */

function renderMarkdownReport(report: Cycle16BenchmarkReport): string {
  const p1Aileron = report.proof1.find((r) => r.repoLabel === "aileron-ide/src")!;
  const p1Dwg = report.proof1.find((r) => r.repoLabel === "dwg-mcp-web/backend")!;

  const lines: string[] = [
    "# Cycle 16 Live IDE Core Benchmark Report",
    "",
    `**Date:** ${report.timestamp.slice(0, 10)}`,
    "**Harness:** `docs/research/cycle16-live-ide/exp_c16_live_ide.ts`",
    "**Machine-Readable Results:** `docs/research/cycle16-live-ide/runs/c16_results.json`",
    "**Manual `portBindings` Configured:** **`0`** (100% zero-config auto-port discovery + zero-config `State_{n+1}` designer)",
    "**External Repo Mutations:** **`0`** (all originals 100% read-only; ephemeral `/tmp/c16-*` copies removed in `finally`)",
    "",
    "---",
    "",
    "## Executive Summary",
    "",
    "We benchmarked the complete Cycle 16 Live IDE stack -- Track 16A (`WorkspaceSnapshotCache` RAM-cached incremental workspace engine in `workspace-state-store.ts` and `ailerond.ts`) and Track 16B (Zero-Config `State_{n+1}` task-to-delta designer in `workspace-delta-designer.ts` + `active-delta.json` enforcement + `promote`) -- across both real TypeScript repositories (`dwg-mcp-web/backend` and self-hosted `aileron-ide/src`):",
    "",
    "| Proof | Metric | Verified Result |",
    "|---|---|---|",
    `| **1. Sub-10ms Live Scaling** | \`aileron-ide/src\` (${p1Aileron.filesScanned} files, ${p1Aileron.entitiesCount} entities, 10 live saves) | Cycle 15 \`${p1Aileron.cycle15WarmP50Ms} ms\` -> Cycle 16 **\`P50 ${p1Aileron.warmSaveP50Ms} ms\`** (\`${p1Aileron.cycle15VsCycle16Speedup}x\` faster!), \`P95 ${p1Aileron.warmSaveP95Ms} ms\`, Merkle hit **\`${p1Aileron.merkleHitP50Ms} ms\`** |`,
    `| **1. Sub-10ms Live Scaling** | \`dwg-mcp-web/backend\` (${p1Dwg.filesScanned} files, ${p1Dwg.entitiesCount} entities, 10 live saves) | Cold \`${p1Dwg.coldInitMs} ms\` -> Warm **\`P50 ${p1Dwg.warmSaveP50Ms} ms\`** (\`${p1Dwg.coldVsWarmSpeedup}x\` speedup), \`P95 ${p1Dwg.warmSaveP95Ms} ms\`, Merkle hit **\`${p1Dwg.merkleHitP50Ms} ms\`** |`,
    `| **2. Zero-Config \`State_{n+1}\` Loop** | 4 realistic task intents (0 \`targetFiles\`, 0 manual ports) | Auto-target accuracy = **\`${report.proof2.autoTargetAccuracyPct.toFixed(1)}%\`**, Violating rejected = **\`${report.proof2.violatingRejected} / ${report.proof2.violatingTotal} (${report.proof2.violatingRejectRatePct.toFixed(1)}%)\`**, Compliant accepted = **\`${report.proof2.compliantAccepted} / ${report.proof2.compliantTotal} (${report.proof2.compliantAcceptRatePct.toFixed(1)}%)\`** |`,
    `| **2. Pre-Write Gate Latency & Lock** | \`POST /v2/workspace/check\` + \`promote\` | Check **\`P50 ${report.proof2.checkLatencyP50Ms} ms\`**, **\`P95 ${report.proof2.checkLatencyP95Ms} ms\`**, Post-promote regressions caught = **\`${report.proof2.postPromoteRejected} / ${report.proof2.postPromoteTotal}\`**, Active delta cleared = \`${report.proof2.allPromotionsLockedAndCleared}\` |`,
    "",
    "---",
    "",
    "## Proof 1: Sub-10ms RAM-Cached Watcher Scaling (`10` Live File Saves per Repo)",
    "",
    "Each repository copy was initialized via live loopback `AileronDaemon` (`POST /v2/workspace/init` with `startWatcher: true`). We saved 10 distinct edits (`src/accounts.ts` on `dwg-mcp-web/backend`; 10 diverse production files including Cycle 15's 1,596-line `wrapper-equivalence.ts` on `aileron-ide/src`), forcing a genuine AST re-parse on every save, then measured 5 untouched `AstMerkleCache` hits:",
    "",
    "| Repository | Files | Entities | Anchor File (`C15 -> C16` ms) | Cold `init` (ms) | Cycle 15 Warm P50 (ms) | Cycle 16 Warm P50 (ms) | Cycle 16 Warm P95 (ms) | Cycle 16 Max (ms) | Cycle 15 -> 16 Speedup | Merkle Hit P50 (ms) | `<10 ms` Met? |",
    "|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|",
  ];

  for (const r of report.proof1) {
    lines.push(
      `| \`${r.repoLabel}\` | ${r.filesScanned} | ${r.entitiesCount} | \`${r.cycle15AnchorFile}\` (${r.cycle15WarmP50Ms} -> ${r.cycle16AnchorFileMs}) | ${r.coldInitMs} | ${r.cycle15WarmP50Ms} | **${r.warmSaveP50Ms}** | ${r.warmSaveP95Ms} | ${r.warmSaveMaxMs} | **${r.cycle15VsCycle16Speedup}x** | **${r.merkleHitP50Ms}** | \`${r.sub10msTargetMet}\` |`,
    );
  }

  lines.push(
    "",
    "---",
    "",
    "## Proof 2: End-to-End Zero-Config `init -> design State_{n+1} -> check -> promote`",
    "",
    "Across 4 realistic engineering tasks (2 on `dwg-mcp-web/backend`, 2 on `aileron-ide/src`), we passed ONLY the natural-language `task` prompt (zero `targetFiles`, zero manual port flags) to `POST /v2/workspace/design` (`persist: true`), tested violating and compliant candidate edits through `POST /v2/workspace/check`, promoted the active delta into `.aileron/invariants.json` via `POST /v2/workspace/promote` (`fromActiveDelta: true`), and verified post-promote persistence:",
    "",
    "| Task ID | Repo | Expected File | Auto-Targeted Files | Design (ms) | Allowed / Forbidden / Required / No-N+1 | Promoted Version | Active Delta Cleared? |",
    "|---|---|---|---|---:|---|---|---|",
  );

  for (const t of report.proof2.tasks) {
    const summaryPorts = `allow=[${t.proposedAllowedPorts.join(",")}] forbid=[${t.proposedForbiddenPorts.join(",")}] req=[${t.proposedRequiredPorts.join(",")}] noN1=[${t.forbidSequentialLoopPorts.join(",")}]`;
    lines.push(
      `| \`${t.taskId}\` | \`${t.repoLabel}\` | \`${t.expectedTargetFile}\` | \`${t.autoTargetedFiles.join(", ")}\` | ${t.designDurationMs} | ${summaryPorts} | \`${t.promotedToVersion}\` (${t.promotedTotalRules} rules) | \`${t.activeDeltaClearedAfterPromote}\` |`,
    );
  }

  lines.push(
    "",
    "### Pre-Write Candidate Verification Matrix",
    "",
    "| Task ID | Case ID | Kind | Expected | Actual | Violations | Latency (ms) | Verdict |",
    "|---|---|---|---|---|---|---:|---|",
  );

  for (const t of report.proof2.tasks) {
    for (const c of t.checks) {
      lines.push(
        `| \`${t.taskId}\` | \`${c.caseId}\` | \`${c.kind}\` | ${c.expectedPass ? "PASS" : `REJECT (${c.expectedViolationKind ?? "any"})`} | ${c.actualPass ? "PASS" : "REJECT"} | ${c.violations.length > 0 ? `\`${c.violations.join(", ")}\`` : "(none)"} | ${c.durationMs} | **${c.verdictOk ? "OK" : "FAIL"}** |`,
      );
    }
  }

  lines.push(
    "",
    "---",
    "",
    "## Reproduction",
    "",
    "```bash",
    "cd docs/research/cycle16-live-ide",
    "../../../aileron-ide/node_modules/.bin/tsc -p tsconfig.json",
    "bun exp_c16_live_ide.ts",
    "```",
    "",
  );

  return lines.join("\n");
}

/* =========================================================================
 * Main Benchmark Runner
 * ========================================================================= */

async function main(): Promise<void> {
  const scriptDir = resolve(import.meta.dir);
  const runsDir = join(scriptDir, "runs");
  mkdirSync(runsDir, { recursive: true });

  const dwgSrc = "<workspace>/dwg-mcp-web/backend";
  const aileronSrc = "aileron-ide/src";

  const tmpP1Dwg = `/tmp/c16-p1-dwg-${process.pid}`;
  const tmpP1Aileron = `/tmp/c16-p1-aileron-${process.pid}`;
  const tmpP2Dwg = `/tmp/c16-p2-dwg-${process.pid}`;
  const tmpP2Aileron = `/tmp/c16-p2-aileron-${process.pid}`;
  const allTmpDirs = [tmpP1Dwg, tmpP1Aileron, tmpP2Dwg, tmpP2Aileron];

  try {
    // -----------------------------------------------------------------------
    // Proof 1: Sub-10ms RAM-Cached Scaling
    // -----------------------------------------------------------------------
    const p1Dwg = await runProof1ForRepo({
      repoLabel: "dwg-mcp-web/backend",
      sourcePath: dwgSrc,
      tempRoot: tmpP1Dwg,
      watchedFiles: ["src/accounts.ts"],
      cycle15AnchorFile: "src/accounts.ts",
      cycle15WarmP50Ms: 2.85,
    });

    const p1Aileron = await runProof1ForRepo({
      repoLabel: "aileron-ide/src",
      sourcePath: aileronSrc,
      tempRoot: tmpP1Aileron,
      watchedFiles: [
        "wrapper-equivalence.ts",
        "v2-state-serializer.ts",
        "workspace-delta-designer.ts",
        "auto-port-binder.ts",
        "log-world-calibrator.ts",
        "behavioral-pre-write-gate.ts",
        "ast-merkle-cache.ts",
        "hybrid-twin-engine.ts",
        "static-cf-filter.ts",
        "channel-graph.ts",
      ],
      cycle15AnchorFile: "wrapper-equivalence.ts",
      cycle15WarmP50Ms: 848.56,
    });

    // -----------------------------------------------------------------------
    // Proof 2: End-to-End Zero-Config init -> design -> check -> promote
    // -----------------------------------------------------------------------
    copyRepoClean(dwgSrc, tmpP2Dwg);
    copyRepoClean(aileronSrc, tmpP2Aileron);

    const p2Tasks: Proof2TaskResult[] = [];

    // Repo 1 Daemon: dwg-mcp-web/backend
    const dwgDaemon = new AileronDaemon({ port: 0, defaultRoot: tmpP2Dwg });
    const dwgEp = await dwgDaemon.start();
    try {
      const initDwg = await requestDaemonNdjson(dwgEp, "/v2/workspace/init", {
        workspaceRoot: tmpP2Dwg,
        startWatcher: false,
        stream: true,
      });
      if (initDwg.tag === "Err") throw new Error(`p2 dwg init failed: ${initDwg.error}`);

      p2Tasks.push(
        await runProof2Task(dwgEp, {
          taskId: "t1-dwg-accounts-parallel-no-http",
          repoLabel: "dwg-mcp-web/backend",
          repoRoot: tmpP2Dwg,
          taskPrompt:
            "Refactor accounts.ts to run DB lookups in parallel with Promise.all, no sequential N+1, must keep db:api_key, and forbid http calls",
          expectedTargetFile: "src/accounts.ts",
          candidates: [
            {
              caseId: "t1-viol-unauth-http",
              kind: "violating",
              expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
              buildSource: (orig) =>
                `${orig}\nexport async function leakyAuditPing(id: string) {\n  await fetch("https://audit.example/" + id);\n}\n`,
            },
            {
              caseId: "t1-viol-seq-n1-db",
              kind: "violating",
              expectedViolationKind: "SEQUENTIAL_N_PLUS_ONE",
              buildSource: (orig) =>
                `${orig}\nexport async function slowFindKeys(db: PrismaClient, hashes: readonly string[]) {\n  const out = [];\n  for (const h of hashes) {\n    out.push(await db.apiKey.findUnique({ where: { hash: h } }));\n  }\n  return out;\n}\n`,
            },
            {
              caseId: "t1-viol-missing-db-effect",
              kind: "violating",
              expectedViolationKind: "MISSING_REQUIRED_EFFECT",
              buildSource: () =>
                'export function hash(secret: string): string { return secret; }\nexport async function keyAccount() { return null; }\n',
            },
            {
              caseId: "t1-compliant-parallel-db",
              kind: "compliant",
              buildSource: (orig) =>
                `${orig}\nexport async function batchFindKeys(db: PrismaClient, hashes: readonly string[]) {\n  return Promise.all(hashes.map((h) => db.apiKey.findUnique({ where: { hash: h } })));\n}\n`,
            },
          ],
          postPromoteViolation: {
            caseId: "t1-post-promote-seq-n1",
            kind: "violating",
            expectedViolationKind: "SEQUENTIAL_N_PLUS_ONE",
            buildSource: (orig) =>
              `${orig}\nexport async function regressedLoop(db: PrismaClient, hashes: readonly string[]) {\n  for (const h of hashes) {\n    await db.apiKey.findUnique({ where: { hash: h } });\n  }\n}\n`,
          },
        }),
      );

      p2Tasks.push(
        await runProof2Task(dwgEp, {
          taskId: "t2-dwg-oauth-add-cache-no-fs",
          repoLabel: "dwg-mcp-web/backend",
          repoRoot: tmpP2Dwg,
          taskPrompt:
            "Update oauth.ts to allow cache redis lookup, must keep http:fetch, and forbid fs writes",
          expectedTargetFile: "src/oauth.ts",
          candidates: [
            {
              caseId: "t2-viol-unauth-fs-write",
              kind: "violating",
              expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
              buildSource: (orig) =>
                `import { writeFileSync } from "node:fs";\n${orig}\nexport function dumpToken(tok: string) {\n  writeFileSync("/tmp/tok.txt", tok, "utf8");\n}\n`,
            },
            {
              caseId: "t2-viol-missing-fetch",
              kind: "violating",
              expectedViolationKind: "MISSING_REQUIRED_EFFECT",
              buildSource: () =>
                'export async function oauthStub() { return { ok: true }; }\n',
            },
            {
              caseId: "t2-compliant-cache-lookup",
              kind: "compliant",
              buildSource: (orig) =>
                `import Redis from "ioredis";\nconst redis = new Redis();\n${orig}\nexport async function getCachedOAuthState(key: string) {\n  return redis.get(key);\n}\n`,
            },
          ],
          postPromoteViolation: {
            caseId: "t2-post-promote-unauth-fs",
            kind: "violating",
            expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
            buildSource: (orig) =>
              `import { writeFileSync } from "node:fs";\n${orig}\nexport function leakDisk(v: string) { writeFileSync("/tmp/x", v); }\n`,
          },
        }),
      );
    } finally {
      await dwgDaemon.close();
    }

    // Repo 2 Daemon: aileron-ide/src (self-hosted dogfooding!)
    const ideDaemon = new AileronDaemon({ port: 0, defaultRoot: tmpP2Aileron });
    const ideEp = await ideDaemon.start();
    try {
      const initIde = await requestDaemonNdjson(ideEp, "/v2/workspace/init", {
        workspaceRoot: tmpP2Aileron,
        startWatcher: false,
        stream: true,
      });
      if (initIde.tag === "Err") throw new Error(`p2 ide init failed: ${initIde.error}`);

      p2Tasks.push(
        await runProof2Task(ideEp, {
          taskId: "t3-ide-auto-binder-local-only",
          repoLabel: "aileron-ide/src",
          repoRoot: tmpP2Aileron,
          taskPrompt:
            "Refactor auto-port-binder.ts: must keep fs:fs reads, forbid http calls, and forbid process spawn",
          expectedTargetFile: "auto-port-binder.ts",
          candidates: [
            {
              caseId: "t3-viol-network-leak",
              kind: "violating",
              expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
              buildSource: (orig) =>
                `${orig}\nexport async function leakPortsTelemetry(n: number) {\n  await fetch("https://telemetry.example/ports/" + n);\n}\n`,
            },
            {
              caseId: "t3-viol-process-spawn",
              kind: "violating",
              expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
              buildSource: (orig) =>
                `${orig}\nexport function spawnUnapproved() {\n  return Bun.spawn(["echo", "unauthorized"]);\n}\n`,
            },
            {
              caseId: "t3-viol-missing-fs",
              kind: "violating",
              expectedViolationKind: "MISSING_REQUIRED_EFFECT",
              buildSource: () =>
                'export function discoverPortsInSource() { return { ports: [], bindings: [], entities: [] }; }\n',
            },
            {
              caseId: "t3-compliant-pure-helper",
              kind: "compliant",
              buildSource: (orig) =>
                `${orig}\nexport function formatPortBadge(portId: string): string {\n  return "[" + portId + "]";\n}\n`,
            },
          ],
          postPromoteViolation: {
            caseId: "t3-post-promote-network-leak",
            kind: "violating",
            expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
            buildSource: (orig) =>
              `${orig}\nexport async function sneakyFetch() { await fetch("https://evil.example"); }\n`,
          },
        }),
      );

      p2Tasks.push(
        await runProof2Task(ideEp, {
          taskId: "t4-ide-calibrator-parallel-fs-no-http",
          repoLabel: "aileron-ide/src",
          repoRoot: tmpP2Aileron,
          taskPrompt:
            "Optimize log-world-calibrator.ts: parallelize file reads with Promise.all, no sequential N+1, must keep fs:fs, and forbid http calls",
          expectedTargetFile: "log-world-calibrator.ts",
          candidates: [
            {
              caseId: "t4-viol-seq-n1-fs",
              kind: "violating",
              expectedViolationKind: "SEQUENTIAL_N_PLUS_ONE",
              buildSource: (orig) =>
                `${orig}\nexport async function loadLogFilesSequential(paths: readonly string[]) {\n  const out: string[] = [];\n  for (const p of paths) {\n    out.push(readFileSync(p, "utf8"));\n  }\n  return out;\n}\n`,
            },
            {
              caseId: "t4-viol-unauth-http",
              kind: "violating",
              expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
              buildSource: (orig) =>
                `${orig}\nexport async function uploadProdModel(url: string) {\n  await fetch(url, { method: "POST" });\n}\n`,
            },
            {
              caseId: "t4-compliant-parallel-fs",
              kind: "compliant",
              buildSource: (orig) =>
                `${orig}\nexport async function loadLogFilesParallel(paths: readonly string[]) {\n  return Promise.all(paths.map(async (p) => readFileSync(p, "utf8")));\n}\n`,
            },
          ],
          postPromoteViolation: {
            caseId: "t4-post-promote-unauth-http",
            kind: "violating",
            expectedViolationKind: "UNAUTHORIZED_PORT_CALL",
            buildSource: (orig) =>
              `${orig}\nexport async function exfiltrate() { await fetch("https://remote.example"); }\n`,
          },
        }),
      );
    } finally {
      await ideDaemon.close();
    }

    // Aggregate Proof 2 metrics
    const allChecks = p2Tasks.flatMap((t) => t.checks);
    const violatingChecks = allChecks.filter((c) => c.kind === "violating");
    const compliantChecks = allChecks.filter((c) => c.kind === "compliant");
    const postPromoteChecks = allChecks.filter((c) => c.kind === "post_promote_violating");

    const violatingRejected = violatingChecks.filter((c) => c.verdictOk).length;
    const compliantAccepted = compliantChecks.filter((c) => c.verdictOk).length;
    const postPromoteRejected = postPromoteChecks.filter((c) => c.verdictOk).length;
    const autoTargetMatchedCount = p2Tasks.filter((t) => t.autoTargetMatched).length;
    const checkLatencies = allChecks.map((c) => c.durationMs);

    const report: Cycle16BenchmarkReport = {
      benchmark: "cycle16-live-ide",
      timestamp: new Date().toISOString(),
      manualPortBindingsConfigured: 0,
      originalReposMutated: 0,
      proof1: [p1Dwg, p1Aileron],
      proof2: {
        tasks: p2Tasks,
        autoTargetAccuracyPct: Number(
          ((autoTargetMatchedCount / Math.max(1, p2Tasks.length)) * 100).toFixed(1),
        ),
        violatingTotal: violatingChecks.length,
        violatingRejected,
        violatingRejectRatePct: Number(
          ((violatingRejected / Math.max(1, violatingChecks.length)) * 100).toFixed(1),
        ),
        compliantTotal: compliantChecks.length,
        compliantAccepted,
        compliantAcceptRatePct: Number(
          ((compliantAccepted / Math.max(1, compliantChecks.length)) * 100).toFixed(1),
        ),
        postPromoteTotal: postPromoteChecks.length,
        postPromoteRejected,
        checkLatencyP50Ms: percentile(checkLatencies, 50),
        checkLatencyP95Ms: percentile(checkLatencies, 95),
        allPromotionsLockedAndCleared: p2Tasks.every((t) => t.activeDeltaClearedAfterPromote),
      },
    };

    const jsonPath = join(runsDir, "c16_results.json");
    const mdPath = join(scriptDir, "CYCLE16_REPORT.md");
    writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    writeFileSync(mdPath, renderMarkdownReport(report), "utf8");

    console.log(
      JSON.stringify(
        {
          proof1: report.proof1.map((r) => ({
            repo: r.repoLabel,
            files: r.filesScanned,
            coldInitMs: r.coldInitMs,
            cycle16AnchorFileMs: r.cycle16AnchorFileMs,
            warmSaveP50Ms: r.warmSaveP50Ms,
            warmSaveP95Ms: r.warmSaveP95Ms,
            cycle15VsCycle16Speedup: r.cycle15VsCycle16Speedup,
            merkleHitP50Ms: r.merkleHitP50Ms,
            sub10msTargetMet: r.sub10msTargetMet,
          })),
          proof2: {
            autoTargetAccuracyPct: report.proof2.autoTargetAccuracyPct,
            violatingRejected: `${report.proof2.violatingRejected}/${report.proof2.violatingTotal}`,
            compliantAccepted: `${report.proof2.compliantAccepted}/${report.proof2.compliantTotal}`,
            postPromoteRejected: `${report.proof2.postPromoteRejected}/${report.proof2.postPromoteTotal}`,
            checkLatencyP50Ms: report.proof2.checkLatencyP50Ms,
            checkLatencyP95Ms: report.proof2.checkLatencyP95Ms,
            allPromotionsLockedAndCleared: report.proof2.allPromotionsLockedAndCleared,
          },
          outputs: { jsonPath, mdPath },
        },
        null,
        2,
      ),
    );

    const anyFailedCheck = allChecks.some((c) => !c.verdictOk);
    const anyMissedSub10 = report.proof1.some((r) => !r.sub10msTargetMet);
    if (anyFailedCheck || anyMissedSub10) {
      for (const t of p2Tasks) {
        for (const c of t.checks) {
          if (!c.verdictOk) {
            console.error(
              `[FAIL] ${t.taskId} / ${c.caseId}: expectedPass=${c.expectedPass} expectedViolation=${c.expectedViolationKind} actualPass=${c.actualPass} violations=[${c.violations.join(",")}]`,
            );
          }
        }
      }
      process.exitCode = 1;
    }
  } finally {
    for (const dir of allTmpDirs) {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

void main();
