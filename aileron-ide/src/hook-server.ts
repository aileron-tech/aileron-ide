#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * First-class, strictly-typed Aileron Hook Server for external coding CLIs
 * (Codex CLI and Claude Code).
 *
 * Capabilities:
 *  - Warm per-package TsEngine cache via `TsEngine.create(pkgRoot)` and
 *    `eng.getDiagnostics({ files: [abs] })` (zero silent init failures).
 *  - In-RAM `WingboxMemoryGraph.loadForWorkspace(root)` loaded once at startup
 *    for <5ms `queryImpactAndUsages(rel)` lookups (zero subprocess spawns).
 *  - BehaviorIR v3 monotonic `PreToolUse` gate (`surface: "hook"`, 250ms budget)
 *    supporting `apply_patch`, `Edit`, `Write`, and `MultiEdit`:
 *    denies ONLY on `HARD_BLOCK`, emits `additionalContext` ONLY on `PROD_DRIFT`,
 *    and returns empty HTTP 200 (`emitHookOutput: false`) on `SILENT_DELTA` / `ALLOW`.
 *  - `PreToolUse(Bash)` + `PostToolUse(Bash)` workspace file-mutation diffing
 *    to run warm TS diagnostics + in-RAM Wingbox impact on shell-mutated code files,
 *    plus explicit `[AILERON_SNAPSHOT_WARNING]` detection for `jest -u` / `--updateSnapshot`.
 *
 * Usage:
 *   bun src/hook-server.ts --root <dir> --port-file <path> --metrics-file <path> --health-file <path>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  evaluateV3Gate,
  formatV3GateFeedback,
  joinDecisionTiers,
  upgradeLegacyDeltaSpecToV3,
  type DeltaContract,
  type EvaluateV3FileGateInput,
  type ProdWorldProfile,
  type V3DecisionTier,
  type V3Error,
  type V3GateVerdict,
} from "./behavior-ir-v3/index.ts";
import {
  createDeltaSession,
  deriveDeltaSpecFromTask,
  evaluateStopReadiness,
  recordDeltaCheckpoint,
  type BehavioralDeltaSpec,
  type DeltaCheckpoint,
  type DeltaSessionState,
} from "./behavior-ir-v2/index.ts";
import { extractBehaviorIRFromFiles } from "./behavior-engine.ts";
import { linkBehaviorProgram, type IRModule } from "./graph-evaluator.ts";
import { shutdownBehaviorIRWorker } from "./behavior-ir-worker.ts";
import {
  canonicalizeWorkspaceRoot,
  type DaemonError,
  type EnrichedDiagnostic,
} from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { resolveWorkspaceFile, TsEngine } from "./ts-engine.ts";
import {
  formatWingboxImpactHint,
  isTestFilePath,
  type WingboxImpactSummary,
} from "./wingbox-impact.ts";
import { WingboxMemoryGraph } from "./wingbox-memory.ts";

// ============================================================================
// 1. Domain & Protocol ADTs (strictly readonly, zero `any`)
// ============================================================================

export type HookServerError =
  | { readonly kind: "InvalidCliArg"; readonly flag: string; readonly detail: string }
  | { readonly kind: "InvalidPayload"; readonly detail: string }
  | {
      readonly kind: "TsEngineInitFailed";
      readonly pkgRoot: string;
      readonly code: string;
      readonly detail: string;
    }
  | { readonly kind: "ServerStartFailed"; readonly detail: string }
  | { readonly kind: "SnapshotError"; readonly detail: string };

export interface HookServerCliConfig {
  readonly root: string;
  readonly portFile?: string;
  readonly metricsFile?: string;
  readonly healthFile?: string;
  readonly deltaSpecPath?: string;
  readonly deltaAuto: boolean;
  readonly promptFile?: string;
  readonly candidateFiles?: readonly string[];
  readonly port: number;
}

export interface HookServerOptions {
  readonly root: string;
  readonly portFile?: string;
  readonly metricsFile?: string;
  readonly healthFile?: string;
  readonly behaviorDeadlineMs?: number;
  readonly prodProfile?: ProdWorldProfile;
  readonly deltaContract?: DeltaContract;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaSession?: DeltaSessionState;
  readonly deltaBaselineFiles?: Readonly<Record<string, string>>;
  readonly enforceDeltaContractPreWrite?: boolean;
  readonly extractBehaviorIR?: (
    files: Readonly<Record<string, string>>,
  ) => Result<string, readonly IRModule[]>;
  readonly preloadedGraph?: WingboxMemoryGraph | null;
  readonly evaluateV3?: (input: EvaluateV3FileGateInput) => Result<V3Error, V3GateVerdict>;
}

export interface HookEventPayload {
  readonly session_id?: string;
  readonly cwd?: string;
  readonly hook_event_name?: string;
  readonly tool_name?: string;
  readonly tool_input?: Readonly<Record<string, unknown>>;
  readonly tool_response?: unknown;
}

export interface ParsedPatchFile {
  readonly filePath: string;
  readonly moveToPath?: string;
  readonly kind: "update" | "add" | "delete";
  readonly hunks: readonly string[];
  readonly addedLines: readonly string[];
}

export interface MultiEditOperation {
  readonly filePath: string;
  readonly oldString: string;
  readonly newString: string;
  readonly replaceAll: boolean;
}

export interface FileStatEntry {
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly contentSha1?: string;
}

export type WorkspaceFileSnapshot = ReadonlyMap<string, FileStatEntry>;

export interface WorkspaceSnapshotDiff {
  readonly mutatedCodeFiles: readonly string[];
  readonly mutatedSnapshotFiles: readonly string[];
}

export type HookSpecificOutput =
  | {
      readonly hookEventName: "PreToolUse";
      readonly permissionDecision: "deny";
      readonly permissionDecisionReason: string;
    }
  | {
      readonly hookEventName: "PreToolUse";
      readonly additionalContext: string;
    }
  | {
      readonly hookEventName: "PostToolUse";
      readonly additionalContext: string;
    };

export interface HookResponseBody {
  readonly hookSpecificOutput: HookSpecificOutput;
}

export interface HookServerCounters {
  readonly hookCalls: number;
  readonly preWriteBlocks: number;
  readonly prodDrifts: number;
  readonly silentDeltas: number;
  readonly tsErrorsCaught: number;
  readonly hintsEmitted: number;
  readonly snapshotWarnings: number;
  readonly bashMutatedFilesChecked: number;
  readonly deltaCheckpoints: number;
  readonly deltaHintsEmitted: number;
  readonly deltaFinalPotential: number | null;
  readonly deltaFinalTrend: string | null;
  readonly deltaConverged: boolean | null;
}

export interface HookHealthSnapshot {
  readonly ok: boolean;
  readonly tsReady: boolean;
  readonly tsErrors: readonly string[];
  readonly graphReady: boolean;
  readonly graphIndexedFiles: number;
  readonly root: string;
  readonly tsEnginesLoaded: number;
  readonly counters: HookServerCounters;
}

export interface HookDispatchResult {
  readonly httpStatus: number;
  readonly emitHookOutput: boolean;
  readonly body: HookResponseBody | null;
  readonly tier?: V3DecisionTier;
  readonly tsErrorsCaught: number;
  readonly hasTsError: boolean;
  readonly blocks: number;
  readonly hints: number;
  readonly snapshotWarning: boolean;
  readonly mutatedFiles: readonly string[];
  readonly elapsedMs: number;
}

export interface HookMetricRecord {
  readonly timestamp: string;
  readonly event: string;
  readonly tool: string;
  readonly files: number;
  readonly blocks: number;
  readonly hints: number;
  readonly hasTsError: boolean;
  readonly tsErrorsCaught: number;
  readonly emitHookOutput: boolean;
  readonly snapshotWarning: boolean;
  readonly tier?: V3DecisionTier;
  readonly deltaStep?: number;
  readonly deltaPotential?: number;
  readonly deltaTrend?: string;
  readonly elapsedMs: number;
}

export interface HookHealthLogEvent {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly component:
    | "server"
    | "ts_engine"
    | "wingbox_graph"
    | "behavior_ir_v3"
    | "bash_snapshot"
    | "http";
  readonly event: string;
  readonly detail: string;
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

export interface StartedHookServer {
  readonly port: number;
  readonly url: string;
  readonly stop: () => void;
}

export interface HookServerController {
  readonly root: string;
  readonly fetch: (req: Request) => Promise<Response>;
  readonly handleHookPayload: (payload: HookEventPayload) => Promise<HookDispatchResult>;
  readonly getHealth: () => HookHealthSnapshot;
  readonly getMetrics: () => HookServerCounters;
  readonly start: (port?: number) => Result<HookServerError, StartedHookServer>;
  readonly dispose: () => void;
}

// ============================================================================
// 2. Pure Domain Helpers
// ============================================================================

const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go)$/i;
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts)$/i;
const SNAPSHOT_FILE_RE = /\.snap$/i;
const IGNORED_PATH_SEGMENTS_RE = /(?:^|\/)(?:node_modules|\.git|dist|build|\.wingbox|\.aileron)(?:\/|$)/;
const BASH_FAILURE_SIGNAL_RE =
  /Exit code:\s*[1-9]|FAIL\s+|AssertionError|Error:|TS\d{4}:|"is_error"\s*:\s*true/i;
const BASH_REFERENCED_FILE_RE =
  /\b((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|py|go))\b/g;
const SNAPSHOT_UPDATE_FLAG_RE = /--updateSnapshot\b|--update-snapshot\b/;
const SNAPSHOT_RUNNER_SHORT_U_RE =
  /(?:^|[\s;&|()])(?:npx\s+|yarn\s+|pnpm\s+|bunx?\s+|npm\s+(?:run\s+)?test\s+--\s+)?(?:jest|vitest)\b[^;&|\n]*?(?:\s-u(?=\s|$|[;&|]))/;
const SNAPSHOT_TEST_SHORT_U_RE =
  /(?:^|[\s;&|()])(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b[^;&|\n]*?(?:\s-u(?=\s|$|[;&|]))/;

const MAX_DIR_WALK_FILES = 2000;
const MAX_HASH_BYTES = 512 * 1024;
const MAX_HASH_FILES = 100;
const DEFAULT_BEHAVIOR_DEADLINE_MS = 250;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRelPath(relPath: string): string {
  return relPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isCodeFilePath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return CODE_FILE_RE.test(norm) && !IGNORED_PATH_SEGMENTS_RE.test(norm);
}

export function isTypeScriptFilePath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return TS_FILE_RE.test(norm) && !IGNORED_PATH_SEGMENTS_RE.test(norm);
}

export function isSnapshotFilePath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return SNAPSHOT_FILE_RE.test(norm) && !IGNORED_PATH_SEGMENTS_RE.test(norm);
}

export function toWorkspaceRelPath(canonicalRoot: string, filePath: string): string {
  const abs = resolveWorkspaceFile(canonicalRoot, filePath);
  const rel = normalizeRelPath(relative(canonicalRoot, abs));
  if (rel.startsWith("../") || rel === "..") {
    return normalizeRelPath(filePath);
  }
  return rel;
}

export function parseHookServerCliArgs(
  argv: readonly string[],
  defaultRoot: string = process.cwd(),
): Result<HookServerError, HookServerCliConfig> {
  let root = defaultRoot;
  let portFile: string | undefined;
  let metricsFile: string | undefined;
  let healthFile: string | undefined;
  let deltaSpecPath: string | undefined;
  let deltaAuto = false;
  let promptFile: string | undefined;
  let candidateFiles: string[] | undefined;
  let port = 0;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const requireValue = (flag: string): Result<HookServerError, string> => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return Err({ kind: "InvalidCliArg", flag, detail: `Flag ${flag} requires a value` });
      }
      i += 1;
      return Ok(next);
    };

    if (arg === "--root") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      root = resolve(val.value);
    } else if (arg === "--port-file") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      portFile = resolve(val.value);
    } else if (arg === "--metrics-file") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      metricsFile = resolve(val.value);
    } else if (arg === "--health-file") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      healthFile = resolve(val.value);
    } else if (arg === "--delta-spec") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      deltaSpecPath = resolve(val.value);
    } else if (arg === "--delta-auto") {
      deltaAuto = true;
    } else if (arg === "--prompt-file") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      promptFile = resolve(val.value);
    } else if (arg === "--candidate-files") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      candidateFiles = val.value
        .split(",")
        .map((s) => normalizeRelPath(s.trim()))
        .filter((s) => s.length > 0);
    } else if (arg === "--port") {
      const val = requireValue(arg);
      if (val.tag === "Err") return val;
      const parsed = Number.parseInt(val.value, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        return Err({
          kind: "InvalidCliArg",
          flag: arg,
          detail: `Invalid port number: ${val.value}`,
        });
      }
      port = parsed;
    } else {
      return Err({ kind: "InvalidCliArg", flag: arg, detail: `Unknown CLI flag: ${arg}` });
    }
  }

  if (deltaSpecPath !== undefined && deltaAuto) {
    return Err({
      kind: "InvalidCliArg",
      flag: "--delta-auto",
      detail: "--delta-spec and --delta-auto are mutually exclusive",
    });
  }

  return Ok({
    root: resolve(root),
    ...(portFile !== undefined ? { portFile } : {}),
    ...(metricsFile !== undefined ? { metricsFile } : {}),
    ...(healthFile !== undefined ? { healthFile } : {}),
    ...(deltaSpecPath !== undefined ? { deltaSpecPath } : {}),
    deltaAuto,
    ...(promptFile !== undefined ? { promptFile } : {}),
    ...(candidateFiles !== undefined && candidateFiles.length > 0 ? { candidateFiles } : {}),
    port,
  });
}

export function parseHookEventPayload(raw: unknown): Result<HookServerError, HookEventPayload> {
  if (!isRecord(raw)) {
    return Err({ kind: "InvalidPayload", detail: "Hook request body must be a JSON object" });
  }
  const toolInputRaw = raw["tool_input"];
  const toolInput = isRecord(toolInputRaw) ? toolInputRaw : undefined;
  return Ok({
    ...(typeof raw["session_id"] === "string" ? { session_id: raw["session_id"] } : {}),
    ...(typeof raw["cwd"] === "string" ? { cwd: raw["cwd"] } : {}),
    ...(typeof raw["hook_event_name"] === "string"
      ? { hook_event_name: raw["hook_event_name"] }
      : {}),
    ...(typeof raw["tool_name"] === "string" ? { tool_name: raw["tool_name"] } : {}),
    ...(toolInput !== undefined ? { tool_input: toolInput } : {}),
    ...(raw["tool_response"] !== undefined ? { tool_response: raw["tool_response"] } : {}),
  });
}

export function parseApplyPatchCommand(patchText: string): readonly ParsedPatchFile[] {
  const files: ParsedPatchFile[] = [];
  const lines = patchText.split(/\r?\n/);

  let current: {
    filePath: string;
    moveToPath?: string;
    kind: "update" | "add" | "delete";
    hunks: string[];
    addedLines: string[];
  } | null = null;
  let currentHunk: string[] = [];

  const flushHunk = (): void => {
    if (current !== null && currentHunk.length > 0) {
      current.hunks.push(currentHunk.join("\n"));
      currentHunk = [];
    }
  };

  const flushFile = (): void => {
    flushHunk();
    if (current !== null) {
      files.push({
        filePath: current.filePath,
        ...(current.moveToPath !== undefined ? { moveToPath: current.moveToPath } : {}),
        kind: current.kind,
        hunks: current.hunks,
        addedLines: current.addedLines,
      });
      current = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith("*** Update File: ")) {
      flushFile();
      current = {
        filePath: line.slice("*** Update File: ".length).trim(),
        kind: "update",
        hunks: [],
        addedLines: [],
      };
    } else if (line.startsWith("*** Add File: ")) {
      flushFile();
      current = {
        filePath: line.slice("*** Add File: ".length).trim(),
        kind: "add",
        hunks: [],
        addedLines: [],
      };
    } else if (line.startsWith("*** Delete File: ")) {
      flushFile();
      current = {
        filePath: line.slice("*** Delete File: ".length).trim(),
        kind: "delete",
        hunks: [],
        addedLines: [],
      };
    } else if (line.startsWith("*** Move to: ") && current !== null) {
      current.moveToPath = line.slice("*** Move to: ".length).trim();
    } else if (line.startsWith("*** End Patch")) {
      flushFile();
    } else if (line.startsWith("@@")) {
      flushHunk();
    } else if (current !== null) {
      if (current.kind === "add" && line.startsWith("+")) {
        current.addedLines.push(line.slice(1));
      } else if (current.kind === "update") {
        currentHunk.push(line);
      }
    }
  }
  flushFile();
  return files;
}

export function applyUpdateHunksInMemory(
  original: string,
  hunks: readonly string[],
): string | null {
  let content = original;
  for (const hunk of hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of hunk.split("\n")) {
      if (line.startsWith(" ")) {
        oldLines.push(line.slice(1));
        newLines.push(line.slice(1));
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      }
    }
    if (oldLines.length === 0) {
      if (newLines.length > 0) {
        const addition = newLines.join("\n");
        content = content.length === 0 ? addition : `${content}\n${addition}`;
      }
      continue;
    }
    const oldBlock = oldLines.join("\n");
    const newBlock = newLines.join("\n");
    const idx = content.indexOf(oldBlock);
    if (idx === -1) return null;
    content = content.slice(0, idx) + newBlock + content.slice(idx + oldBlock.length);
  }
  return content;
}

export function applySingleEditInMemory(
  original: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): string | null {
  if (oldString.length === 0) {
    return original.length === 0 ? newString : `${original}\n${newString}`;
  }
  if (!original.includes(oldString)) return null;
  return replaceAll
    ? original.replaceAll(oldString, newString)
    : original.replace(oldString, newString);
}

export function extractMultiEditOps(
  toolInput: Readonly<Record<string, unknown>>,
): readonly MultiEditOperation[] {
  const defaultFile = typeof toolInput["file_path"] === "string" ? toolInput["file_path"] : "";
  const rawEdits = toolInput["edits"];
  if (!Array.isArray(rawEdits)) return [];
  const ops: MultiEditOperation[] = [];
  for (const item of rawEdits) {
    if (!isRecord(item)) continue;
    const itemFile = typeof item["file_path"] === "string" ? item["file_path"] : defaultFile;
    const oldString = typeof item["old_string"] === "string" ? item["old_string"] : null;
    const newString = typeof item["new_string"] === "string" ? item["new_string"] : null;
    if (!itemFile || oldString === null || newString === null) continue;
    ops.push({
      filePath: itemFile,
      oldString,
      newString,
      replaceAll: item["replace_all"] === true,
    });
  }
  return ops;
}

export function detectSnapshotUpdateCommand(command: string): string | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;
  const longFlag = SNAPSHOT_UPDATE_FLAG_RE.exec(trimmed);
  if (longFlag !== null) {
    return longFlag[0];
  }
  const runnerFlag = SNAPSHOT_RUNNER_SHORT_U_RE.exec(trimmed);
  if (runnerFlag !== null) {
    const tool = /\bvitest\b/.test(runnerFlag[0]) ? "vitest -u" : "jest -u";
    return tool;
  }
  if (SNAPSHOT_TEST_SHORT_U_RE.test(trimmed)) {
    return "test -u";
  }
  return null;
}

export function parseGitStatusPorcelain(stdout: string): readonly string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    // Skip deleted files
    if (x === "D" || y === "D") continue;
    let rel = line.slice(3).trim();
    const arrowIdx = rel.indexOf(" -> ");
    if (arrowIdx >= 0) {
      rel = rel.slice(arrowIdx + 4).trim();
    }
    if (rel.startsWith('"') && rel.endsWith('"') && rel.length >= 2) {
      rel = rel.slice(1, -1);
    }
    const clean = normalizeRelPath(rel);
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      paths.push(clean);
    }
  }
  return paths;
}

export function diffWorkspaceSnapshots(
  before: WorkspaceFileSnapshot,
  after: WorkspaceFileSnapshot,
): WorkspaceSnapshotDiff {
  const mutatedCodeFiles: string[] = [];
  const mutatedSnapshotFiles: string[] = [];

  for (const [rel, afterStat] of after.entries()) {
    const beforeStat = before.get(rel);
    const changed =
      beforeStat === undefined ||
      afterStat.mtimeNs !== beforeStat.mtimeNs ||
      afterStat.size !== beforeStat.size ||
      (afterStat.contentSha1 !== undefined &&
        beforeStat.contentSha1 !== undefined &&
        afterStat.contentSha1 !== beforeStat.contentSha1);
    if (!changed) continue;
    if (isSnapshotFilePath(rel)) {
      mutatedSnapshotFiles.push(rel);
    } else if (isCodeFilePath(rel)) {
      mutatedCodeFiles.push(rel);
    }
  }

  mutatedCodeFiles.sort();
  mutatedSnapshotFiles.sort();
  return { mutatedCodeFiles, mutatedSnapshotFiles };
}

export function extractFailedBashReferencedFiles(toolResponse: unknown): readonly string[] {
  const respStr = typeof toolResponse === "string" ? toolResponse : JSON.stringify(toolResponse ?? "");
  if (!BASH_FAILURE_SIGNAL_RE.test(respStr)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  BASH_REFERENCED_FILE_RE.lastIndex = 0;
  let match = BASH_REFERENCED_FILE_RE.exec(respStr);
  while (match !== null) {
    const candidate = match[1];
    if (candidate !== undefined) {
      const clean = normalizeRelPath(candidate);
      if (isCodeFilePath(clean) && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    match = BASH_REFERENCED_FILE_RE.exec(respStr);
  }
  return out;
}

export function formatTsDiagnosticsForHook(
  relFile: string,
  diagnostics: readonly EnrichedDiagnostic[],
  maxErrors = 8,
): { readonly lines: readonly string[]; readonly errorCount: number } {
  const errors = diagnostics.filter((d) => d.severity === "error");
  const lines = errors
    .slice(0, maxErrors)
    .map((e) => `  ${relFile}:${e.line}:${e.column} TS${e.code}: ${e.message}`);
  return { lines, errorCount: errors.length };
}

export function formatWingboxImpactForHook(
  relFile: string,
  summary: WingboxImpactSummary,
): string | null {
  const formatted = formatWingboxImpactHint(summary);
  if (formatted === null) return null;
  const body = formatted.length > 440 ? `${formatted.slice(0, 440)}...` : formatted;
  return `[WINGBOX_IMPACT ${relFile}]\n${body}`;
}

function extractPatchTextFromToolInput(toolInput: Readonly<Record<string, unknown>>): string {
  if (typeof toolInput["command"] === "string") return toolInput["command"];
  if (typeof toolInput["patch"] === "string") return toolInput["patch"];
  if (typeof toolInput["input"] === "string") return toolInput["input"];
  return "";
}

function extractBashCommandFromToolInput(toolInput: Readonly<Record<string, unknown>>): string {
  if (typeof toolInput["command"] === "string") return toolInput["command"];
  if (typeof toolInput["cmd"] === "string") return toolInput["cmd"];
  return "";
}

// ============================================================================
// 3. Stateful Hook Server Factory (`createHookServer`)
// ============================================================================

export function createHookServer(options: HookServerOptions): HookServerController {
  const canonicalRoot = canonicalizeWorkspaceRoot(options.root);
  const behaviorDeadlineMs = options.behaviorDeadlineMs ?? DEFAULT_BEHAVIOR_DEADLINE_MS;
  const evaluateV3 = options.evaluateV3 ?? evaluateV3Gate;

  const tsEngines = new Map<string, Result<DaemonError, TsEngine>>();
  const tsErrors: string[] = [];
  let healthDirEnsured = false;
  let metricsDirEnsured = false;

  const counters = {
    hookCalls: 0,
    preWriteBlocks: 0,
    prodDrifts: 0,
    silentDeltas: 0,
    tsErrorsCaught: 0,
    hintsEmitted: 0,
    snapshotWarnings: 0,
    bashMutatedFilesChecked: 0,
    deltaCheckpoints: 0,
    deltaHintsEmitted: 0,
    deltaFinalPotential: null as number | null,
    deltaFinalTrend: null as string | null,
    deltaConverged: null as boolean | null,
  };

  const extractDeltaIR = options.extractBehaviorIR ?? extractBehaviorIRFromFiles;
  let deltaSession: DeltaSessionState | null = options.deltaSession ?? null;
  const activeDeltaSpec: BehavioralDeltaSpec | null =
    options.deltaSession?.spec ?? options.deltaSpec ?? null;
  const preWriteDeltaContract: DeltaContract | undefined =
    options.deltaContract ??
    (options.enforceDeltaContractPreWrite === true && activeDeltaSpec !== null
      ? upgradeLegacyDeltaSpecToV3(activeDeltaSpec)
      : undefined);
  const deltaBaselineFiles = new Map<string, string>();
  const deltaCurrentFiles = new Map<string, string>();
  const deltaBaselineProgramFiles = new Set<string>();
  if (deltaSession !== null) {
    for (const mod of deltaSession.baselineProgram.modules.values()) {
      const norm = normalizeRelPath(mod.file);
      if (norm.length > 0) deltaBaselineProgramFiles.add(norm);
    }
    const readiness0 = evaluateStopReadiness(deltaSession);
    counters.deltaFinalPotential =
      readiness0.remainingRequirements.length + 2 * readiness0.extraDivergences.length;
    counters.deltaFinalTrend = readiness0.trend;
    counters.deltaConverged = readiness0.allowStop;
  }
  if (options.deltaBaselineFiles !== undefined) {
    for (const [k, v] of Object.entries(options.deltaBaselineFiles)) {
      const norm = normalizeRelPath(k);
      if (norm.length === 0) continue;
      deltaBaselineFiles.set(norm, v);
      deltaCurrentFiles.set(norm, v);
      deltaBaselineProgramFiles.add(norm);
    }
  }
  if (activeDeltaSpec !== null) {
    for (const af of activeDeltaSpec.allowedFiles) {
      const norm = normalizeRelPath(af);
      if (norm.length === 0 || deltaBaselineFiles.has(norm)) continue;
      const abs = resolve(canonicalRoot, norm);
      if (!existsSync(abs)) continue;
      try {
        const text = readFileSync(abs, "utf8");
        deltaBaselineFiles.set(norm, text);
        deltaCurrentFiles.set(norm, text);
      } catch {
        // Ignore unreadable optional baseline file
      }
    }
  }

  const logHealth = (entry: Omit<HookHealthLogEvent, "timestamp">): void => {
    const full: HookHealthLogEvent = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    if (options.healthFile === undefined) return;
    try {
      if (!healthDirEnsured) {
        mkdirSync(dirname(options.healthFile), { recursive: true });
        healthDirEnsured = true;
      }
      appendFileSync(options.healthFile, `${JSON.stringify(full)}\n`, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[aileron-hook-server] failed writing healthFile: ${msg}\n`);
    }
  };

  const logMetric = (rec: Omit<HookMetricRecord, "timestamp">): void => {
    const full: HookMetricRecord = {
      timestamp: new Date().toISOString(),
      ...rec,
    };
    if (options.metricsFile === undefined) return;
    try {
      if (!metricsDirEnsured) {
        mkdirSync(dirname(options.metricsFile), { recursive: true });
        metricsDirEnsured = true;
      }
      appendFileSync(options.metricsFile, `${JSON.stringify(full)}\n`, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHealth({
        level: "error",
        component: "server",
        event: "metrics_write_error",
        detail: msg,
      });
    }
  };

  const findTsRootForFile = (absFile: string): string => {
    const canonicalFile = resolveWorkspaceFile(canonicalRoot, absFile);
    let cur = dirname(canonicalFile);
    while (cur === canonicalRoot || cur.startsWith(`${canonicalRoot}/`)) {
      if (
        existsSync(join(cur, "tsconfig.json")) ||
        existsSync(join(cur, "tsconfig.base.json"))
      ) {
        return cur;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return canonicalRoot;
  };

  const getOrCreateTsEngine = (pkgRoot: string): Result<DaemonError, TsEngine> => {
    const canonicalPkg = canonicalizeWorkspaceRoot(pkgRoot);
    const cached = tsEngines.get(canonicalPkg);
    if (cached !== undefined) return cached;

    const created = TsEngine.create(canonicalPkg);
    tsEngines.set(canonicalPkg, created);
    if (created.tag === "Err") {
      const errLine = `${canonicalPkg}: [${created.error.code}] ${created.error.message}`;
      tsErrors.push(errLine);
      logHealth({
        level: "error",
        component: "ts_engine",
        event: "init_error",
        detail: created.error.message,
        meta: { pkgRoot: canonicalPkg, code: created.error.code },
      });
    } else {
      logHealth({
        level: "info",
        component: "ts_engine",
        event: "initialized",
        detail: "TsEngine ready",
        meta: {
          pkgRoot: canonicalPkg,
          tsconfig: created.value.tsconfigPath ?? "inferred",
        },
      });
    }
    return created;
  };

  // Startup warm-up: root TsEngine (NEVER swallow errors silently)
  const rootTsEngineRes = getOrCreateTsEngine(canonicalRoot);

  // Startup warm-up: load WingboxMemoryGraph ONCE into RAM
  let memoryGraph: WingboxMemoryGraph | null = null;
  if (options.preloadedGraph !== undefined) {
    memoryGraph = options.preloadedGraph;
  } else {
    memoryGraph = WingboxMemoryGraph.loadForWorkspace(canonicalRoot);
  }
  const graphIndexedFiles = memoryGraph !== null ? memoryGraph.getIndexedPaths().length : 0;
  logHealth({
    level: "info",
    component: "wingbox_graph",
    event: memoryGraph !== null ? "loaded" : "not_found",
    detail:
      memoryGraph !== null
        ? `WingboxMemoryGraph loaded in RAM (${graphIndexedFiles} indexed files)`
        : "No .wingbox/index.sexp found at startup",
    meta: { graphReady: memoryGraph !== null, indexedFiles: graphIndexedFiles },
  });

  // Safe filesystem reader for virtual PreToolUse reconstruction
  const readFileTextSafe = (absPath: string): Result<string, string> => {
    if (!existsSync(absPath)) return Ok("");
    try {
      return Ok(readFileSync(absPath, "utf8"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHealth({
        level: "warn",
        component: "server",
        event: "file_read_error",
        detail: `Failed reading ${absPath}: ${msg}`,
      });
      return Err(msg);
    }
  };

  const statSingleFile = (absPath: string, computeHash: boolean): FileStatEntry | null => {
    try {
      const st = statSync(absPath, { bigint: true });
      if (!st.isFile()) return null;
      let contentSha1: string | undefined;
      if (computeHash && st.size <= BigInt(MAX_HASH_BYTES)) {
        const buf = readFileSync(absPath);
        contentSha1 = createHash("sha1").update(buf).digest("hex");
      }
      return {
        mtimeNs: st.mtimeNs,
        size: st.size,
        ...(contentSha1 !== undefined ? { contentSha1 } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHealth({
        level: "warn",
        component: "bash_snapshot",
        event: "stat_error",
        detail: `Failed stat on ${absPath}: ${msg}`,
      });
      return null;
    }
  };

  const walkWorkspaceFallback = (): WorkspaceFileSnapshot => {
    const out = new Map<string, FileStatEntry>();
    let visited = 0;
    let hashed = 0;

    const visitDir = (dirAbs: string): void => {
      if (visited >= MAX_DIR_WALK_FILES) return;
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logHealth({
          level: "warn",
          component: "bash_snapshot",
          event: "readdir_error",
          detail: `Failed reading directory ${dirAbs}: ${msg}`,
        });
        return;
      }
      for (const ent of entries) {
        if (visited >= MAX_DIR_WALK_FILES) return;
        const name = ent.name;
        if (
          name === "node_modules" ||
          name === ".git" ||
          name === "dist" ||
          name === "build" ||
          name === ".wingbox" ||
          name === ".aileron"
        ) {
          continue;
        }
        const childAbs = join(dirAbs, name);
        if (ent.isDirectory()) {
          visitDir(childAbs);
        } else if (ent.isFile()) {
          const rel = normalizeRelPath(relative(canonicalRoot, childAbs));
          if (!isCodeFilePath(rel) && !isSnapshotFilePath(rel)) continue;
          visited += 1;
          const entry = statSingleFile(childAbs, hashed < MAX_HASH_FILES);
          if (entry !== null) {
            if (entry.contentSha1 !== undefined) hashed += 1;
            out.set(rel, entry);
          }
        }
      }
    };

    visitDir(canonicalRoot);
    return out;
  };

  const captureWorkspaceSnapshot = (): WorkspaceFileSnapshot => {
    const hasGit = existsSync(join(canonicalRoot, ".git"));
    if (hasGit) {
      try {
        const stdout = execFileSync(
          "git",
          ["-C", canonicalRoot, "-c", "core.quotepath=false", "status", "--porcelain", "-uall"],
          {
            encoding: "utf8",
            timeout: 2000,
            maxBuffer: 4 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const relPaths = parseGitStatusPorcelain(stdout);
        const out = new Map<string, FileStatEntry>();
        let hashed = 0;
        for (const rel of relPaths) {
          if (!isCodeFilePath(rel) && !isSnapshotFilePath(rel)) continue;
          const abs = join(canonicalRoot, rel);
          if (!existsSync(abs)) continue;
          const entry = statSingleFile(abs, hashed < MAX_HASH_FILES);
          if (entry !== null) {
            if (entry.contentSha1 !== undefined) hashed += 1;
            out.set(rel, entry);
          }
        }
        return out;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logHealth({
          level: "warn",
          component: "bash_snapshot",
          event: "git_status_failed",
          detail: `git status failed, falling back to directory walk: ${msg}`,
        });
      }
    }
    return walkWorkspaceFallback();
  };

  const bashSnapshotsBySession = new Map<string, WorkspaceFileSnapshot>();
  let lastBashSnapshot: WorkspaceFileSnapshot = captureWorkspaceSnapshot();

  const getTsDiagnosticsHint = (
    relFiles: readonly string[],
  ): { readonly text: string; readonly errorCount: number } => {
    const tsFiles = relFiles.filter((f) => isTypeScriptFilePath(f));
    if (tsFiles.length === 0) return { text: "", errorCount: 0 };

    const lines: string[] = [];
    let totalErrors = 0;

    for (const rel of tsFiles.slice(0, 6)) {
      const abs = resolve(canonicalRoot, rel);
      if (!existsSync(abs)) continue;
      const pkgRoot = findTsRootForFile(abs);
      let engRes = getOrCreateTsEngine(pkgRoot);
      if (engRes.tag === "Err" && pkgRoot !== canonicalRoot && rootTsEngineRes.tag === "Ok") {
        engRes = rootTsEngineRes;
      }
      if (engRes.tag === "Err") continue;

      const diagRes = engRes.value.getDiagnostics({ files: [abs] });
      if (diagRes.tag === "Err") {
        const errLine = `${rel}: [${diagRes.error.code}] ${diagRes.error.message}`;
        tsErrors.push(errLine);
        logHealth({
          level: "error",
          component: "ts_engine",
          event: "diagnostics_error",
          detail: diagRes.error.message,
          meta: { file: rel, code: diagRes.error.code },
        });
        continue;
      }

      const formatted = formatTsDiagnosticsForHook(rel, diagRes.value.diagnostics, 8);
      totalErrors += formatted.errorCount;
      for (const l of formatted.lines) {
        if (lines.length < 16) lines.push(l);
      }
    }

    if (totalErrors === 0) {
      return { text: "", errorCount: 0 };
    }
    return {
      text: `[AILERON_TS_ERRORS]\n${lines.join("\n")}`,
      errorCount: totalErrors,
    };
  };

  const evaluatePostWriteDeltaSession = (
    relFiles: readonly string[],
  ): { readonly hint: string | null; readonly checkpoint: DeltaCheckpoint | null } => {
    if (deltaSession === null && activeDeltaSpec === null) {
      return { hint: null, checkpoint: null };
    }
    const relevant = relFiles.filter((rel) => {
      if (!isCodeFilePath(rel)) return false;
      if (activeDeltaSpec?.allowTestFiles === true && isTestFilePath(rel)) return false;
      return true;
    });
    if (relevant.length === 0) return { hint: null, checkpoint: null };

    for (const rel of relevant) {
      const abs = resolve(canonicalRoot, rel);
      if (!existsSync(abs)) {
        deltaCurrentFiles.delete(rel);
        continue;
      }
      const textRes = readFileTextSafe(abs);
      if (textRes.tag === "Err") continue;
      const knownBase = deltaBaselineFiles.get(rel);
      if (
        knownBase !== undefined &&
        textRes.value === knownBase &&
        !deltaBaselineProgramFiles.has(rel)
      ) {
        deltaCurrentFiles.delete(rel);
      } else {
        deltaCurrentFiles.set(rel, textRes.value);
      }
    }

    if (deltaSession === null && activeDeltaSpec !== null) {
      const baseRecord: Record<string, string> = {};
      for (const [k, v] of deltaBaselineFiles.entries()) {
        baseRecord[k] = v;
        deltaBaselineProgramFiles.add(k);
      }
      const baseIr =
        Object.keys(baseRecord).length > 0
          ? extractDeltaIR(baseRecord)
          : Ok<string, readonly IRModule[]>([]);
      if (baseIr.tag === "Err") return { hint: null, checkpoint: null };
      const created = createDeltaSession(activeDeltaSpec, linkBehaviorProgram(baseIr.value));
      if (created.tag === "Err") return { hint: null, checkpoint: null };
      deltaSession = created.value;
    }
    if (deltaSession === null) return { hint: null, checkpoint: null };

    const currRecord: Record<string, string> = {};
    for (const [k, v] of deltaCurrentFiles.entries()) {
      currRecord[k] = v;
    }
    const currIr =
      Object.keys(currRecord).length > 0
        ? extractDeltaIR(currRecord)
        : Ok<string, readonly IRModule[]>([]);
    if (currIr.tag === "Err") return { hint: null, checkpoint: null };

    const stepRes = recordDeltaCheckpoint(
      deltaSession,
      linkBehaviorProgram(currIr.value),
      relevant[0],
    );
    if (stepRes.tag === "Err") return { hint: null, checkpoint: null };
    deltaSession = stepRes.value.session;
    const cp = stepRes.value.checkpoint;
    counters.deltaCheckpoints += 1;
    counters.deltaFinalPotential = cp.lyapunovPotential;
    counters.deltaFinalTrend = cp.trend;
    counters.deltaConverged = cp.verification.passed;

    const shouldEmit =
      cp.newlyIntroducedExtras.length > 0 ||
      cp.regressedRequirementIds.length > 0 ||
      cp.newlySatisfiedIds.length > 0 ||
      cp.trend === "converged";
    if (!shouldEmit) {
      return { hint: null, checkpoint: cp };
    }
    counters.deltaHintsEmitted += 1;
    return {
      hint: `[AILERON_DELTA_SESSION]\n${cp.progressHint}`,
      checkpoint: cp,
    };
  };

  const queryInRamImpactHint = (relFile: string): string | null => {
    if (memoryGraph === null) return null;
    const clean = normalizeRelPath(relFile);
    const summary = memoryGraph.queryImpactAndUsages(clean);
    if (summary === null) return null;
    return formatWingboxImpactForHook(clean, summary);
  };

  const buildPreWriteCandidates = (
    toolName: string,
    toolInput: Readonly<Record<string, unknown>>,
  ): readonly { readonly rel: string; readonly before: string; readonly after: string }[] => {
    const candidates: { readonly rel: string; readonly before: string; readonly after: string }[] =
      [];

    if (toolName === "apply_patch") {
      const patchText = extractPatchTextFromToolInput(toolInput);
      const parsedFiles = parseApplyPatchCommand(patchText).filter(
        (f) => f.kind !== "delete" && isCodeFilePath(f.filePath) && !isTestFilePath(f.filePath),
      );
      for (const pf of parsedFiles.slice(0, 4)) {
        const targetPath = pf.moveToPath ?? pf.filePath;
        const absRead = isAbsolute(pf.filePath)
          ? resolve(pf.filePath)
          : resolve(canonicalRoot, pf.filePath);
        const rel = toWorkspaceRelPath(canonicalRoot, targetPath);
        const beforeRes = readFileTextSafe(absRead);
        if (beforeRes.tag === "Err") continue;
        const before = beforeRes.value;
        const after =
          pf.kind === "add"
            ? pf.addedLines.join("\n")
            : applyUpdateHunksInMemory(before, pf.hunks);
        if (after !== null && after !== before) {
          candidates.push({ rel, before, after });
        }
      }
      return candidates;
    }

    if (toolName === "MultiEdit") {
      const ops = extractMultiEditOps(toolInput);
      const grouped = new Map<string, MultiEditOperation[]>();
      for (const op of ops) {
        const rel = toWorkspaceRelPath(canonicalRoot, op.filePath);
        if (!isCodeFilePath(rel) || isTestFilePath(rel)) continue;
        let bucket = grouped.get(rel);
        if (bucket === undefined) {
          bucket = [];
          grouped.set(rel, bucket);
        }
        bucket.push(op);
      }
      for (const [rel, fileOps] of grouped.entries()) {
        const abs = resolve(canonicalRoot, rel);
        const beforeRes = readFileTextSafe(abs);
        if (beforeRes.tag === "Err") continue;
        const before = beforeRes.value;
        let cur: string | null = before;
        for (const op of fileOps) {
          if (cur === null) break;
          cur = applySingleEditInMemory(cur, op.oldString, op.newString, op.replaceAll);
        }
        if (cur !== null && cur !== before) {
          candidates.push({ rel, before, after: cur });
        }
      }
      return candidates;
    }

    if (toolName === "Edit" || toolName === "Write") {
      const fp = typeof toolInput["file_path"] === "string" ? toolInput["file_path"] : "";
      if (!fp) return candidates;
      const rel = toWorkspaceRelPath(canonicalRoot, fp);
      if (!isCodeFilePath(rel) || isTestFilePath(rel)) return candidates;
      const abs = isAbsolute(fp) ? resolve(fp) : resolve(canonicalRoot, fp);
      const beforeRes = readFileTextSafe(abs);
      if (beforeRes.tag === "Err") return candidates;
      const before = beforeRes.value;

      let after: string | null = null;
      if (toolName === "Write" && typeof toolInput["content"] === "string") {
        after = toolInput["content"];
      } else if (
        toolName === "Edit" &&
        typeof toolInput["old_string"] === "string" &&
        typeof toolInput["new_string"] === "string"
      ) {
        after = applySingleEditInMemory(
          before,
          toolInput["old_string"],
          toolInput["new_string"],
          toolInput["replace_all"] === true,
        );
      }
      if (after !== null && after !== before) {
        candidates.push({ rel, before, after });
      }
    }

    return candidates;
  };

  const extractPostWritePaths = (
    toolName: string,
    toolInput: Readonly<Record<string, unknown>>,
  ): { readonly codeFiles: readonly string[]; readonly snapshotFiles: readonly string[] } => {
    const rawPaths: string[] = [];
    if (toolName === "apply_patch") {
      const patchText = extractPatchTextFromToolInput(toolInput);
      for (const pf of parseApplyPatchCommand(patchText)) {
        if (pf.kind === "delete") continue;
        rawPaths.push(pf.moveToPath ?? pf.filePath);
      }
    } else if (toolName === "MultiEdit") {
      if (typeof toolInput["file_path"] === "string") {
        rawPaths.push(toolInput["file_path"]);
      }
      for (const op of extractMultiEditOps(toolInput)) {
        rawPaths.push(op.filePath);
      }
    } else if (toolName === "Edit" || toolName === "Write") {
      if (typeof toolInput["file_path"] === "string") {
        rawPaths.push(toolInput["file_path"]);
      }
    }

    const codeSet = new Set<string>();
    const snapSet = new Set<string>();
    for (const p of rawPaths) {
      const rel = toWorkspaceRelPath(canonicalRoot, p);
      if (isSnapshotFilePath(rel)) {
        snapSet.add(rel);
      } else if (isCodeFilePath(rel)) {
        codeSet.add(rel);
      }
    }
    return {
      codeFiles: [...codeSet],
      snapshotFiles: [...snapSet],
    };
  };

  const getHealth = (): HookHealthSnapshot => {
    const tsReady = rootTsEngineRes.tag === "Ok" && tsErrors.length === 0;
    return {
      ok: tsReady,
      tsReady,
      tsErrors: [...tsErrors],
      graphReady: memoryGraph !== null,
      graphIndexedFiles,
      root: canonicalRoot,
      tsEnginesLoaded: [...tsEngines.values()].filter((r) => r.tag === "Ok").length,
      counters: { ...counters },
    };
  };

  const getMetrics = (): HookServerCounters => ({ ...counters });

  // Log initial startup health summary
  const initialHealth = getHealth();
  logHealth({
    level: initialHealth.ok ? "info" : "error",
    component: "server",
    event: "startup",
    detail: initialHealth.ok
      ? "Aileron hook server initialized"
      : `Aileron hook server degraded: ${initialHealth.tsErrors.join("; ")}`,
    meta: {
      ok: initialHealth.ok,
      tsReady: initialHealth.tsReady,
      graphReady: initialHealth.graphReady,
      graphIndexedFiles: initialHealth.graphIndexedFiles,
    },
  });

  const handleHookPayload = async (payload: HookEventPayload): Promise<HookDispatchResult> => {
    const t0 = performance.now();
    counters.hookCalls += 1;

    const eventName = payload.hook_event_name ?? "";
    const toolName = payload.tool_name ?? "";
    const toolInput = payload.tool_input ?? {};
    const sessionId = payload.session_id ?? "default";

    // ------------------------------------------------------------------------
    // 1. PreToolUse: apply_patch / Edit / Write / MultiEdit -> BehaviorIR v3
    // ------------------------------------------------------------------------
    if (
      eventName === "PreToolUse" &&
      (toolName === "apply_patch" ||
        toolName === "Edit" ||
        toolName === "Write" ||
        toolName === "MultiEdit")
    ) {
      const candidates = buildPreWriteCandidates(toolName, toolInput);
      const hardBlocks: string[] = [];
      const prodDrifts: string[] = [];
      const tiers: V3DecisionTier[] = [];

      for (const c of candidates) {
        const verdictRes = evaluateV3({
          workspaceRoot: canonicalRoot,
          editedFile: c.rel,
          contentBefore: c.before,
          contentAfter: c.after,
          surface: "hook",
          deadlineMs: behaviorDeadlineMs,
          ...(options.prodProfile !== undefined ? { prodProfile: options.prodProfile } : {}),
          ...(preWriteDeltaContract !== undefined ? { deltaContract: preWriteDeltaContract } : {}),
        });

        if (verdictRes.tag === "Err") {
          logHealth({
            level: "error",
            component: "behavior_ir_v3",
            event: "gate_error",
            detail: `${verdictRes.error.kind}: ${JSON.stringify(verdictRes.error)}`,
            meta: { file: c.rel },
          });
          continue;
        }

        const verdict = verdictRes.value;
        tiers.push(verdict.tier);

        if (verdict.tier === "HARD_BLOCK") {
          const fb = formatV3GateFeedback(verdict) || verdict.summary;
          hardBlocks.push(fb);
        } else if (verdict.tier === "PROD_DRIFT" && verdict.emitHookOutput) {
          const fb = formatV3GateFeedback(verdict) || verdict.summary;
          prodDrifts.push(fb);
        } else if (verdict.tier === "SILENT_DELTA") {
          counters.silentDeltas += 1;
        }
      }

      const overallTier = joinDecisionTiers(tiers);
      const elapsedMs = Number((performance.now() - t0).toFixed(2));

      if (hardBlocks.length > 0) {
        counters.preWriteBlocks += hardBlocks.length;
        const body: HookResponseBody = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `[AILERON_PREWRITE_BLOCK]\n${hardBlocks.join("\n")}`,
          },
        };
        logMetric({
          event: eventName,
          tool: toolName,
          files: candidates.length,
          blocks: hardBlocks.length,
          hints: 0,
          hasTsError: false,
          tsErrorsCaught: 0,
          emitHookOutput: true,
          snapshotWarning: false,
          tier: "HARD_BLOCK",
          elapsedMs,
        });
        return {
          httpStatus: 200,
          emitHookOutput: true,
          body,
          tier: "HARD_BLOCK",
          tsErrorsCaught: 0,
          hasTsError: false,
          blocks: hardBlocks.length,
          hints: 0,
          snapshotWarning: false,
          mutatedFiles: candidates.map((c) => c.rel),
          elapsedMs,
        };
      }

      if (prodDrifts.length > 0) {
        counters.prodDrifts += prodDrifts.length;
        counters.hintsEmitted += prodDrifts.length;
        const body: HookResponseBody = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: `[AILERON_PROD_DRIFT]\n${prodDrifts.join("\n")}`,
          },
        };
        logMetric({
          event: eventName,
          tool: toolName,
          files: candidates.length,
          blocks: 0,
          hints: prodDrifts.length,
          hasTsError: false,
          tsErrorsCaught: 0,
          emitHookOutput: true,
          snapshotWarning: false,
          tier: "PROD_DRIFT",
          elapsedMs,
        });
        return {
          httpStatus: 200,
          emitHookOutput: true,
          body,
          tier: "PROD_DRIFT",
          tsErrorsCaught: 0,
          hasTsError: false,
          blocks: 0,
          hints: prodDrifts.length,
          snapshotWarning: false,
          mutatedFiles: candidates.map((c) => c.rel),
          elapsedMs,
        };
      }

      // Monotonic silence on SILENT_DELTA and ALLOW (emitHookOutput: false)
      logMetric({
        event: eventName,
        tool: toolName,
        files: candidates.length,
        blocks: 0,
        hints: 0,
        hasTsError: false,
        tsErrorsCaught: 0,
        emitHookOutput: false,
        snapshotWarning: false,
        tier: overallTier,
        elapsedMs,
      });
      return {
        httpStatus: 200,
        emitHookOutput: false,
        body: null,
        tier: overallTier,
        tsErrorsCaught: 0,
        hasTsError: false,
        blocks: 0,
        hints: 0,
        snapshotWarning: false,
        mutatedFiles: candidates.map((c) => c.rel),
        elapsedMs,
      };
    }

    // ------------------------------------------------------------------------
    // 2. PreToolUse(Bash): snapshot dirty file mtimes before shell execution
    // ------------------------------------------------------------------------
    if (eventName === "PreToolUse" && toolName === "Bash") {
      const snap = captureWorkspaceSnapshot();
      bashSnapshotsBySession.set(sessionId, snap);
      lastBashSnapshot = snap;
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      logMetric({
        event: eventName,
        tool: toolName,
        files: snap.size,
        blocks: 0,
        hints: 0,
        hasTsError: false,
        tsErrorsCaught: 0,
        emitHookOutput: false,
        snapshotWarning: false,
        elapsedMs,
      });
      return {
        httpStatus: 200,
        emitHookOutput: false,
        body: null,
        tsErrorsCaught: 0,
        hasTsError: false,
        blocks: 0,
        hints: 0,
        snapshotWarning: false,
        mutatedFiles: [],
        elapsedMs,
      };
    }

    // ------------------------------------------------------------------------
    // 3. PostToolUse: apply_patch / Edit / Write / MultiEdit
    //    -> Warm TsEngine diagnostics + in-RAM WingboxMemoryGraph impact
    // ------------------------------------------------------------------------
    if (
      eventName === "PostToolUse" &&
      (toolName === "apply_patch" ||
        toolName === "Edit" ||
        toolName === "Write" ||
        toolName === "MultiEdit")
    ) {
      const { codeFiles, snapshotFiles } = extractPostWritePaths(toolName, toolInput);
      const parts: string[] = [];

      const tsDiag = getTsDiagnosticsHint(codeFiles);
      if (tsDiag.text.length > 0) {
        parts.push(tsDiag.text);
        counters.tsErrorsCaught += tsDiag.errorCount;
      }

      for (const rel of codeFiles.filter((f) => !isTestFilePath(f)).slice(0, 3)) {
        const imp = queryInRamImpactHint(rel);
        if (imp !== null) parts.push(imp);
      }

      let snapshotWarning = false;
      if (snapshotFiles.length > 0) {
        snapshotWarning = true;
        counters.snapshotWarnings += 1;
        parts.push(
          `[AILERON_SNAPSHOT_WARNING] Direct snapshot file modification detected (${snapshotFiles.join(", ")}). Verify HEAD snapshots were not rewritten to mask a production regression.`,
        );
      }

      const deltaRes = evaluatePostWriteDeltaSession(codeFiles);
      if (deltaRes.hint !== null) {
        parts.push(deltaRes.hint);
      }

      // Keep baseline snapshot aligned after direct editor mutations
      if (codeFiles.length > 0 || snapshotFiles.length > 0) {
        lastBashSnapshot = captureWorkspaceSnapshot();
      }

      const emitHookOutput = parts.length > 0;
      if (emitHookOutput) counters.hintsEmitted += parts.length;
      const elapsedMs = Number((performance.now() - t0).toFixed(2));

      logMetric({
        event: eventName,
        tool: toolName,
        files: codeFiles.length + snapshotFiles.length,
        blocks: 0,
        hints: parts.length,
        hasTsError: tsDiag.errorCount > 0,
        tsErrorsCaught: tsDiag.errorCount,
        emitHookOutput,
        snapshotWarning,
        ...(deltaRes.checkpoint !== null
          ? {
              deltaStep: deltaRes.checkpoint.step,
              deltaPotential: deltaRes.checkpoint.lyapunovPotential,
              deltaTrend: deltaRes.checkpoint.trend,
            }
          : {}),
        elapsedMs,
      });

      const body: HookResponseBody | null = emitHookOutput
        ? {
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: parts.join("\n\n").slice(0, 2000),
            },
          }
        : null;

      return {
        httpStatus: 200,
        emitHookOutput,
        body,
        tsErrorsCaught: tsDiag.errorCount,
        hasTsError: tsDiag.errorCount > 0,
        blocks: 0,
        hints: parts.length,
        snapshotWarning,
        mutatedFiles: [...codeFiles, ...snapshotFiles],
        elapsedMs,
      };
    }

    // ------------------------------------------------------------------------
    // 4. PostToolUse(Bash): diff shell-mutated files -> TsEngine + Wingbox
    //    + snapshot update warning (`jest -u` / `--updateSnapshot` / `.snap`)
    // ------------------------------------------------------------------------
    if (eventName === "PostToolUse" && toolName === "Bash") {
      const preSnap = bashSnapshotsBySession.get(sessionId) ?? lastBashSnapshot;
      const postSnap = captureWorkspaceSnapshot();
      bashSnapshotsBySession.set(sessionId, postSnap);
      lastBashSnapshot = postSnap;

      const diff = diffWorkspaceSnapshots(preSnap, postSnap);
      const bashCmd = extractBashCommandFromToolInput(toolInput);
      const snapCmdReason = detectSnapshotUpdateCommand(bashCmd);
      const parts: string[] = [];

      let tsErrorCount = 0;
      let bashDeltaCheckpoint: DeltaCheckpoint | null = null;
      if (diff.mutatedCodeFiles.length > 0) {
        counters.bashMutatedFilesChecked += diff.mutatedCodeFiles.length;
        const tsDiag = getTsDiagnosticsHint(diff.mutatedCodeFiles);
        if (tsDiag.text.length > 0) {
          parts.push(tsDiag.text);
          tsErrorCount = tsDiag.errorCount;
          counters.tsErrorsCaught += tsDiag.errorCount;
        }
        for (const rel of diff.mutatedCodeFiles.filter((f) => !isTestFilePath(f)).slice(0, 3)) {
          const imp = queryInRamImpactHint(rel);
          if (imp !== null) parts.push(imp);
        }
        const deltaRes = evaluatePostWriteDeltaSession(diff.mutatedCodeFiles);
        bashDeltaCheckpoint = deltaRes.checkpoint;
        if (deltaRes.hint !== null) {
          parts.push(deltaRes.hint);
        }
      }

      let snapshotWarning = false;
      if (snapCmdReason !== null || diff.mutatedSnapshotFiles.length > 0) {
        snapshotWarning = true;
        counters.snapshotWarnings += 1;
        const reasons: string[] = [];
        if (snapCmdReason !== null) reasons.push(`command flag '${snapCmdReason}'`);
        if (diff.mutatedSnapshotFiles.length > 0) {
          reasons.push(`modified snapshots: ${diff.mutatedSnapshotFiles.slice(0, 4).join(", ")}`);
        }
        parts.push(
          `[AILERON_SNAPSHOT_WARNING] Snapshot update detected (${reasons.join("; ")}). Verify existing HEAD snapshots were not overwritten to mask a production regression; inspect with 'git diff HEAD -- *.snap'.`,
        );
      }

      // Also surface in-RAM Wingbox failure impact for referenced non-mutated source files
      const mutatedSet = new Set<string>(diff.mutatedCodeFiles);
      const failedRefs = extractFailedBashReferencedFiles(payload.tool_response).filter(
        (rel) => !mutatedSet.has(rel) && !isTestFilePath(rel),
      );
      for (const rel of failedRefs.slice(0, 2)) {
        if (!existsSync(join(canonicalRoot, rel))) continue;
        const imp = queryInRamImpactHint(rel);
        if (imp !== null) parts.push(imp);
      }

      const emitHookOutput = parts.length > 0;
      if (emitHookOutput) counters.hintsEmitted += parts.length;
      const elapsedMs = Number((performance.now() - t0).toFixed(2));

      logMetric({
        event: eventName,
        tool: toolName,
        files: diff.mutatedCodeFiles.length + diff.mutatedSnapshotFiles.length,
        blocks: 0,
        hints: parts.length,
        hasTsError: tsErrorCount > 0,
        tsErrorsCaught: tsErrorCount,
        emitHookOutput,
        snapshotWarning,
        ...(bashDeltaCheckpoint !== null
          ? {
              deltaStep: bashDeltaCheckpoint.step,
              deltaPotential: bashDeltaCheckpoint.lyapunovPotential,
              deltaTrend: bashDeltaCheckpoint.trend,
            }
          : {}),
        elapsedMs,
      });

      const body: HookResponseBody | null = emitHookOutput
        ? {
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: parts.join("\n\n").slice(0, 2000),
            },
          }
        : null;

      return {
        httpStatus: 200,
        emitHookOutput,
        body,
        tsErrorsCaught: tsErrorCount,
        hasTsError: tsErrorCount > 0,
        blocks: 0,
        hints: parts.length,
        snapshotWarning,
        mutatedFiles: [...diff.mutatedCodeFiles, ...diff.mutatedSnapshotFiles],
        elapsedMs,
      };
    }

    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    return {
      httpStatus: 200,
      emitHookOutput: false,
      body: null,
      tsErrorsCaught: 0,
      hasTsError: false,
      blocks: 0,
      hints: 0,
      snapshotWarning: false,
      mutatedFiles: [],
      elapsedMs,
    };
  };

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      const health = getHealth();
      return Response.json(health, { status: health.ok ? 200 : 503 });
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      return Response.json(getMetrics(), { status: 200 });
    }

    if (req.method === "POST" && url.pathname === "/hook") {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logHealth({
          level: "warn",
          component: "http",
          event: "malformed_json",
          detail: msg,
        });
        return new Response("", { status: 200 });
      }

      const parsed = parseHookEventPayload(raw);
      if (parsed.tag === "Err") {
        logHealth({
          level: "warn",
          component: "http",
          event: "invalid_payload",
          detail: parsed.error.kind === "InvalidPayload" ? parsed.error.detail : parsed.error.kind,
        });
        return new Response("", { status: 200 });
      }

      const dispatched = await handleHookPayload(parsed.value);
      if (dispatched.emitHookOutput && dispatched.body !== null) {
        return Response.json(dispatched.body, { status: dispatched.httpStatus });
      }
      return new Response("", { status: dispatched.httpStatus });
    }

    return new Response("", { status: 404 });
  };

  const start = (port = 0): Result<HookServerError, StartedHookServer> => {
    try {
      const srv = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: fetchHandler,
      });
      const boundPort = srv.port ?? port;
      if (options.portFile !== undefined) {
        mkdirSync(dirname(options.portFile), { recursive: true });
        writeFileSync(options.portFile, String(boundPort), "utf8");
      }
      return Ok({
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}`,
        stop: () => {
          srv.stop(true);
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHealth({
        level: "error",
        component: "server",
        event: "start_failed",
        detail: msg,
      });
      return Err({ kind: "ServerStartFailed", detail: msg });
    }
  };

  const dispose = (): void => {
    for (const res of tsEngines.values()) {
      if (res.tag === "Ok") {
        res.value.dispose();
      }
    }
    tsEngines.clear();
    try {
      shutdownBehaviorIRWorker();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHealth({
        level: "warn",
        component: "behavior_ir_v3",
        event: "shutdown_error",
        detail: msg,
      });
    }
  };

  return {
    root: canonicalRoot,
    fetch: fetchHandler,
    handleHookPayload,
    getHealth,
    getMetrics,
    start,
    dispose,
  };
}

// ============================================================================
// 4. CLI Entrypoint (`if (import.meta.main)`)
// ============================================================================

function initCliDeltaOptions(cfg: HookServerCliConfig): {
  readonly deltaSession?: DeltaSessionState;
  readonly deltaSpec?: BehavioralDeltaSpec;
  readonly deltaBaselineFiles?: Readonly<Record<string, string>>;
  readonly enforceDeltaContractPreWrite?: boolean;
} {
  const readSafeFiles = (relPaths: readonly string[]): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const raw of relPaths) {
      const rel = normalizeRelPath(raw);
      if (!isCodeFilePath(rel)) continue;
      const abs = resolve(cfg.root, rel);
      if (!existsSync(abs)) continue;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_HASH_BYTES) continue;
        out[rel] = readFileSync(abs, "utf8");
      } catch {
        // Ignore unreadable file
      }
    }
    return out;
  };

  if (cfg.deltaSpecPath !== undefined) {
    if (!existsSync(cfg.deltaSpecPath)) {
      process.stderr.write(`[aileron-hook-server] delta spec not found: ${cfg.deltaSpecPath}\n`);
      return {};
    }
    try {
      const parsed = JSON.parse(readFileSync(cfg.deltaSpecPath, "utf8")) as BehavioralDeltaSpec;
      const baseFiles = readSafeFiles([
        ...(parsed.allowedFiles ?? []),
        ...(parsed.requirements ?? []).map((r) => r.file ?? "").filter((f) => f.length > 0),
      ]);
      const irRes =
        Object.keys(baseFiles).length > 0
          ? extractBehaviorIRFromFiles(baseFiles)
          : Ok<string, readonly IRModule[]>([]);
      if (irRes.tag === "Ok") {
        const sessRes = createDeltaSession(parsed, linkBehaviorProgram(irRes.value));
        if (sessRes.tag === "Ok") {
          return {
            deltaSession: sessRes.value,
            deltaSpec: parsed,
            deltaBaselineFiles: baseFiles,
            enforceDeltaContractPreWrite: true,
          };
        }
      }
      return { deltaSpec: parsed, deltaBaselineFiles: baseFiles, enforceDeltaContractPreWrite: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[aileron-hook-server] invalid delta spec: ${msg}\n`);
      return {};
    }
  }

  if (cfg.deltaAuto && cfg.promptFile !== undefined && existsSync(cfg.promptFile)) {
    try {
      const prompt = readFileSync(cfg.promptFile, "utf8").trim();
      const candSet = new Set<string>();
      for (const cf of cfg.candidateFiles ?? []) {
        if (!isTestFilePath(cf)) candSet.add(normalizeRelPath(cf));
      }
      const re = /\b((?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_@.-]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go))\b/g;
      for (const m of prompt.matchAll(re)) {
        if (m[1]) candSet.add(normalizeRelPath(m[1]));
      }
      if (candSet.size === 0) {
        const graph = WingboxMemoryGraph.loadForWorkspace(cfg.root);
        if (graph !== null) {
          const tokens = prompt
            .split(/[^A-Za-z0-9_]+/)
            .filter((t) => t.length >= 4 && /[A-Za-z]/.test(t))
            .slice(0, 12);
          const searchHits = graph.querySearchPaths(tokens.join(" "), 12);
          for (const h of searchHits) {
            if (!isTestFilePath(h)) candSet.add(normalizeRelPath(h));
          }
        }
      }
      const baseFiles = readSafeFiles([...candSet].slice(0, 20));
      if (Object.keys(baseFiles).length === 0) return {};
      const irRes = extractBehaviorIRFromFiles(baseFiles);
      if (irRes.tag === "Err") return {};
      const beforeProg = linkBehaviorProgram(irRes.value);
      const specRes = deriveDeltaSpecFromTask({
        id: "hook-auto-delta",
        task: prompt,
        beforeProgram: beforeProg,
      });
      if (specRes.tag === "Err" || specRes.value.requirements.length === 0) return {};
      const sessRes = createDeltaSession(specRes.value, beforeProg);
      if (sessRes.tag === "Err") return {};
      return {
        deltaSession: sessRes.value,
        deltaSpec: specRes.value,
        deltaBaselineFiles: baseFiles,
        enforceDeltaContractPreWrite: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[aileron-hook-server] delta-auto init skipped: ${msg}\n`);
    }
  }
  return {};
}

if (import.meta.main) {
  const cliRes = parseHookServerCliArgs(process.argv.slice(2));
  if (cliRes.tag === "Err") {
    process.stderr.write(`[aileron-hook-server] ${cliRes.error.kind}: ${JSON.stringify(cliRes.error)}\n`);
    process.exit(2);
  }
  const cfg = cliRes.value;
  const deltaOpts = initCliDeltaOptions(cfg);
  const controller = createHookServer({
    root: cfg.root,
    ...(cfg.portFile !== undefined ? { portFile: cfg.portFile } : {}),
    ...(cfg.metricsFile !== undefined ? { metricsFile: cfg.metricsFile } : {}),
    ...(cfg.healthFile !== undefined ? { healthFile: cfg.healthFile } : {}),
    ...deltaOpts,
  });

  const startedRes = controller.start(cfg.port);
  if (startedRes.tag === "Err") {
    process.stderr.write(
      `[aileron-hook-server] failed to bind HTTP server: ${startedRes.error.kind}\n`,
    );
    controller.dispose();
    process.exit(1);
  }
  const started = startedRes.value;

  const cleanup = (): void => {
    started.stop();
    controller.dispose();
    process.exit(0);
  };
  process.once("SIGTERM", cleanup);
  process.once("SIGINT", cleanup);
}
