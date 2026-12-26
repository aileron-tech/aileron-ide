#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Thin NDJSON Streaming CLI for the Aileron Hybrid Digital Twin.
 * Commands:
 *   twin-cli audit   [--stream] [--daemon] [--root DIR] [--spec PATH]... [--chaos MODES] [--fixed-now MS] [--no-mock-scan] [--fail-on-findings] <paths...>
 *   twin-cli diff    [--stream] [--daemon] [--root DIR] --before PATH --after PATH [--spec PATH]... [--fixed-now MS]
 *   twin-cli what-if [--stream] [--daemon] [--root DIR] [--error-rate R] [--p99-ms MS] [--pool-max N] [--timeout-ms MS] [--burst N] [--retries N] [--seed N]
 *   twin-cli gate    --pre-write [--stream] [--daemon] [--root DIR] --file PATH [--before PATH] --after PATH [--mode strict|advisory] [--apply]
 *
 * Emits progressive newline-delimited JSON (NDJSON) events in --stream mode:
 *   stage1 -> witness* -> summary
 * Supports direct local execution OR warm local `ailerond` daemon mode (`--daemon`,
 * `--daemon-url URL`, `--socket PATH`) reusing persistent Wingbox IR worker, AstMerkleCache,
 * transactional LocalCasStore, and `.wingbox/prod-world.json`.
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  defaultDaemonSocketPath,
  ensureAileronDaemon,
  LocalCasStore,
  requestDaemonJson,
  requestDaemonNdjson,
  runDaemonWhatIfSimulation,
  type DaemonConnectionTarget,
  type DaemonWorkspaceStatusResponse,
} from "./ailerond.ts";
import {
  AstMerkleCache,
  computePerTestSliceRoot,
} from "./ast-merkle-cache.ts";
import {
  DEFAULT_CHAOS_VOCABULARY,
  type ChaosFaultMode,
} from "./auto-chaos-engine.ts";
import {
  runBehavioralAudit,
  runBehavioralDiff,
} from "./behavior-engine.ts";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
  type BehavioralGateDecision,
  type BehavioralGateMode,
} from "./behavioral-pre-write-gate.ts";
import {
  runDynamicTwinVerify,
  runHybridVerification,
  type HybridAuditReport,
} from "./hybrid-twin-engine.ts";
import { loadProdWorldModel } from "./log-world-calibrator.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  detectLossyClonesInSource,
  detectParamMutationsInSource,
  detectUnsettledCallbackPromisesInSource,
} from "./static-cf-filter.ts";
import {
  DEFAULT_FIXED_NOW_MS,
  detectMockOnlySpec,
} from "./zero-adapter-runtime.ts";
import {
  computeStateDelta,
  type StateDelta,
  type VerificationScenario,
} from "./behavior-ir-v2/index.ts";
import {
  buildSerializedState0FromSpans,
  checkSerializedStateDrift,
  deserializeFormalState,
  formatPortTraceCard,
  materializeFormalState,
  parseTelemetrySpans,
  serializeFormalState,
  validateTsFileAgainstDelta,
  type SerializedDeltaBundle,
} from "./v2-state-serializer.ts";
import {
  evaluateFileAgainstWorkspaceInvariants,
  initWorkspaceState,
  loadWorkspaceInvariants,
  loadWorkspaceState,
  promoteApprovedDeltaToInvariants,
  type PromoteRuleInput,
} from "./workspace-state-store.ts";
import {
  activeDeltaFilePath,
  designWorkspaceStateDeltaSafe,
  type WorkspaceDesignContract,
} from "./workspace-delta-designer.ts";

export interface DaemonCliOptions {
  readonly useDaemon: boolean;
  readonly daemonUrl?: string;
  readonly socketPath?: string;
}

export interface TwinAuditCommand extends DaemonCliOptions {
  readonly kind: "audit";
  readonly root: string;
  readonly paths: readonly string[];
  readonly specPaths: readonly string[];
  readonly stream: boolean;
  readonly scanMockOnlySpecs: boolean;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs: number;
  readonly hangTimeoutMs: number;
  readonly failOnFindings: boolean;
}

export interface TwinDiffCommand extends DaemonCliOptions {
  readonly kind: "diff";
  readonly root: string;
  readonly beforePath: string;
  readonly afterPath: string;
  readonly specPaths: readonly string[];
  readonly stream: boolean;
  readonly fixedNowMs: number;
  readonly hangTimeoutMs: number;
}

export interface TwinWhatIfCommand extends DaemonCliOptions {
  readonly kind: "what-if";
  readonly root: string;
  readonly stream: boolean;
  readonly errorRate?: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  readonly p99Ms?: number;
  readonly poolMaxConnections?: number;
  readonly poolMaxPending?: number;
  readonly timeoutMs?: number;
  readonly burstConcurrency?: number;
  readonly retriesPerRequest?: number;
  readonly seed?: number;
  readonly fixedNowMs: number;
}

export interface TwinGateCommand extends DaemonCliOptions {
  readonly kind: "gate";
  readonly preWrite: boolean;
  readonly root: string;
  readonly filePath: string;
  readonly beforePath?: string;
  readonly afterPath: string;
  readonly mode: BehavioralGateMode;
  readonly applyOnAllow: boolean;
  readonly stream: boolean;
}

export interface TwinStateBootstrapCommand extends DaemonCliOptions {
  readonly kind: "state-bootstrap";
  readonly root: string;
  readonly spansPath: string;
  readonly outPath?: string;
  readonly version: string;
  readonly stream: boolean;
}

export interface TwinStateDesignCommand extends DaemonCliOptions {
  readonly kind: "state-design";
  readonly root: string;
  readonly fromPath: string;
  readonly toPath: string;
  readonly scenariosPath: string;
  readonly outPath?: string;
  readonly human: boolean;
  readonly stream: boolean;
}

export interface TwinDeltaValidateCommand extends DaemonCliOptions {
  readonly kind: "delta-validate";
  readonly root: string;
  readonly statePath: string;
  readonly deltaPath: string;
  readonly filePath: string;
  readonly scenariosPath?: string;
  readonly entityId?: string;
  readonly human: boolean;
  readonly stream: boolean;
}

export interface TwinDriftCheckCommand extends DaemonCliOptions {
  readonly kind: "drift-check";
  readonly root: string;
  readonly statePath: string;
  readonly spansPath: string;
  readonly stream: boolean;
}

export interface TwinWorkspaceInitCommand extends DaemonCliOptions {
  readonly kind: "workspace-init";
  readonly root: string;
  readonly startWatcher: boolean;
  readonly stream: boolean;
}

export interface TwinWorkspaceStatusCommand extends DaemonCliOptions {
  readonly kind: "workspace-status";
  readonly root: string;
  readonly stream: boolean;
}

export interface TwinWorkspaceCheckCommand extends DaemonCliOptions {
  readonly kind: "workspace-check";
  readonly root: string;
  readonly filePath: string;
  readonly candidatePath?: string;
  readonly stream: boolean;
}

export interface TwinWorkspacePromoteCommand extends DaemonCliOptions {
  readonly kind: "workspace-promote";
  readonly root: string;
  readonly deltaId?: string;
  readonly toVersion?: string;
  readonly rulesPath?: string;
  readonly fromFiles: readonly string[];
  readonly stream: boolean;
}

export interface TwinWorkspaceDesignCommand extends DaemonCliOptions {
  readonly kind: "workspace-design";
  readonly root: string;
  readonly task: string;
  readonly deltaId?: string;
  readonly targetFiles: readonly string[];
  readonly allowPorts: readonly string[];
  readonly forbidPorts: readonly string[];
  readonly requiredPorts: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly persist: boolean;
  readonly human: boolean;
  readonly stream: boolean;
}

export interface TwinHelpCommand {
  readonly kind: "help";
}

export type TwinCliCommand =
  | TwinAuditCommand
  | TwinDiffCommand
  | TwinWhatIfCommand
  | TwinGateCommand
  | TwinStateBootstrapCommand
  | TwinStateDesignCommand
  | TwinDeltaValidateCommand
  | TwinDriftCheckCommand
  | TwinWorkspaceInitCommand
  | TwinWorkspaceStatusCommand
  | TwinWorkspaceCheckCommand
  | TwinWorkspacePromoteCommand
  | TwinWorkspaceDesignCommand
  | TwinHelpCommand;

export type TwinStreamCommand =
  | "audit"
  | "diff"
  | "what-if"
  | "gate"
  | "state-bootstrap"
  | "state-design"
  | "delta-validate"
  | "drift-check"
  | "workspace-init"
  | "workspace-status"
  | "workspace-check"
  | "workspace-promote"
  | "workspace-design";

export type TwinStreamEvent =
  | {
      readonly event: "stage1";
      readonly command: TwinStreamCommand;
      readonly daemon?: boolean;
      readonly tsMs: number;
      readonly filesCount: number;
      readonly merkleRoots: Readonly<Record<string, string>>;
      readonly stage1Hotspots: number;
      readonly stage1Ms: number;
      readonly stage1AstChecks?: {
        readonly unsettledPromises: number;
        readonly paramMutations: number;
        readonly lossyClones: number;
      };
      readonly stage1MockOnlyCount?: number;
      readonly status?: "equivalent" | "diverged";
      readonly merkleUnchanged?: boolean;
      readonly poolSaturated?: boolean;
      readonly rankedModes?: readonly ChaosFaultMode[];
      readonly decision?: BehavioralGateDecision;
      readonly portsCount?: number;
      readonly entitiesCount?: number;
      readonly requiredDeltasCount?: number;
      readonly preservedInvariantsCount?: number;
      readonly passed?: boolean;
      readonly driftCount?: number;
    }
  | {
      readonly event: "witness";
      readonly command: TwinStreamCommand;
      readonly tsMs: number;
      readonly category:
        | "confirmed"
        | "refuted"
        | "dynamic-only"
        | "static-pass-through"
        | "mock-only"
        | "static-divergence"
        | "dynamic-behavioral-diff"
        | "what-if-finding"
        | "gate-block"
        | "gate-warn"
        | "v2-required-delta"
        | "v2-locked-invariant"
        | "delta_mismatch"
        | "invariant_regression"
        | "runtime_violation"
        | "v2-drift"
        | "workspace-violation";
      readonly payload: unknown;
    }
  | {
      readonly event: "summary";
      readonly command: TwinStreamCommand;
      readonly daemon?: boolean;
      readonly tsMs: number;
      readonly ok: boolean;
      readonly confirmedCount?: number;
      readonly refutedStaticFpCount?: number;
      readonly dynamicOnlyCount?: number;
      readonly staticPassThroughCount?: number;
      readonly mockOnlySpecCount?: number;
      readonly airGapBlockedCount?: number;
      readonly astParseCount: number;
      readonly status?: "equivalent" | "diverged";
      readonly merkleReused?: boolean;
      readonly staticDivergencesCount?: number;
      readonly dynamicDiffsCount?: number;
      readonly decision?: BehavioralGateDecision;
      readonly committed?: boolean;
      readonly txId?: string;
      readonly casBeforeHash?: string;
      readonly casAfterHash?: string;
      readonly blockingCount?: number;
      readonly warningCount?: number;
      readonly feedback?: string;
      readonly passed?: boolean;
      readonly checkedDeltas?: number;
      readonly checkedInvariants?: number;
      readonly mismatchesCount?: number;
      readonly driftDetected?: boolean;
      readonly driftCount?: number;
      readonly portTraceCard?: string;
      readonly outPath?: string;
      readonly poolSummary?: {
        readonly completedRequests: number;
        readonly failedRequests: number;
        readonly peakActiveConnections: number;
        readonly peakQueueDepth: number;
        readonly retryAmplificationFactor: number;
        readonly virtualElapsedMs: number;
        readonly wallElapsedMs: number;
        readonly findingsCount: number;
      };
      readonly stage1Ms: number;
      readonly stage2Ms: number;
      readonly totalMs: number;
    };

export interface TwinCliExecutionResult {
  readonly exitCode: number;
  readonly events: readonly TwinStreamEvent[];
}

const VALID_CHAOS_SET = new Set<string>(DEFAULT_CHAOS_VOCABULARY);
const TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

function parseChaosList(raw: string): Result<string, readonly ChaosFaultMode[]> {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) {
    return Err("--chaos requires a comma-separated list of fault modes.");
  }
  const modes: ChaosFaultMode[] = [];
  for (const item of items) {
    if (!VALID_CHAOS_SET.has(item)) {
      return Err(
        `Unknown chaos mode '${item}'. Supported: ${DEFAULT_CHAOS_VOCABULARY.join(", ")}.`,
      );
    }
    modes.push(item as ChaosFaultMode);
  }
  return Ok(modes);
}

function parseFiniteNumberArg(flag: string, raw: string | undefined): Result<string, number> {
  const num = Number(raw);
  if (!raw || !Number.isFinite(num)) {
    return Err(`${flag} requires a finite numeric value.`);
  }
  return Ok(num);
}

/**
 * Pure CLI argument parser returning a typed Result ADT.
 */
export function parseTwinCliArgs(
  argv: readonly string[],
  defaultRoot: string = process.cwd(),
): Result<string, TwinCliCommand> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return Ok({ kind: "help" });
  }

  const rawSub = argv[0];
  let sub:
    | "audit"
    | "diff"
    | "what-if"
    | "gate"
    | "state-bootstrap"
    | "state-design"
    | "delta-validate"
    | "drift-check"
    | "workspace-init"
    | "workspace-status"
    | "workspace-check"
    | "workspace-promote"
    | "workspace-design";
  let argStart = 1;

  if (
    rawSub === "audit" ||
    rawSub === "diff" ||
    rawSub === "what-if" ||
    rawSub === "gate"
  ) {
    sub = rawSub;
  } else if (rawSub === "state" && argv[1] === "bootstrap") {
    sub = "state-bootstrap";
    argStart = 2;
  } else if (rawSub === "state" && argv[1] === "design") {
    sub = "state-design";
    argStart = 2;
  } else if (rawSub === "delta" && argv[1] === "validate") {
    sub = "delta-validate";
    argStart = 2;
  } else if (rawSub === "drift" && argv[1] === "check") {
    sub = "drift-check";
    argStart = 2;
  } else if (rawSub === "workspace" && argv[1] === "init") {
    sub = "workspace-init";
    argStart = 2;
  } else if (rawSub === "workspace" && argv[1] === "status") {
    sub = "workspace-status";
    argStart = 2;
  } else if (rawSub === "workspace" && argv[1] === "check") {
    sub = "workspace-check";
    argStart = 2;
  } else if (rawSub === "workspace" && argv[1] === "promote") {
    sub = "workspace-promote";
    argStart = 2;
  } else if (rawSub === "workspace" && argv[1] === "design") {
    sub = "workspace-design";
    argStart = 2;
  } else {
    return Err(
      `Unknown subcommand '${String(rawSub)}'. Expected 'audit', 'diff', 'what-if', 'gate', 'state bootstrap', 'state design', 'delta validate', 'drift check', or 'workspace init|status|check|promote|design'.`,
    );
  }

  let root = resolve(defaultRoot);
  let stream = false;
  let human = false;
  let useDaemon = false;
  let daemonUrl: string | undefined;
  let socketPath: string | undefined;
  let scanMockOnlySpecs = true;
  let fixedNowMs = DEFAULT_FIXED_NOW_MS;
  let hangTimeoutMs = 60;
  let failOnFindings = false;
  let chaosModes: readonly ChaosFaultMode[] | undefined;
  let beforePath: string | undefined;
  let afterPath: string | undefined;
  let filePath: string | undefined;
  let preWrite = false;
  let gateMode: BehavioralGateMode = "strict";
  let applyOnAllow = false;

  let spansPath: string | undefined;
  let outPath: string | undefined;
  let stateVersion = "State_0";
  let fromPath: string | undefined;
  let toPath: string | undefined;
  let scenariosPath: string | undefined;
  let statePath: string | undefined;
  let deltaPath: string | undefined;
  let entityId: string | undefined;
  let startWatcher = false;
  let candidatePath: string | undefined;
  let deltaId: string | undefined;
  let rulesPath: string | undefined;
  let toVersion: string | undefined;
  let taskPrompt: string | undefined;
  let persistDelta = false;
  const workspaceFiles: string[] = [];
  const allowPorts: string[] = [];
  const forbidPorts: string[] = [];
  const requiredPorts: string[] = [];
  const forbidSequentialLoopPorts: string[] = [];

  let errorRate: number | undefined;
  let p50Ms: number | undefined;
  let p95Ms: number | undefined;
  let p99Ms: number | undefined;
  let poolMaxConnections: number | undefined;
  let poolMaxPending: number | undefined;
  let timeoutMs: number | undefined;
  let burstConcurrency: number | undefined;
  let retriesPerRequest: number | undefined;
  let seed: number | undefined;

  const specPaths: string[] = [];
  const positionalPaths: string[] = [];

  for (let i = argStart; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--stream") {
      stream = true;
      continue;
    }
    if (arg === "--human") {
      human = true;
      continue;
    }
    if (arg === "--daemon") {
      useDaemon = true;
      continue;
    }
    if (arg === "--daemon-url") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--daemon-url'.");
      daemonUrl = val;
      useDaemon = true;
      continue;
    }
    if (arg.startsWith("--daemon-url=")) {
      const val = arg.slice("--daemon-url=".length).trim();
      if (!val) return Err("Empty value for '--daemon-url='.");
      daemonUrl = val;
      useDaemon = true;
      continue;
    }
    if (arg === "--socket") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--socket'.");
      socketPath = resolve(val);
      useDaemon = true;
      continue;
    }
    if (arg.startsWith("--socket=")) {
      const val = arg.slice("--socket=".length).trim();
      if (!val) return Err("Empty value for '--socket='.");
      socketPath = resolve(val);
      useDaemon = true;
      continue;
    }
    if (arg === "--no-mock-scan") {
      scanMockOnlySpecs = false;
      continue;
    }
    if (arg === "--fail-on-findings") {
      failOnFindings = true;
      continue;
    }
    if (arg === "--pre-write") {
      preWrite = true;
      continue;
    }
    if (arg === "--apply") {
      applyOnAllow = true;
      continue;
    }
    if (arg === "--root") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--root'.");
      root = resolve(val);
      continue;
    }
    if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (!val) return Err("Empty value for '--root='.");
      root = resolve(val);
      continue;
    }
    if (arg === "--spec") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--spec'.");
      specPaths.push(val);
      continue;
    }
    if (arg.startsWith("--spec=")) {
      const val = arg.slice("--spec=".length).trim();
      if (!val) return Err("Empty value for '--spec='.");
      specPaths.push(val);
      continue;
    }
    if (arg === "--chaos") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--chaos'.");
      const parsed = parseChaosList(val);
      if (parsed.tag === "Err") return parsed;
      chaosModes = parsed.value;
      continue;
    }
    if (arg === "--fixed-now") {
      const parsed = parseFiniteNumberArg("--fixed-now", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      fixedNowMs = parsed.value;
      continue;
    }
    if (arg === "--hang-timeout") {
      const parsed = parseFiniteNumberArg("--hang-timeout", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      if (parsed.value < 10) return Err("--hang-timeout requires a number >= 10 (ms).");
      hangTimeoutMs = parsed.value;
      continue;
    }
    if (arg === "--before") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--before'.");
      beforePath = val;
      continue;
    }
    if (arg === "--after") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--after'.");
      afterPath = val;
      continue;
    }
    if (arg === "--file") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--file'.");
      filePath = val;
      workspaceFiles.push(val);
      continue;
    }
    if (arg === "--watch") {
      startWatcher = true;
      continue;
    }
    if (arg === "--candidate") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--candidate'.");
      candidatePath = val;
      continue;
    }
    if (arg === "--delta-id") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--delta-id'.");
      deltaId = val;
      continue;
    }
    if (arg === "--rules") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--rules'.");
      rulesPath = val;
      continue;
    }
    if (arg === "--to-version") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--to-version'.");
      toVersion = val;
      continue;
    }
    if (arg === "--task") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--task'.");
      taskPrompt = val;
      continue;
    }
    if (arg.startsWith("--task=")) {
      const val = arg.slice("--task=".length).trim();
      if (!val) return Err("Empty value for '--task='.");
      taskPrompt = val;
      continue;
    }
    if (arg === "--allow") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--allow'.");
      allowPorts.push(val);
      continue;
    }
    if (arg.startsWith("--allow=")) {
      const val = arg.slice("--allow=".length).trim();
      if (!val) return Err("Empty value for '--allow='.");
      allowPorts.push(val);
      continue;
    }
    if (arg === "--forbid") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--forbid'.");
      forbidPorts.push(val);
      continue;
    }
    if (arg.startsWith("--forbid=")) {
      const val = arg.slice("--forbid=".length).trim();
      if (!val) return Err("Empty value for '--forbid='.");
      forbidPorts.push(val);
      continue;
    }
    if (arg === "--require") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--require'.");
      requiredPorts.push(val);
      continue;
    }
    if (arg.startsWith("--require=")) {
      const val = arg.slice("--require=".length).trim();
      if (!val) return Err("Empty value for '--require='.");
      requiredPorts.push(val);
      continue;
    }
    if (arg === "--forbid-seq-loop") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--forbid-seq-loop'.");
      forbidSequentialLoopPorts.push(val);
      continue;
    }
    if (arg.startsWith("--forbid-seq-loop=")) {
      const val = arg.slice("--forbid-seq-loop=".length).trim();
      if (!val) return Err("Empty value for '--forbid-seq-loop='.");
      forbidSequentialLoopPorts.push(val);
      continue;
    }
    if (arg === "--persist") {
      persistDelta = true;
      continue;
    }
    if (arg === "--spans") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--spans'.");
      spansPath = val;
      continue;
    }
    if (arg === "--out") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--out'.");
      outPath = val;
      continue;
    }
    if (arg === "--version") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--version'.");
      stateVersion = val;
      continue;
    }
    if (arg === "--from") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--from'.");
      fromPath = val;
      continue;
    }
    if (arg === "--to") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--to'.");
      toPath = val;
      continue;
    }
    if (arg === "--scenarios") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--scenarios'.");
      scenariosPath = val;
      continue;
    }
    if (arg === "--state") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--state'.");
      statePath = val;
      continue;
    }
    if (arg === "--delta") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--delta'.");
      deltaPath = val;
      continue;
    }
    if (arg === "--entity") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--entity'.");
      entityId = val;
      continue;
    }
    if (arg === "--mode") {
      const val = argv[++i];
      if (val !== "strict" && val !== "advisory") {
        return Err("--mode must be 'strict' or 'advisory'.");
      }
      gateMode = val;
      continue;
    }
    if (arg === "--error-rate") {
      const parsed = parseFiniteNumberArg("--error-rate", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      errorRate = parsed.value;
      continue;
    }
    if (arg === "--p50-ms") {
      const parsed = parseFiniteNumberArg("--p50-ms", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      p50Ms = parsed.value;
      continue;
    }
    if (arg === "--p95-ms") {
      const parsed = parseFiniteNumberArg("--p95-ms", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      p95Ms = parsed.value;
      continue;
    }
    if (arg === "--p99-ms") {
      const parsed = parseFiniteNumberArg("--p99-ms", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      p99Ms = parsed.value;
      continue;
    }
    if (arg === "--pool-max") {
      const parsed = parseFiniteNumberArg("--pool-max", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      poolMaxConnections = parsed.value;
      continue;
    }
    if (arg === "--pool-pending") {
      const parsed = parseFiniteNumberArg("--pool-pending", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      poolMaxPending = parsed.value;
      continue;
    }
    if (arg === "--timeout-ms") {
      const parsed = parseFiniteNumberArg("--timeout-ms", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      timeoutMs = parsed.value;
      continue;
    }
    if (arg === "--burst") {
      const parsed = parseFiniteNumberArg("--burst", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      burstConcurrency = parsed.value;
      continue;
    }
    if (arg === "--retries") {
      const parsed = parseFiniteNumberArg("--retries", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      retriesPerRequest = parsed.value;
      continue;
    }
    if (arg === "--seed") {
      const parsed = parseFiniteNumberArg("--seed", argv[++i]);
      if (parsed.tag === "Err") return parsed;
      seed = parsed.value;
      continue;
    }
    if (arg.startsWith("-")) {
      return Err(`Unknown option '${arg}'. Run with --help for usage.`);
    }
    positionalPaths.push(arg);
  }

  const daemonOpts: DaemonCliOptions = {
    useDaemon,
    ...(daemonUrl !== undefined ? { daemonUrl } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
  };

  if (sub === "audit") {
    if (positionalPaths.length === 0) {
      return Err("twin-cli audit requires at least one target file path.");
    }
    return Ok({
      kind: "audit",
      root,
      paths: positionalPaths,
      specPaths,
      stream,
      scanMockOnlySpecs,
      ...(chaosModes !== undefined ? { chaosModes } : {}),
      fixedNowMs,
      hangTimeoutMs,
      failOnFindings,
      ...daemonOpts,
    });
  }

  if (sub === "diff") {
    if (!beforePath || !afterPath) {
      return Err("twin-cli diff requires both '--before <path>' and '--after <path>'.");
    }
    return Ok({
      kind: "diff",
      root,
      beforePath,
      afterPath,
      specPaths,
      stream,
      fixedNowMs,
      hangTimeoutMs,
      ...daemonOpts,
    });
  }

  if (sub === "what-if") {
    return Ok({
      kind: "what-if",
      root,
      stream,
      ...(errorRate !== undefined ? { errorRate } : {}),
      ...(p50Ms !== undefined ? { p50Ms } : {}),
      ...(p95Ms !== undefined ? { p95Ms } : {}),
      ...(p99Ms !== undefined ? { p99Ms } : {}),
      ...(poolMaxConnections !== undefined ? { poolMaxConnections } : {}),
      ...(poolMaxPending !== undefined ? { poolMaxPending } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(burstConcurrency !== undefined ? { burstConcurrency } : {}),
      ...(retriesPerRequest !== undefined ? { retriesPerRequest } : {}),
      ...(seed !== undefined ? { seed } : {}),
      fixedNowMs,
      ...daemonOpts,
    });
  }

  if (sub === "state-bootstrap") {
    if (!spansPath) {
      return Err("twin-cli state bootstrap requires '--spans <json|jsonl>'.");
    }
    return Ok({
      kind: "state-bootstrap",
      root,
      spansPath,
      ...(outPath !== undefined ? { outPath } : {}),
      version: stateVersion,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "state-design") {
    if (!fromPath || !toPath || !scenariosPath) {
      return Err(
        "twin-cli state design requires '--from <stateN.json>', '--to <stateNext.json>', and '--scenarios <sc.json>'.",
      );
    }
    return Ok({
      kind: "state-design",
      root,
      fromPath,
      toPath,
      scenariosPath,
      ...(outPath !== undefined ? { outPath } : {}),
      human,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "delta-validate") {
    if (!statePath || !deltaPath || !filePath) {
      return Err(
        "twin-cli delta validate requires '--state <stateNext.json>', '--delta <delta.json>', and '--file <tsPath>'.",
      );
    }
    return Ok({
      kind: "delta-validate",
      root,
      statePath,
      deltaPath,
      filePath,
      ...(scenariosPath !== undefined ? { scenariosPath } : {}),
      ...(entityId !== undefined ? { entityId } : {}),
      human,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "drift-check") {
    if (!statePath || !spansPath) {
      return Err(
        "twin-cli drift check requires '--state <stateN.json>' and '--spans <live.json|jsonl>'.",
      );
    }
    return Ok({
      kind: "drift-check",
      root,
      statePath,
      spansPath,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "workspace-init") {
    return Ok({
      kind: "workspace-init",
      root,
      startWatcher,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "workspace-status") {
    return Ok({
      kind: "workspace-status",
      root,
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "workspace-check") {
    const targetFile = filePath ?? positionalPaths[0];
    if (!targetFile) {
      return Err("twin-cli workspace check requires '--file <path>' (or positional file path).");
    }
    return Ok({
      kind: "workspace-check",
      root,
      filePath: targetFile,
      ...(candidatePath !== undefined ? { candidatePath } : {}),
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "workspace-promote") {
    return Ok({
      kind: "workspace-promote",
      root,
      ...(deltaId !== undefined ? { deltaId } : {}),
      ...(toVersion !== undefined ? { toVersion } : {}),
      ...(rulesPath !== undefined ? { rulesPath } : {}),
      fromFiles: [...workspaceFiles, ...positionalPaths],
      stream,
      ...daemonOpts,
    });
  }

  if (sub === "workspace-design") {
    if (!taskPrompt || taskPrompt.trim().length === 0) {
      return Err("twin-cli workspace design requires '--task \"...\"'.");
    }
    return Ok({
      kind: "workspace-design",
      root,
      task: taskPrompt,
      ...(deltaId !== undefined ? { deltaId } : {}),
      targetFiles: [...workspaceFiles, ...positionalPaths],
      allowPorts,
      forbidPorts,
      requiredPorts,
      forbidSequentialLoopPorts,
      persist: persistDelta,
      human,
      stream,
      ...daemonOpts,
    });
  }

  // `gate`
  if (!preWrite) {
    return Err("twin-cli gate currently requires '--pre-write'.");
  }
  if (!filePath || !afterPath) {
    return Err("twin-cli gate --pre-write requires '--file <path>' and '--after <path>'.");
  }
  return Ok({
    kind: "gate",
    preWrite,
    root,
    filePath,
    ...(beforePath !== undefined ? { beforePath } : {}),
    afterPath,
    mode: gateMode,
    applyOnAllow,
    stream,
    ...daemonOpts,
  });
}

function readTargetFiles(
  root: string,
  rawPaths: readonly string[],
): Result<string, { readonly files: Record<string, string>; readonly relPaths: readonly string[] }> {
  const files: Record<string, string> = {};
  const relPaths: string[] = [];
  for (const p of rawPaths) {
    const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      return Err(`Target file not found: ${p}`);
    }
    const rel = relative(root, abs).replaceAll("\\", "/");
    const key = rel.startsWith("..") ? abs : rel;
    files[key] = readFileSync(abs, "utf8");
    relPaths.push(key);
  }
  return Ok({ files, relPaths });
}

function sha256Hex16(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function resolveDaemonTarget(cmd: DaemonCliOptions & { readonly root: string }): DaemonConnectionTarget {
  if (cmd.daemonUrl) return { url: cmd.daemonUrl };
  if (cmd.socketPath) return { socketPath: cmd.socketPath };
  return { socketPath: defaultDaemonSocketPath(cmd.root) };
}

function loadScenariosJson(absPath: string): Result<string, readonly VerificationScenario[]> {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    return Err(`Scenarios file not found: ${absPath}`);
  }
  try {
    const parsed = JSON.parse(readFileSync(absPath, "utf8")) as unknown;
    if (Array.isArray(parsed)) return Ok(parsed as readonly VerificationScenario[]);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { readonly scenarios?: unknown }).scenarios)
    ) {
      return Ok((parsed as { readonly scenarios: readonly VerificationScenario[] }).scenarios);
    }
    return Err("Invalid scenarios JSON: expected array or { scenarios: [...] }.");
  } catch (err: unknown) {
    return Err(`Invalid scenarios JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function loadDeltaAndScenarios(
  root: string,
  deltaPath: string,
  scenariosPath?: string,
): Result<string, { readonly delta: StateDelta; readonly scenarios: readonly VerificationScenario[] }> {
  const deltaAbs = isAbsolute(deltaPath) ? resolve(deltaPath) : resolve(root, deltaPath);
  if (!existsSync(deltaAbs) || !statSync(deltaAbs).isFile()) {
    return Err(`Delta file not found: ${deltaPath}`);
  }
  let rawDelta: unknown;
  try {
    rawDelta = JSON.parse(readFileSync(deltaAbs, "utf8"));
  } catch (err: unknown) {
    return Err(`Invalid delta JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  let delta: StateDelta;
  let bundledScenarios: readonly VerificationScenario[] | undefined;
  if (
    rawDelta !== null &&
    typeof rawDelta === "object" &&
    "delta" in rawDelta &&
    typeof (rawDelta as SerializedDeltaBundle).delta === "object"
  ) {
    const bundle = rawDelta as SerializedDeltaBundle;
    delta = bundle.delta;
    if (Array.isArray(bundle.scenarios)) bundledScenarios = bundle.scenarios;
  } else {
    delta = rawDelta as StateDelta;
  }

  if (scenariosPath) {
    const scAbs = isAbsolute(scenariosPath) ? resolve(scenariosPath) : resolve(root, scenariosPath);
    const scRes = loadScenariosJson(scAbs);
    if (scRes.tag === "Err") return scRes;
    return Ok({ delta, scenarios: scRes.value });
  }
  if (bundledScenarios) {
    return Ok({ delta, scenarios: bundledScenarios });
  }
  // Auto-discover sibling scenarios.json next to delta.json (e.g. .aileron/scenarios.json)
  const siblingSc = join(dirname(deltaAbs), "scenarios.json");
  if (existsSync(siblingSc) && statSync(siblingSc).isFile()) {
    const scRes = loadScenariosJson(siblingSc);
    if (scRes.tag === "Err") return scRes;
    return Ok({ delta, scenarios: scRes.value });
  }
  return Err(
    "Scenarios not embedded in delta.json and no --scenarios <path> or sibling scenarios.json found.",
  );
}

async function executeViaDaemon(
  cmd: Exclude<TwinCliCommand, TwinHelpCommand>,
  emit: (line: string) => void,
): Promise<TwinCliExecutionResult> {
  const target = resolveDaemonTarget(cmd);
  const ensured = await ensureAileronDaemon(target, { root: cmd.root });
  if (ensured.tag === "Err") {
    emit(JSON.stringify({ event: "error", error: ensured.error }));
    return { exitCode: 2, events: [] };
  }

  if (cmd.kind === "workspace-status") {
    const statusRes = await requestDaemonJson<DaemonWorkspaceStatusResponse>(
      target,
      `/v2/workspace/status?root=${encodeURIComponent(cmd.root)}`,
      "GET",
    );
    if (statusRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: statusRes.error }));
      return { exitCode: 2, events: [] };
    }
    const st = statusRes.value;
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-status",
      daemon: true,
      tsMs: 0,
      ok: st.initialized && st.totalViolations === 0,
      astParseCount: 0,
      stage1Ms: 0,
      stage2Ms: 0,
      totalMs: 0,
    };
    if (cmd.stream) {
      emit(JSON.stringify({ ...summaryEv, status: st }));
    } else {
      emit(JSON.stringify(st, null, 2));
    }
    return { exitCode: st.totalViolations > 0 ? 1 : 0, events: [summaryEv] };
  }

  let endpoint:
    | "/v1/audit"
    | "/v1/diff"
    | "/v1/what-if"
    | "/v1/gate"
    | "/v2/bootstrap"
    | "/v2/delta"
    | "/v2/validate"
    | "/v2/drift"
    | "/v2/workspace/init"
    | "/v2/workspace/check"
    | "/v2/workspace/promote"
    | "/v2/workspace/design";
  let payload: unknown;

  if (cmd.kind === "audit") {
    endpoint = "/v1/audit";
    payload = {
      root: cmd.root,
      paths: cmd.paths,
      specPaths: cmd.specPaths,
      scanMockOnlySpecs: cmd.scanMockOnlySpecs,
      ...(cmd.chaosModes !== undefined ? { chaosModes: cmd.chaosModes } : {}),
      fixedNowMs: cmd.fixedNowMs,
      hangTimeoutMs: cmd.hangTimeoutMs,
    };
  } else if (cmd.kind === "diff") {
    endpoint = "/v1/diff";
    payload = {
      root: cmd.root,
      beforePath: cmd.beforePath,
      afterPath: cmd.afterPath,
      specPaths: cmd.specPaths,
      fixedNowMs: cmd.fixedNowMs,
      hangTimeoutMs: cmd.hangTimeoutMs,
    };
  } else if (cmd.kind === "what-if") {
    endpoint = "/v1/what-if";
    payload = {
      root: cmd.root,
      ...(cmd.errorRate !== undefined ? { errorRate: cmd.errorRate } : {}),
      ...(cmd.p50Ms !== undefined ? { p50Ms: cmd.p50Ms } : {}),
      ...(cmd.p95Ms !== undefined ? { p95Ms: cmd.p95Ms } : {}),
      ...(cmd.p99Ms !== undefined ? { p99Ms: cmd.p99Ms } : {}),
      ...(cmd.poolMaxConnections !== undefined ? { poolMaxConnections: cmd.poolMaxConnections } : {}),
      ...(cmd.poolMaxPending !== undefined ? { poolMaxPending: cmd.poolMaxPending } : {}),
      ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
      ...(cmd.burstConcurrency !== undefined ? { burstConcurrency: cmd.burstConcurrency } : {}),
      ...(cmd.retriesPerRequest !== undefined ? { retriesPerRequest: cmd.retriesPerRequest } : {}),
      ...(cmd.seed !== undefined ? { seed: cmd.seed } : {}),
      fixedNowMs: cmd.fixedNowMs,
    };
  } else if (cmd.kind === "gate") {
    const afterAbs = isAbsolute(cmd.afterPath) ? resolve(cmd.afterPath) : resolve(cmd.root, cmd.afterPath);
    if (!existsSync(afterAbs) || !statSync(afterAbs).isFile()) {
      emit(JSON.stringify({ event: "error", error: `After file not found: ${cmd.afterPath}` }));
      return { exitCode: 2, events: [] };
    }
    const beforeSourcePath = cmd.beforePath ?? cmd.filePath;
    const beforeAbs = isAbsolute(beforeSourcePath)
      ? resolve(beforeSourcePath)
      : resolve(cmd.root, beforeSourcePath);
    const contentBefore =
      existsSync(beforeAbs) && statSync(beforeAbs).isFile()
        ? readFileSync(beforeAbs, "utf8")
        : "";
    const contentAfter = readFileSync(afterAbs, "utf8");
    endpoint = "/v1/gate";
    payload = {
      root: cmd.root,
      editedFile: cmd.filePath,
      contentBefore,
      contentAfter,
      mode: cmd.mode,
      applyOnAllow: cmd.applyOnAllow,
    };
  } else if (cmd.kind === "state-bootstrap") {
    const spansAbs = isAbsolute(cmd.spansPath) ? resolve(cmd.spansPath) : resolve(cmd.root, cmd.spansPath);
    if (!existsSync(spansAbs) || !statSync(spansAbs).isFile()) {
      emit(JSON.stringify({ event: "error", error: `Spans file not found: ${cmd.spansPath}` }));
      return { exitCode: 2, events: [] };
    }
    endpoint = "/v2/bootstrap";
    payload = { spans: readFileSync(spansAbs, "utf8"), version: cmd.version };
  } else if (cmd.kind === "state-design") {
    const fromAbs = isAbsolute(cmd.fromPath) ? resolve(cmd.fromPath) : resolve(cmd.root, cmd.fromPath);
    const toAbs = isAbsolute(cmd.toPath) ? resolve(cmd.toPath) : resolve(cmd.root, cmd.toPath);
    const scAbs = isAbsolute(cmd.scenariosPath) ? resolve(cmd.scenariosPath) : resolve(cmd.root, cmd.scenariosPath);
    if (!existsSync(fromAbs) || !existsSync(toAbs)) {
      emit(JSON.stringify({ event: "error", error: "State file (--from or --to) not found." }));
      return { exitCode: 2, events: [] };
    }
    const fromSt = deserializeFormalState(readFileSync(fromAbs, "utf8"));
    const toSt = deserializeFormalState(readFileSync(toAbs, "utf8"));
    const scRes = loadScenariosJson(scAbs);
    if (fromSt.tag === "Err" || toSt.tag === "Err" || scRes.tag === "Err") {
      const err =
        fromSt.tag === "Err" ? fromSt.error : toSt.tag === "Err" ? toSt.error : (scRes as { error: string }).error;
      emit(JSON.stringify({ event: "error", error: err }));
      return { exitCode: 2, events: [] };
    }
    endpoint = "/v2/delta";
    payload = { fromState: fromSt.value, toState: toSt.value, scenarios: scRes.value };
  } else if (cmd.kind === "delta-validate") {
    const stateAbs = isAbsolute(cmd.statePath) ? resolve(cmd.statePath) : resolve(cmd.root, cmd.statePath);
    const fileAbs = isAbsolute(cmd.filePath) ? resolve(cmd.filePath) : resolve(cmd.root, cmd.filePath);
    if (!existsSync(stateAbs) || !existsSync(fileAbs)) {
      emit(JSON.stringify({ event: "error", error: "State or candidate file not found." }));
      return { exitCode: 2, events: [] };
    }
    const stRes = deserializeFormalState(readFileSync(stateAbs, "utf8"));
    const dsRes = loadDeltaAndScenarios(cmd.root, cmd.deltaPath, cmd.scenariosPath);
    if (stRes.tag === "Err" || dsRes.tag === "Err") {
      const err = stRes.tag === "Err" ? stRes.error : (dsRes as { error: string }).error;
      emit(JSON.stringify({ event: "error", error: err }));
      return { exitCode: 2, events: [] };
    }
    endpoint = "/v2/validate";
    payload = {
      root: cmd.root,
      stateNext: stRes.value,
      delta: dsRes.value.delta,
      scenarios: dsRes.value.scenarios,
      filePath: cmd.filePath,
      source: readFileSync(fileAbs, "utf8"),
      ...(cmd.entityId !== undefined ? { entityId: cmd.entityId } : {}),
    };
  } else if (cmd.kind === "workspace-init") {
    endpoint = "/v2/workspace/init";
    payload = {
      workspaceRoot: cmd.root,
      startWatcher: cmd.startWatcher,
      stream: true,
    };
  } else if (cmd.kind === "workspace-check") {
    let candidateSource: string | undefined;
    if (cmd.candidatePath) {
      const candAbs = isAbsolute(cmd.candidatePath)
        ? resolve(cmd.candidatePath)
        : resolve(cmd.root, cmd.candidatePath);
      if (!existsSync(candAbs) || !statSync(candAbs).isFile()) {
        emit(JSON.stringify({ event: "error", error: `Candidate file not found: ${cmd.candidatePath}` }));
        return { exitCode: 2, events: [] };
      }
      candidateSource = readFileSync(candAbs, "utf8");
    }
    endpoint = "/v2/workspace/check";
    payload = {
      workspaceRoot: cmd.root,
      filePath: cmd.filePath,
      ...(candidateSource !== undefined ? { candidateSource } : {}),
      stream: true,
    };
  } else if (cmd.kind === "workspace-promote") {
    let rules: readonly PromoteRuleInput[] | undefined;
    if (cmd.rulesPath) {
      const rulesAbs = isAbsolute(cmd.rulesPath)
        ? resolve(cmd.rulesPath)
        : resolve(cmd.root, cmd.rulesPath);
      if (!existsSync(rulesAbs) || !statSync(rulesAbs).isFile()) {
        emit(JSON.stringify({ event: "error", error: `Rules file not found: ${cmd.rulesPath}` }));
        return { exitCode: 2, events: [] };
      }
      try {
        const parsedRules = JSON.parse(readFileSync(rulesAbs, "utf8")) as unknown;
        rules = Array.isArray(parsedRules)
          ? (parsedRules as readonly PromoteRuleInput[])
          : ((parsedRules as { readonly rules?: readonly PromoteRuleInput[] }).rules ?? []);
      } catch (err: unknown) {
        emit(
          JSON.stringify({
            event: "error",
            error: `Invalid rules JSON: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        return { exitCode: 2, events: [] };
      }
    }
    endpoint = "/v2/workspace/promote";
    payload = {
      workspaceRoot: cmd.root,
      ...(cmd.deltaId !== undefined ? { deltaId: cmd.deltaId } : {}),
      ...(cmd.toVersion !== undefined ? { toVersion: cmd.toVersion } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(cmd.fromFiles.length > 0 ? { fromFiles: cmd.fromFiles } : {}),
      stream: true,
    };
  } else if (cmd.kind === "workspace-design") {
    endpoint = "/v2/workspace/design";
    payload = {
      workspaceRoot: cmd.root,
      task: cmd.task,
      ...(cmd.deltaId !== undefined ? { deltaId: cmd.deltaId } : {}),
      ...(cmd.targetFiles.length > 0 ? { targetFiles: cmd.targetFiles } : {}),
      ...(cmd.allowPorts.length > 0 ? { allowPorts: cmd.allowPorts } : {}),
      ...(cmd.forbidPorts.length > 0 ? { forbidPorts: cmd.forbidPorts } : {}),
      ...(cmd.requiredPorts.length > 0 ? { requiredPorts: cmd.requiredPorts } : {}),
      ...(cmd.forbidSequentialLoopPorts.length > 0
        ? { forbidSequentialLoopPorts: cmd.forbidSequentialLoopPorts }
        : {}),
      persist: cmd.persist,
      stream: true,
    };
  } else {
    const stateAbs = isAbsolute(cmd.statePath) ? resolve(cmd.statePath) : resolve(cmd.root, cmd.statePath);
    const spansAbs = isAbsolute(cmd.spansPath) ? resolve(cmd.spansPath) : resolve(cmd.root, cmd.spansPath);
    if (!existsSync(stateAbs) || !existsSync(spansAbs)) {
      emit(JSON.stringify({ event: "error", error: "State or live spans file not found." }));
      return { exitCode: 2, events: [] };
    }
    const stRes = deserializeFormalState(readFileSync(stateAbs, "utf8"));
    if (stRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: stRes.error }));
      return { exitCode: 2, events: [] };
    }
    endpoint = "/v2/drift";
    payload = { state: stRes.value, spans: readFileSync(spansAbs, "utf8") };
  }

  const events: TwinStreamEvent[] = [];
  const rawFrames: Record<string, unknown>[] = [];
  const res = await requestDaemonNdjson(target, endpoint, payload, (frame, rawLine) => {
    rawFrames.push(frame);
    events.push(frame as unknown as TwinStreamEvent);
    if (cmd.stream) {
      emit(rawLine);
    }
  });
  if (res.tag === "Err") {
    emit(JSON.stringify({ event: "error", error: res.error }));
    return { exitCode: 2, events };
  }

  const last = events[events.length - 1];
  const lastRaw = rawFrames[rawFrames.length - 1];

  if (cmd.kind === "state-bootstrap" && cmd.outPath && lastRaw?.state) {
    const outAbs = isAbsolute(cmd.outPath) ? resolve(cmd.outPath) : resolve(cmd.root, cmd.outPath);
    mkdirSync(dirname(outAbs), { recursive: true });
    writeFileSync(outAbs, serializeFormalState(lastRaw.state as never), "utf8");
  }
  if (cmd.kind === "state-design" && cmd.outPath && lastRaw?.delta) {
    const outAbs = isAbsolute(cmd.outPath) ? resolve(cmd.outPath) : resolve(cmd.root, cmd.outPath);
    mkdirSync(dirname(outAbs), { recursive: true });
    const bundle: SerializedDeltaBundle = {
      stateNextVersion: (lastRaw.delta as StateDelta).toVersion,
      delta: lastRaw.delta as StateDelta,
      scenarios: (lastRaw.scenarios as readonly VerificationScenario[]) ?? [],
    };
    writeFileSync(outAbs, JSON.stringify(bundle, null, 2) + "\n", "utf8");
  }

  if (!cmd.stream) {
    if (
      (cmd.kind === "state-design" || cmd.kind === "delta-validate") &&
      cmd.human &&
      last?.event === "summary" &&
      last.portTraceCard
    ) {
      emit(last.portTraceCard);
    } else if (
      cmd.kind === "workspace-design" &&
      cmd.human &&
      lastRaw?.contract &&
      typeof (lastRaw.contract as Partial<WorkspaceDesignContract>).humanSummary === "string"
    ) {
      emit((lastRaw.contract as WorkspaceDesignContract).humanSummary);
    } else {
      emit(JSON.stringify({ summary: last ?? null, events }, null, 2));
    }
  }

  if (cmd.kind === "audit" && cmd.failOnFindings && last?.event === "summary" && !last.ok) {
    return { exitCode: 1, events };
  }
  if (cmd.kind === "gate" && last?.event === "summary" && last.decision === "block") {
    return { exitCode: 1, events };
  }
  if (cmd.kind === "delta-validate" && last?.event === "summary" && !last.ok) {
    return { exitCode: 1, events };
  }
  if (cmd.kind === "workspace-check" && last?.event === "summary" && !last.ok) {
    return { exitCode: 1, events };
  }
  if (cmd.kind === "drift-check" && last?.event === "summary" && last.driftDetected) {
    return { exitCode: 3, events };
  }
  return { exitCode: 0, events };
}

/**
 * Executes a parsed twin-cli command, invoking `emit` for every NDJSON event in order.
 */
export async function executeTwinCliCommand(
  cmd: TwinCliCommand,
  emit: (line: string) => void,
  sharedCache?: AstMerkleCache,
): Promise<TwinCliExecutionResult> {
  if (cmd.kind === "help") {
    emit(formatTwinCliUsage());
    return { exitCode: 0, events: [] };
  }

  if (cmd.useDaemon) {
    return executeViaDaemon(cmd, emit);
  }

  const tStart = performance.now();
  const astCache = sharedCache ?? new AstMerkleCache();
  const astParsesBefore = astCache.parseCount;
  const events: TwinStreamEvent[] = [];

  const pushEvent = (ev: TwinStreamEvent): void => {
    events.push(ev);
    if (cmd.stream) {
      emit(JSON.stringify(ev));
    }
  };

  if (cmd.kind === "audit") {
    const loadedRes = readTargetFiles(cmd.root, cmd.paths);
    if (loadedRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: loadedRes.error }));
      return { exitCode: 2, events };
    }
    const { files, relPaths } = loadedRes.value;

    const s1T0 = performance.now();
    const merkleRoots: Record<string, string> = {};
    let unsettledPromises = 0;
    let paramMutations = 0;
    let lossyClones = 0;
    for (const [fk, src] of Object.entries(files)) {
      if (!TS_EXT_RE.test(fk)) continue;
      const snap = astCache.getOrParse(`${fk}:${sha256Hex16(src)}`, src);
      merkleRoots[fk] = computePerTestSliceRoot(snap, []);
      unsettledPromises += detectUnsettledCallbackPromisesInSource(fk, src).length;
      paramMutations += detectParamMutationsInSource(fk, src).length;
      lossyClones += detectLossyClonesInSource(fk, src).length;
    }
    let stage1MockOnlyCount = 0;
    if (cmd.scanMockOnlySpecs && cmd.specPaths.length > 0) {
      for (const rawSpec of cmd.specPaths) {
        const specAbs = isAbsolute(rawSpec) ? resolve(rawSpec) : resolve(cmd.root, rawSpec);
        if (!existsSync(specAbs) || !statSync(specAbs).isFile()) continue;
        const specRep = detectMockOnlySpec(specAbs, readFileSync(specAbs, "utf8"));
        if (specRep.isMockOnly) stage1MockOnlyCount++;
      }
    }
    const staticAstCount = unsettledPromises + paramMutations + lossyClones;
    const staticRes = runBehavioralAudit(files, undefined, undefined, {
      workspaceRoot: cmd.root,
    });
    const staticCount =
      staticRes.tag === "Ok"
        ? staticRes.value.auditFindings.length +
          staticRes.value.ioWorldFindings.length +
          staticRes.value.diskSchemaFindings.length +
          staticRes.value.chaosFindings.length +
          staticAstCount
        : staticAstCount;
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    pushEvent({
      event: "stage1",
      command: "audit",
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: Object.keys(files).length,
      merkleRoots,
      stage1Hotspots: staticCount,
      stage1Ms,
      stage1AstChecks: {
        unsettledPromises,
        paramMutations,
        lossyClones,
      },
      ...(cmd.scanMockOnlySpecs && cmd.specPaths.length > 0
        ? { stage1MockOnlyCount }
        : {}),
    });

    const s2T0 = performance.now();
    const report: HybridAuditReport = await runHybridVerification({
      workspaceRoot: cmd.root,
      files,
      targetPaths: relPaths,
      ...(cmd.specPaths.length > 0 ? { specPaths: cmd.specPaths } : {}),
      ...(cmd.chaosModes !== undefined ? { chaosModes: cmd.chaosModes } : {}),
      scanMockOnlySpecs: cmd.scanMockOnlySpecs,
      fixedNowMs: cmd.fixedNowMs,
      hangTimeoutMs: cmd.hangTimeoutMs,
      astCache,
    });
    const stage2Ms = Number((performance.now() - s2T0).toFixed(2));

    for (const f of report.confirmed) {
      pushEvent({
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "confirmed",
        payload: f,
      });
    }
    for (const r of report.refutedStaticFps) {
      pushEvent({
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "refuted",
        payload: r,
      });
    }
    for (const d of report.dynamicOnly) {
      pushEvent({
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "dynamic-only",
        payload: d,
      });
    }
    for (const p of report.staticPassThrough) {
      pushEvent({
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "static-pass-through",
        payload: p,
      });
    }
    for (const m of report.mockOnlySpecs) {
      pushEvent({
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "mock-only",
        payload: m,
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    const hasFindings = report.confirmed.length > 0 || report.dynamicOnly.length > 0;
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "audit",
      tsMs: totalMs,
      ok: !hasFindings,
      confirmedCount: report.confirmed.length,
      refutedStaticFpCount: report.refutedStaticFps.length,
      dynamicOnlyCount: report.dynamicOnly.length,
      staticPassThroughCount: report.staticPassThrough.length,
      mockOnlySpecCount: report.mockOnlySpecs.length,
      airGapBlockedCount: report.airGapBlockedCount,
      astParseCount: astCache.parseCount - astParsesBefore,
      stage1Ms,
      stage2Ms,
      totalMs,
    };
    pushEvent(summaryEv);

    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, report }, null, 2));
    }

    return {
      exitCode: cmd.failOnFindings && hasFindings ? 1 : 0,
      events,
    };
  }

  if (cmd.kind === "what-if") {
    const s1T0 = performance.now();
    const prod = loadProdWorldModel(cmd.root);
    const sim = await runDaemonWhatIfSimulation(
      {
        root: cmd.root,
        ...(cmd.errorRate !== undefined ? { errorRate: cmd.errorRate } : {}),
        ...(cmd.p50Ms !== undefined ? { p50Ms: cmd.p50Ms } : {}),
        ...(cmd.p95Ms !== undefined ? { p95Ms: cmd.p95Ms } : {}),
        ...(cmd.p99Ms !== undefined ? { p99Ms: cmd.p99Ms } : {}),
        ...(cmd.poolMaxConnections !== undefined ? { poolMaxConnections: cmd.poolMaxConnections } : {}),
        ...(cmd.poolMaxPending !== undefined ? { poolMaxPending: cmd.poolMaxPending } : {}),
        ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
        ...(cmd.burstConcurrency !== undefined ? { burstConcurrency: cmd.burstConcurrency } : {}),
        ...(cmd.retriesPerRequest !== undefined ? { retriesPerRequest: cmd.retriesPerRequest } : {}),
        ...(cmd.seed !== undefined ? { seed: cmd.seed } : {}),
        fixedNowMs: cmd.fixedNowMs,
      },
      prod,
    );
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    pushEvent({
      event: "stage1",
      command: "what-if",
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: sim.poolReport.anomalies.length,
      stage1Ms,
      poolSaturated: sim.schedule.poolSaturated,
      rankedModes: sim.schedule.rankedModes,
    });

    for (const anomaly of sim.poolReport.anomalies) {
      pushEvent({
        event: "witness",
        command: "what-if",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "what-if-finding",
        payload: anomaly,
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "what-if",
      tsMs: totalMs,
      ok: sim.poolReport.anomalies.length === 0,
      astParseCount: 0,
      stage1Ms,
      stage2Ms: 0,
      totalMs,
      poolSummary: {
        completedRequests: sim.poolReport.metrics.succeededRequests,
        failedRequests: sim.poolReport.metrics.failedRequests,
        peakActiveConnections: sim.poolReport.metrics.peakActiveConnections,
        peakQueueDepth: sim.poolReport.metrics.peakQueueDepth,
        retryAmplificationFactor: sim.poolReport.metrics.retryAmplificationFactor,
        virtualElapsedMs: sim.poolReport.metrics.virtualElapsedMs,
        wallElapsedMs: sim.poolReport.metrics.wallClockMs,
        findingsCount: sim.poolReport.anomalies.length,
      },
    };
    pushEvent(summaryEv);

    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, schedule: sim.schedule, poolReport: sim.poolReport }, null, 2));
    }

    return { exitCode: 0, events };
  }

  if (cmd.kind === "gate") {
    const afterAbs = isAbsolute(cmd.afterPath) ? resolve(cmd.afterPath) : resolve(cmd.root, cmd.afterPath);
    if (!existsSync(afterAbs) || !statSync(afterAbs).isFile()) {
      emit(JSON.stringify({ event: "error", error: `After file not found: ${cmd.afterPath}` }));
      return { exitCode: 2, events };
    }
    const beforeSourcePath = cmd.beforePath ?? cmd.filePath;
    const beforeAbs = isAbsolute(beforeSourcePath)
      ? resolve(beforeSourcePath)
      : resolve(cmd.root, beforeSourcePath);
    const contentBefore =
      existsSync(beforeAbs) && statSync(beforeAbs).isFile()
        ? readFileSync(beforeAbs, "utf8")
        : "";
    const contentAfter = readFileSync(afterAbs, "utf8");

    const cas = new LocalCasStore();
    const tx = cas.beginTransaction(cmd.filePath, contentBefore, contentAfter);

    const s1T0 = performance.now();
    const gateRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: cmd.root,
      editedFile: cmd.filePath,
      contentBefore,
      contentAfter,
      mode: cmd.mode,
    });
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    let committed = false;
    if (gateRes.decision === "block") {
      cas.rollback(tx.txId);
    } else if (cmd.kind === "gate") {
      cas.commit(tx.txId);
      committed = true;
      if (cmd.applyOnAllow) {
        const targetAbs = isAbsolute(cmd.filePath) ? resolve(cmd.filePath) : resolve(cmd.root, cmd.filePath);
        writeFileSync(targetAbs, contentAfter, "utf8");
      }
    }

    pushEvent({
      event: "stage1",
      command: "gate",
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: 1,
      merkleRoots: { [cmd.filePath]: tx.afterHash.slice(0, 16) },
      stage1Hotspots: gateRes.blockingReasons.length + gateRes.warningReasons.length,
      stage1Ms,
      decision: gateRes.decision,
    });

    for (const reason of gateRes.blockingReasons) {
      pushEvent({
        event: "witness",
        command: "gate",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "gate-block",
        payload: { reason, editedFile: cmd.filePath },
      });
    }
    for (const reason of gateRes.warningReasons) {
      pushEvent({
        event: "witness",
        command: "gate",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "gate-warn",
        payload: { reason, editedFile: cmd.filePath },
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "gate",
      tsMs: totalMs,
      ok: gateRes.decision !== "block",
      decision: gateRes.decision,
      committed,
      txId: tx.txId,
      casBeforeHash: tx.beforeHash,
      casAfterHash: tx.afterHash,
      blockingCount: gateRes.blockingReasons.length,
      warningCount: gateRes.warningReasons.length,
      feedback: formatBehavioralGateFeedback(gateRes),
      astParseCount: 0,
      stage1Ms,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);

    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, gate: gateRes }, null, 2));
    }

    return {
      exitCode: gateRes.decision === "block" ? 1 : 0,
      events,
    };
  }

  if (cmd.kind === "state-bootstrap") {
    const spansAbs = isAbsolute(cmd.spansPath) ? resolve(cmd.spansPath) : resolve(cmd.root, cmd.spansPath);
    if (!existsSync(spansAbs) || !statSync(spansAbs).isFile()) {
      emit(JSON.stringify({ event: "error", error: `Spans file not found: ${cmd.spansPath}` }));
      return { exitCode: 2, events };
    }
    const parsedSpans = parseTelemetrySpans(readFileSync(spansAbs, "utf8"));
    if (parsedSpans.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: parsedSpans.error }));
      return { exitCode: 2, events };
    }
    const s1T0 = performance.now();
    const { skeleton, state } = buildSerializedState0FromSpans(parsedSpans.value, cmd.version);
    if (cmd.outPath) {
      const outAbs = isAbsolute(cmd.outPath) ? resolve(cmd.outPath) : resolve(cmd.root, cmd.outPath);
      mkdirSync(dirname(outAbs), { recursive: true });
      writeFileSync(outAbs, serializeFormalState(state), "utf8");
    }
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    pushEvent({
      event: "stage1",
      command: "state-bootstrap",
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: Object.keys(skeleton.ports).length,
      stage1Ms: totalMs,
      portsCount: Object.keys(skeleton.ports).length,
      entitiesCount: Object.keys(state.entities).length,
    });
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "state-bootstrap",
      tsMs: totalMs,
      ok: true,
      ...(cmd.outPath ? { outPath: cmd.outPath } : {}),
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, skeleton, state }, null, 2));
    }
    return { exitCode: 0, events };
  }

  if (cmd.kind === "state-design") {
    const fromAbs = isAbsolute(cmd.fromPath) ? resolve(cmd.fromPath) : resolve(cmd.root, cmd.fromPath);
    const toAbs = isAbsolute(cmd.toPath) ? resolve(cmd.toPath) : resolve(cmd.root, cmd.toPath);
    const scAbs = isAbsolute(cmd.scenariosPath) ? resolve(cmd.scenariosPath) : resolve(cmd.root, cmd.scenariosPath);
    if (!existsSync(fromAbs) || !existsSync(toAbs)) {
      emit(JSON.stringify({ event: "error", error: "State file (--from or --to) not found." }));
      return { exitCode: 2, events };
    }
    const fromSt = deserializeFormalState(readFileSync(fromAbs, "utf8"));
    const toSt = deserializeFormalState(readFileSync(toAbs, "utf8"));
    const scRes = loadScenariosJson(scAbs);
    if (fromSt.tag === "Err" || toSt.tag === "Err" || scRes.tag === "Err") {
      const err =
        fromSt.tag === "Err" ? fromSt.error : toSt.tag === "Err" ? toSt.error : (scRes as { error: string }).error;
      emit(JSON.stringify({ event: "error", error: err }));
      return { exitCode: 2, events };
    }
    const s1T0 = performance.now();
    const matPrev = materializeFormalState(fromSt.value);
    const matNext = materializeFormalState(toSt.value);
    if (matPrev.tag === "Err" || matNext.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: matPrev.tag === "Err" ? matPrev.error : (matNext as { error: string }).error }));
      return { exitCode: 2, events };
    }
    const deltaRes = computeStateDelta(matPrev.value, matNext.value, scRes.value);
    if (deltaRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: JSON.stringify(deltaRes.error) }));
      return { exitCode: 2, events };
    }
    const delta = deltaRes.value;
    const card = formatPortTraceCard(delta);
    if (cmd.outPath) {
      const outAbs = isAbsolute(cmd.outPath) ? resolve(cmd.outPath) : resolve(cmd.root, cmd.outPath);
      mkdirSync(dirname(outAbs), { recursive: true });
      const bundle: SerializedDeltaBundle = {
        stateNextVersion: delta.toVersion,
        delta,
        scenarios: scRes.value,
      };
      writeFileSync(outAbs, JSON.stringify(bundle, null, 2) + "\n", "utf8");
    }
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    pushEvent({
      event: "stage1",
      command: "state-design",
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: delta.requiredTraceDeltas.length,
      stage1Ms: totalMs,
      requiredDeltasCount: delta.requiredTraceDeltas.length,
      preservedInvariantsCount: delta.preservedInvariants.length,
    });
    for (const d of delta.requiredTraceDeltas) {
      pushEvent({
        event: "witness",
        command: "state-design",
        tsMs: totalMs,
        category: "v2-required-delta",
        payload: d,
      });
    }
    for (const inv of delta.preservedInvariants) {
      pushEvent({
        event: "witness",
        command: "state-design",
        tsMs: totalMs,
        category: "v2-locked-invariant",
        payload: inv,
      });
    }
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "state-design",
      tsMs: totalMs,
      ok: true,
      portTraceCard: card,
      ...(cmd.outPath ? { outPath: cmd.outPath } : {}),
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(cmd.human ? card : JSON.stringify({ summary: summaryEv, delta, scenarios: scRes.value }, null, 2));
    }
    return { exitCode: 0, events };
  }

  if (cmd.kind === "delta-validate") {
    const stateAbs = isAbsolute(cmd.statePath) ? resolve(cmd.statePath) : resolve(cmd.root, cmd.statePath);
    const fileAbs = isAbsolute(cmd.filePath) ? resolve(cmd.filePath) : resolve(cmd.root, cmd.filePath);
    if (!existsSync(stateAbs) || !existsSync(fileAbs)) {
      emit(JSON.stringify({ event: "error", error: "State or candidate file not found." }));
      return { exitCode: 2, events };
    }
    const stRes = deserializeFormalState(readFileSync(stateAbs, "utf8"));
    const dsRes = loadDeltaAndScenarios(cmd.root, cmd.deltaPath, cmd.scenariosPath);
    if (stRes.tag === "Err" || dsRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: stRes.tag === "Err" ? stRes.error : (dsRes as { error: string }).error }));
      return { exitCode: 2, events };
    }
    const s1T0 = performance.now();
    const candidateSrc = readFileSync(fileAbs, "utf8");
    const valRes = validateTsFileAgainstDelta(
      stRes.value,
      dsRes.value.delta,
      dsRes.value.scenarios,
      candidateSrc,
      cmd.filePath,
      cmd.entityId,
    );
    if (valRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: valRes.error }));
      return { exitCode: 2, events };
    }
    const conformance = valRes.value;
    const card = formatPortTraceCard(dsRes.value.delta, conformance);
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    pushEvent({
      event: "stage1",
      command: "delta-validate",
      tsMs: totalMs,
      filesCount: 1,
      merkleRoots: { [cmd.filePath]: sha256Hex16(candidateSrc) },
      stage1Hotspots: conformance.mismatches.length,
      stage1Ms: totalMs,
      passed: conformance.passed,
    });
    for (const m of conformance.mismatches) {
      pushEvent({
        event: "witness",
        command: "delta-validate",
        tsMs: totalMs,
        category: m.category,
        payload: m,
      });
    }
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "delta-validate",
      tsMs: totalMs,
      ok: conformance.passed,
      passed: conformance.passed,
      checkedDeltas: conformance.checkedDeltas,
      checkedInvariants: conformance.checkedInvariants,
      mismatchesCount: conformance.mismatches.length,
      portTraceCard: card,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(cmd.human ? card : JSON.stringify({ summary: summaryEv, conformance }, null, 2));
    }
    return { exitCode: conformance.passed ? 0 : 1, events };
  }

  if (cmd.kind === "drift-check") {
    const stateAbs = isAbsolute(cmd.statePath) ? resolve(cmd.statePath) : resolve(cmd.root, cmd.statePath);
    const spansAbs = isAbsolute(cmd.spansPath) ? resolve(cmd.spansPath) : resolve(cmd.root, cmd.spansPath);
    if (!existsSync(stateAbs) || !existsSync(spansAbs)) {
      emit(JSON.stringify({ event: "error", error: "State or live spans file not found." }));
      return { exitCode: 2, events };
    }
    const stRes = deserializeFormalState(readFileSync(stateAbs, "utf8"));
    const spRes = parseTelemetrySpans(readFileSync(spansAbs, "utf8"));
    if (stRes.tag === "Err" || spRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: stRes.tag === "Err" ? stRes.error : (spRes as { error: string }).error }));
      return { exitCode: 2, events };
    }
    const s1T0 = performance.now();
    const signals = checkSerializedStateDrift(stRes.value, spRes.value);
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    pushEvent({
      event: "stage1",
      command: "drift-check",
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: signals.length,
      stage1Ms: totalMs,
      driftCount: signals.length,
    });
    for (const sig of signals) {
      pushEvent({
        event: "witness",
        command: "drift-check",
        tsMs: totalMs,
        category: "v2-drift",
        payload: sig,
      });
    }
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "drift-check",
      tsMs: totalMs,
      ok: signals.length === 0,
      driftDetected: signals.length > 0,
      driftCount: signals.length,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, signals }, null, 2));
    }
    return { exitCode: signals.length > 0 ? 3 : 0, events };
  }

  if (cmd.kind === "workspace-init") {
    const initRes = initWorkspaceState(cmd.root);
    if (initRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: initRes.error }));
      return { exitCode: 2, events };
    }
    const val = initRes.value;
    pushEvent({
      event: "stage1",
      command: "workspace-init",
      tsMs: val.durationMs,
      filesCount: val.filesScanned,
      merkleRoots: {},
      stage1Hotspots: val.portsCount,
      stage1Ms: val.durationMs,
      portsCount: val.portsCount,
      entitiesCount: val.entitiesCount,
    });
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-init",
      tsMs: val.durationMs,
      ok: true,
      outPath: val.statePath,
      astParseCount: astCache.parseCount - astParsesBefore,
      stage1Ms: val.durationMs,
      stage2Ms: 0,
      totalMs: val.durationMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, workspace: val }, null, 2));
    }
    return { exitCode: 0, events };
  }

  if (cmd.kind === "workspace-status") {
    const s1T0 = performance.now();
    const stRes = loadWorkspaceState(cmd.root);
    const invRes = loadWorkspaceInvariants(cmd.root);
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    const statusObj = {
      ok: true,
      workspaceRoot: resolve(cmd.root),
      initialized: stRes.tag === "Ok" && invRes.tag === "Ok",
      stateVersion: invRes.tag === "Ok" ? invRes.value.stateVersion : null,
      filesScanned: stRes.tag === "Ok" ? stRes.value.filesScanned : 0,
      portsCount: stRes.tag === "Ok" ? stRes.value.portsCount : 0,
      portsByKind: stRes.tag === "Ok" ? stRes.value.portsByKind : {},
      entitiesCount: stRes.tag === "Ok" ? stRes.value.entitiesCount : 0,
      invariantsCount: invRes.tag === "Ok" ? invRes.value.rules.length : 0,
      watcherActive: false,
      lastRecomputeMs: 0,
      recomputeCount: 0,
      totalViolations: 0,
      violationsByFile: {},
    };
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-status",
      tsMs: totalMs,
      ok: statusObj.initialized,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify(statusObj, null, 2));
    }
    return { exitCode: 0, events };
  }

  if (cmd.kind === "workspace-check") {
    let candidateSource: string | undefined;
    if (cmd.candidatePath) {
      const candAbs = isAbsolute(cmd.candidatePath)
        ? resolve(cmd.candidatePath)
        : resolve(cmd.root, cmd.candidatePath);
      if (!existsSync(candAbs) || !statSync(candAbs).isFile()) {
        emit(JSON.stringify({ event: "error", error: `Candidate file not found: ${cmd.candidatePath}` }));
        return { exitCode: 2, events };
      }
      candidateSource = readFileSync(candAbs, "utf8");
    }
    const checkRes = evaluateFileAgainstWorkspaceInvariants(
      cmd.root,
      cmd.filePath,
      candidateSource,
      astCache,
    );
    if (checkRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: checkRes.error }));
      return { exitCode: 2, events };
    }
    const val = checkRes.value;
    pushEvent({
      event: "stage1",
      command: "workspace-check",
      tsMs: val.durationMs,
      filesCount: 1,
      merkleRoots: { [val.filePath]: val.contentHash.slice(0, 16) },
      stage1Hotspots: val.violations.length,
      stage1Ms: val.durationMs,
      passed: val.passed,
      merkleUnchanged: val.cacheHit,
    });
    for (const v of val.violations) {
      pushEvent({
        event: "witness",
        command: "workspace-check",
        tsMs: val.durationMs,
        category: "workspace-violation",
        payload: v,
      });
    }
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-check",
      tsMs: val.durationMs,
      ok: val.passed,
      passed: val.passed,
      mismatchesCount: val.violations.length,
      merkleReused: val.cacheHit,
      astParseCount: astCache.parseCount - astParsesBefore,
      stage1Ms: val.durationMs,
      stage2Ms: 0,
      totalMs: val.durationMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, check: val }, null, 2));
    }
    return { exitCode: val.passed ? 0 : 1, events };
  }

  if (cmd.kind === "workspace-promote") {
    let rules: readonly PromoteRuleInput[] | undefined;
    if (cmd.rulesPath) {
      const rulesAbs = isAbsolute(cmd.rulesPath)
        ? resolve(cmd.rulesPath)
        : resolve(cmd.root, cmd.rulesPath);
      if (!existsSync(rulesAbs) || !statSync(rulesAbs).isFile()) {
        emit(JSON.stringify({ event: "error", error: `Rules file not found: ${cmd.rulesPath}` }));
        return { exitCode: 2, events };
      }
      try {
        const parsed = JSON.parse(readFileSync(rulesAbs, "utf8")) as unknown;
        rules = Array.isArray(parsed)
          ? (parsed as readonly PromoteRuleInput[])
          : ((parsed as { readonly rules?: readonly PromoteRuleInput[] }).rules ?? []);
      } catch (err: unknown) {
        emit(
          JSON.stringify({
            event: "error",
            error: `Invalid rules JSON: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        return { exitCode: 2, events };
      }
    }
    const promoRes = promoteApprovedDeltaToInvariants(cmd.root, {
      ...(cmd.deltaId !== undefined ? { deltaId: cmd.deltaId } : {}),
      ...(cmd.toVersion !== undefined ? { toVersion: cmd.toVersion } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(cmd.fromFiles.length > 0 ? { fromFiles: cmd.fromFiles } : {}),
    });
    if (promoRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: promoRes.error }));
      return { exitCode: 2, events };
    }
    const val = promoRes.value;
    pushEvent({
      event: "stage1",
      command: "workspace-promote",
      tsMs: val.durationMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: val.rulesAddedOrUpdated,
      stage1Ms: val.durationMs,
    });
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-promote",
      tsMs: val.durationMs,
      ok: true,
      outPath: val.invariantsPath,
      astParseCount: 0,
      stage1Ms: val.durationMs,
      stage2Ms: 0,
      totalMs: val.durationMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(JSON.stringify({ summary: summaryEv, promotion: val }, null, 2));
    }
    return { exitCode: 0, events };
  }

  if (cmd.kind === "workspace-design") {
    const s1T0 = performance.now();
    const designRes = designWorkspaceStateDeltaSafe({
      workspaceRoot: cmd.root,
      task: cmd.task,
      ...(cmd.deltaId !== undefined ? { deltaId: cmd.deltaId } : {}),
      ...(cmd.targetFiles.length > 0 ? { targetFiles: cmd.targetFiles } : {}),
      ...(cmd.allowPorts.length > 0 ? { allowPorts: cmd.allowPorts } : {}),
      ...(cmd.forbidPorts.length > 0 ? { forbidPorts: cmd.forbidPorts } : {}),
      ...(cmd.requiredPorts.length > 0 ? { requiredPorts: cmd.requiredPorts } : {}),
      ...(cmd.forbidSequentialLoopPorts.length > 0
        ? { forbidSequentialLoopPorts: cmd.forbidSequentialLoopPorts }
        : {}),
      persist: cmd.persist,
    });
    if (designRes.tag === "Err") {
      emit(JSON.stringify({ event: "error", error: designRes.error }));
      return { exitCode: 2, events };
    }
    const contract = designRes.value;
    const totalMs = Number((performance.now() - s1T0).toFixed(2));
    pushEvent({
      event: "stage1",
      command: "workspace-design",
      tsMs: totalMs,
      filesCount: contract.impactedFiles.length,
      merkleRoots: {},
      stage1Hotspots: contract.fileRules.length,
      stage1Ms: totalMs,
      portsCount: contract.proposedAllowedPorts.length,
    });
    const summaryEv: TwinStreamEvent = {
      event: "summary",
      command: "workspace-design",
      tsMs: totalMs,
      ok: true,
      ...(cmd.persist ? { outPath: activeDeltaFilePath(cmd.root) } : {}),
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
    pushEvent(summaryEv);
    if (!cmd.stream) {
      emit(
        cmd.human
          ? contract.humanSummary
          : JSON.stringify({ summary: summaryEv, contract }, null, 2),
      );
    }
    return { exitCode: 0, events };
  }

  // `diff` command
  const beforeAbs = isAbsolute(cmd.beforePath)
    ? resolve(cmd.beforePath)
    : resolve(cmd.root, cmd.beforePath);
  const afterAbs = isAbsolute(cmd.afterPath)
    ? resolve(cmd.afterPath)
    : resolve(cmd.root, cmd.afterPath);
  if (!existsSync(beforeAbs) || !statSync(beforeAbs).isFile()) {
    emit(JSON.stringify({ event: "error", error: `Before file not found: ${cmd.beforePath}` }));
    return { exitCode: 2, events };
  }
  if (!existsSync(afterAbs) || !statSync(afterAbs).isFile()) {
    emit(JSON.stringify({ event: "error", error: `After file not found: ${cmd.afterPath}` }));
    return { exitCode: 2, events };
  }

  const beforeSrc = readFileSync(beforeAbs, "utf8");
  const afterSrc = readFileSync(afterAbs, "utf8");
  const relAfter = relative(cmd.root, afterAbs).replaceAll("\\", "/");
  const fileKey = relAfter.startsWith("..") ? afterAbs : relAfter;

  const s1T0 = performance.now();
  let merkleUnchanged = false;
  const merkleRoots: Record<string, string> = {};
  if (TS_EXT_RE.test(fileKey)) {
    const bSnap = astCache.getOrParse(`${fileKey}:before:${sha256Hex16(beforeSrc)}`, beforeSrc);
    const aSnap = astCache.getOrParse(`${fileKey}:after:${sha256Hex16(afterSrc)}`, afterSrc);
    const bRoot = computePerTestSliceRoot(bSnap, []);
    const aRoot = computePerTestSliceRoot(aSnap, []);
    merkleRoots[fileKey] = aRoot;
    merkleUnchanged = bRoot === aRoot;
  }

  const diffRes = runBehavioralDiff({
    filesBefore: { [fileKey]: beforeSrc },
    filesAfter: { [fileKey]: afterSrc },
    changedFiles: [fileKey],
  });
  const staticDivergences = diffRes.tag === "Ok" ? diffRes.value.divergences : [];
  const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

  pushEvent({
    event: "stage1",
    command: "diff",
    tsMs: Number((performance.now() - tStart).toFixed(2)),
    filesCount: 1,
    merkleRoots,
    stage1Hotspots: staticDivergences.length,
    stage1Ms,
    status: staticDivergences.length > 0 ? "diverged" : "equivalent",
    merkleUnchanged,
  });

  for (const div of staticDivergences) {
    pushEvent({
      event: "witness",
      command: "diff",
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      category: "static-divergence",
      payload: div,
    });
  }

  const s2T0 = performance.now();
  let dynamicDiffsCount = 0;
  let merkleReused = merkleUnchanged;

  if (TS_EXT_RE.test(fileKey) && !merkleUnchanged) {
    const dynReport = await runDynamicTwinVerify({
      workspaceRoot: cmd.root,
      files: { [fileKey]: afterSrc },
      targetPaths: [fileKey],
      ...(cmd.specPaths.length > 0 ? { specPaths: cmd.specPaths } : {}),
      baseRevisionSnapshot: { [fileKey]: beforeSrc },
      fixedNowMs: cmd.fixedNowMs,
      hangTimeoutMs: cmd.hangTimeoutMs,
      astCache,
    });
    merkleReused = dynReport.reusedTargets.includes(fileKey);
    dynamicDiffsCount = dynReport.behavioralDiffs.length;
    for (const bd of dynReport.behavioralDiffs) {
      pushEvent({
        event: "witness",
        command: "diff",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "dynamic-behavioral-diff",
        payload: bd,
      });
    }
  }
  const stage2Ms = Number((performance.now() - s2T0).toFixed(2));
  const totalMs = Number((performance.now() - tStart).toFixed(2));
  const diverged = staticDivergences.length > 0 || dynamicDiffsCount > 0;

  const summaryEv: TwinStreamEvent = {
    event: "summary",
    command: "diff",
    tsMs: totalMs,
    ok: !diverged,
    status: diverged ? "diverged" : "equivalent",
    merkleReused,
    staticDivergencesCount: staticDivergences.length,
    dynamicDiffsCount,
    astParseCount: astCache.parseCount - astParsesBefore,
    stage1Ms,
    stage2Ms,
    totalMs,
  };
  pushEvent(summaryEv);

  if (!cmd.stream) {
    emit(JSON.stringify({ summary: summaryEv, events }, null, 2));
  }

  return { exitCode: 0, events };
}

export function formatTwinCliUsage(): string {
  return [
    "Usage:",
    "  bun src/twin-cli.ts audit           [--stream] [--daemon] [--root DIR] [--spec PATH]... [--chaos MODES] [--fixed-now MS] [--no-mock-scan] [--fail-on-findings] <paths...>",
    "  bun src/twin-cli.ts diff            [--stream] [--daemon] [--root DIR] --before PATH --after PATH [--spec PATH]... [--fixed-now MS]",
    "  bun src/twin-cli.ts what-if         [--stream] [--daemon] [--root DIR] [--error-rate R] [--p99-ms MS] [--pool-max N] [--timeout-ms MS] [--burst N] [--retries N] [--seed N]",
    "  bun src/twin-cli.ts gate            --pre-write [--stream] [--daemon] [--root DIR] --file PATH [--before PATH] --after PATH [--mode strict|advisory] [--apply]",
    "  bun src/twin-cli.ts state bootstrap --spans <json|jsonl> [--out <state0.json>] [--version NAME] [--daemon] [--stream]",
    "  bun src/twin-cli.ts state design    --from <stateN.json> --to <stateNext.json> --scenarios <sc.json> [--out <delta.json>] [--daemon] [--human] [--stream]",
    "  bun src/twin-cli.ts delta validate  --state <stateNext.json> --delta <delta.json> --file <tsPath> [--scenarios <sc.json>] [--daemon] [--human] [--stream]",
    "  bun src/twin-cli.ts drift check     --state <stateN.json> --spans <live.json|jsonl> [--daemon] [--stream]",
    "  bun src/twin-cli.ts workspace init    [--root DIR] [--watch] [--daemon] [--stream]",
    "  bun src/twin-cli.ts workspace status  [--root DIR] [--daemon] [--stream]",
    "  bun src/twin-cli.ts workspace check   --file <tsPath> [--candidate <path>] [--root DIR] [--daemon] [--stream]",
    "  bun src/twin-cli.ts workspace promote [--root DIR] [--delta-id ID] [--rules <rules.json>] [--file <tsPath>]... [--daemon] [--stream]",
    "  bun src/twin-cli.ts workspace design  --task \"...\" [--root DIR] [--file <tsPath>]... [--forbid PORT]... [--allow PORT]... [--require PORT]... [--persist] [--human] [--daemon] [--stream]",
    "",
    "Options:",
    "  --stream            Emit progressive NDJSON frames (stage1 -> witness* -> summary)",
    "  --daemon            Route request through warm local ailerond daemon (auto-starts on Unix socket)",
    "  --daemon-url URL    Explicit local ailerond HTTP URL (e.g. http://127.0.0.1:4123)",
    "  --socket PATH       Explicit local ailerond Unix domain socket path",
    "  --root DIR          Workspace root directory (default: cwd)",
    "  --spec PATH         Explicit test spec file path (repeatable)",
    "  --chaos MODES       Comma-separated chaos fault modes",
    "  --fixed-now MS      Deterministic virtual clock epoch ms",
    "  --hang-timeout MS   Bounded hang detection timeout ms (default: 60)",
    "  --no-mock-scan      Skip mock-only unit spec scan",
    "  --fail-on-findings  Exit 1 when confirmed or dynamic-only findings exist",
    "  --pre-write         Enable pre-write transactional behavioral gate",
    "  --mode MODE         Gate mode: strict (default) or advisory",
    "  --apply             Atomically write --after to --file when gate allows",
    "  -h, --help          Show this help message",
  ].join("\n");
}

async function main(): Promise<void> {
  const parsed = parseTwinCliArgs(process.argv.slice(2), process.cwd());
  if (parsed.tag === "Err") {
    process.stderr.write(`${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }
  const result = await executeTwinCliCommand(parsed.value, (line) => {
    process.stdout.write(`${line}\n`);
  });
  process.exitCode = result.exitCode;
}

if (import.meta.main) {
  void main();
}
