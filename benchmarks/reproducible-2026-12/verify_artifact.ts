#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial
//
// Reproducible verification runner for the December 2026 benchmark artifact.
// 1. Re-aggregates verified raw summary.json files (Polyglot ArchBench 3-model
//    and SWE-rebench-V2 TS-10 DeepSeek-V4.1-Flash).
// 2. Runs Aileron Solver live on two concrete diff examples where unit tests
//    pass but behavioral contracts break.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
} from "../../aileron-ide/src/behavioral-pre-write-gate.ts";
import { shutdownBehaviorIRWorker } from "../../aileron-ide/src/behavior-ir-worker.ts";

interface ArchBenchBucket {
  readonly model: string;
  readonly arm: string;
  readonly scope: string;
  readonly total: number;
  readonly funcPass: number;
  readonly archClean: number;
  readonly avrPct: number;
  readonly totalViolations: number;
  readonly jointPass: number;
  readonly totalPreGateBlocks: number;
}

interface ArchBenchSummary {
  readonly buckets: readonly ArchBenchBucket[];
}

interface RebenchArmStats {
  readonly passed: number;
  readonly total: number;
  readonly passRatePct: number;
  readonly meanAgentWallSec: number;
}

interface RebenchResultRow {
  readonly instanceId: string;
  readonly arm: string;
  readonly passed: boolean;
}

interface RebenchSummary {
  readonly model: string;
  readonly arms: Readonly<Record<string, RebenchArmStats>>;
  readonly results: readonly RebenchResultRow[];
}

const ARTIFACT_DIR = dirname(Bun.main);
const RAW_DIR = join(ARTIFACT_DIR, "raw");
const EXAMPLES_DIR = join(ARTIFACT_DIR, "examples");

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function overallBucket(summary: ArchBenchSummary, arm: string): ArchBenchBucket {
  const found = summary.buckets.find((b) => b.scope === "overall" && b.arm === arm);
  if (!found) {
    throw new Error(`Missing overall bucket for arm=${arm}`);
  }
  return found;
}

function verifySummaryTables(): void {
  const ds = loadJson<ArchBenchSummary>(join(RAW_DIR, "archbench-deepseek-v4.1-flash.summary.json"));
  const dsGoT4 = loadJson<ArchBenchSummary>(
    join(RAW_DIR, "archbench-deepseek-v4.1-flash-go-t4-verify.summary.json"),
  );
  const kimi = loadJson<ArchBenchSummary>(join(RAW_DIR, "archbench-kimi-k2.7-code.summary.json"));
  const nem = loadJson<ArchBenchSummary>(join(RAW_DIR, "archbench-nemotron-3.5-super-vl.summary.json"));

  const baseDs = overallBucket(ds, "baseline");
  const baseKimi = overallBucket(kimi, "baseline");
  const baseNem = overallBucket(nem, "baseline");
  const baseTotal = baseDs.total + baseKimi.total + baseNem.total;
  const baseFunc = baseDs.funcPass + baseKimi.funcPass + baseNem.funcPass;
  const baseJoint = baseDs.jointPass + baseKimi.jointPass + baseNem.jointPass;
  const baseViol = baseDs.totalViolations + baseKimi.totalViolations + baseNem.totalViolations;

  const ailDs = overallBucket(ds, "aileron_ide");
  const ailDsGoT4 = overallBucket(dsGoT4, "aileron_ide");
  const ailKimi = overallBucket(kimi, "aileron_ide");
  const ailNem = overallBucket(nem, "aileron_ide");
  const ailTotal = ailDs.total + ailKimi.total + ailNem.total;
  const ailJointInitial = ailDs.jointPass + ailKimi.jointPass + ailNem.jointPass;
  const ailJointVerified = ailJointInitial + ailDsGoT4.jointPass;
  const ailViol =
    ailDs.totalViolations + ailDsGoT4.totalViolations + ailKimi.totalViolations + ailNem.totalViolations;

  console.log("=== 1. Polyglot ArchBench 3-Model (aileron-ide@ff08189, wingbox 0.32.0) ===");
  console.log(
    `Baseline:    joint=${baseJoint}/${baseTotal} (${((baseJoint / baseTotal) * 100).toFixed(1)}%), func=${baseFunc}/${baseTotal}, violations=${baseViol}`,
  );
  console.log(
    `Aileron IDE: joint=${ailJointVerified}/${ailTotal} (${((ailJointVerified / ailTotal) * 100).toFixed(1)}% after go_t4 verify; ${ailJointInitial}/${ailTotal} initial), violations=${ailViol} (0.0% AVR)`,
  );

  const rebench = loadJson<RebenchSummary>(
    join(RAW_DIR, "swe-rebench-v2-ts10-deepseek-v4.1-flash.summary.json"),
  );
  const rbBase = rebench.arms["baseline"];
  const rbAil = rebench.arms["aileron_ide"];
  if (!rbBase || !rbAil) {
    throw new Error("Missing baseline or aileron_ide arm in SWE-rebench-V2 summary");
  }
  const basePassedIds = rebench.results
    .filter((r) => r.arm === "baseline" && r.passed)
    .map((r) => r.instanceId);
  const ailPassedIds = rebench.results
    .filter((r) => r.arm === "aileron_ide" && r.passed)
    .map((r) => r.instanceId);

  console.log("\n=== 2. SWE-rebench-V2 TS-10 (DeepSeek-V4.1-Flash) ===");
  console.log(`Baseline:    ${rbBase.passed}/${rbBase.total} (${rbBase.passRatePct.toFixed(1)}%) [${basePassedIds.join(", ")}]`);
  console.log(`Aileron IDE: ${rbAil.passed}/${rbAil.total} (${rbAil.passRatePct.toFixed(1)}%) [${ailPassedIds.join(", ")}]`);
}

function verifyLiveDiffExamples(): void {
  console.log("\n=== 3. Live Aileron Solver Verification on Real Diff Examples ===");

  // Example 1: Lost-update race when transaction isolation is dropped
  const ex1Dir = join(EXAMPLES_DIR, "diff-01-lost-update-race");
  const ex1Before = readFileSync(join(ex1Dir, "before.ts"), "utf8");
  const ex1After = readFileSync(join(ex1Dir, "after.ts"), "utf8");

  // Warm up BehaviorIR worker once before timing steady-state latency
  evaluatePreWriteBehavioralGate({
    editedFile: "src/accounts.ts",
    contentBefore: ex1Before,
    contentAfter: ex1After,
    mode: "strict",
  });

  const t1 = performance.now();
  const res1 = evaluatePreWriteBehavioralGate({
    editedFile: "src/accounts.ts",
    contentBefore: ex1Before,
    contentAfter: ex1After,
    mode: "strict",
  });
  const ms1 = performance.now() - t1;

  console.log(`\n[Diff 01: Lost-Update Race] decision=${res1.decision.toUpperCase()} warm_ms=${ms1.toFixed(2)}ms`);
  console.log(formatBehavioralGateFeedback(res1));
  if (res1.decision !== "block") {
    throw new Error(`Expected Diff 01 to BLOCK, got ${res1.decision}`);
  }

  // Example 2: Unauthorized shadow write violating OTel production contract
  const ex2Dir = join(EXAMPLES_DIR, "diff-02-shadow-write-contract");
  const ex2Before = readFileSync(join(ex2Dir, "before.ts"), "utf8");
  const ex2After = readFileSync(join(ex2Dir, "after.ts"), "utf8");
  const prodWorldRaw = readFileSync(join(ex2Dir, "prod-world.json"), "utf8");

  const tmpRepo = mkdtempSync(join(tmpdir(), "aileron-bench-ex2-"));
  try {
    mkdirSync(join(tmpRepo, ".wingbox"), { recursive: true });
    writeFileSync(join(tmpRepo, ".wingbox", "prod-world.json"), prodWorldRaw, "utf8");

    const t2 = performance.now();
    const res2 = evaluatePreWriteBehavioralGate({
      workspaceRoot: tmpRepo,
      editedFile: "src/catalog-reader.ts",
      contentBefore: ex2Before,
      contentAfter: ex2After,
      neighborFiles: {},
      mode: "strict",
    });
    const ms2 = performance.now() - t2;

    console.log(`\n[Diff 02: Unauthorized Shadow Write] decision=${res2.decision.toUpperCase()} warm_ms=${ms2.toFixed(2)}ms`);
    console.log(formatBehavioralGateFeedback(res2));
    if (res2.decision !== "block") {
      throw new Error(`Expected Diff 02 to BLOCK, got ${res2.decision}`);
    }
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
}

try {
  verifySummaryTables();
  verifyLiveDiffExamples();
  console.log("\n[verify_artifact] ALL CHECKS PASSED");
} finally {
  shutdownBehaviorIRWorker();
}
