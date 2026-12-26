// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * CLI Turn-0 Initialization and Telemetry Helpers for BehaviorIR v2 DeltaSession (Step 3).
 *
 * Pure domain helpers (zero `any`, zero `try/catch`, `Result<string, T>`) handle:
 *   - Strict validation of `--delta-spec <json-path>` payloads into `BehavioralDeltaSpec`.
 *   - Deterministic extraction of turn-0 candidate files from task prompt + Wingbox `initialTaskMap`.
 *   - Structured JSONL telemetry serialization for `delta_init`, `delta_checkpoint`, and `delta_stop_readiness`.
 *
 * Filesystem reads and in-memory BehaviorIR extraction live strictly in the adapter functions
 * at the bottom of this module and never write `.wingbox` artifacts into the workspace.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  extractBehaviorIRFromFiles,
  type BehaviorExtractorConfig,
} from "../../aileron-ide/src/behavior-engine.ts";
import {
  createDeltaSession,
  deriveDeltaSpecFromTask,
  type BehavioralDeltaSpec,
  type DeltaCheckpoint,
  type DeltaRequirement,
  type DeltaRequirementKind,
  type DeltaSessionState,
  type DeltaStopReadiness,
  type ExpectedOutcomeKind,
} from "../../aileron-ide/src/behavior-ir-v2/index.ts";
import { linkBehaviorProgram, type IRModule } from "../../aileron-ide/src/graph-evaluator.ts";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";

/* =========================================================================
 * Public Types
 * ========================================================================= */

export type DeltaCliMode = "off" | "spec" | "auto";

export type DeltaCliInitOutcome =
  | { readonly tag: "Disabled" }
  | {
      readonly tag: "Attached";
      readonly mode: "spec" | "auto";
      readonly spec: BehavioralDeltaSpec;
      readonly session: DeltaSessionState;
      readonly candidateFiles: readonly string[];
      readonly initialPotential: number;
      readonly baselineFileContents: Readonly<Record<string, string>>;
    }
  | {
      readonly tag: "Skipped";
      readonly mode: "spec" | "auto";
      readonly reason: string;
      readonly candidateFiles: readonly string[];
    }
  | {
      readonly tag: "Failed";
      readonly mode: "spec" | "auto";
      readonly error: string;
      readonly candidateFiles: readonly string[];
    };

export interface InitializeDeltaSessionInput {
  readonly cwd: string;
  readonly prompt: string;
  readonly deltaSpecPath?: string;
  readonly deltaAuto: boolean;
  readonly initialMap: string | null;
  readonly extraCandidateFiles?: readonly string[];
  readonly maxCandidateFiles?: number;
  readonly extractBehaviorIR?: (
    files: Readonly<Record<string, string>>,
  ) => Result<string, readonly IRModule[]>;
  readonly extractorConfig?: BehaviorExtractorConfig;
}

/* =========================================================================
 * Constants
 * ========================================================================= */

const SUPPORTED_CODE_FILE_RE = /\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go)$/i;
const PROMPT_CODE_PATH_RE =
  /(?:^|[\s(`"'[,;:])((?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_@.-]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go))\b/g;
const BACKTICK_CODE_PATH_RE =
  /`([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|go))`/g;
const IGNORED_PATH_SEG_RE = /(?:^|\/)(?:\.wingbox|\.aileron|node_modules|\.git|dist|build)(?:\/|$)/;
const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$)/i;
const MAX_CANDIDATE_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_CANDIDATE_FILES = 20;

/* =========================================================================
 * Pure Helpers (Zero I/O, Zero `any`, Zero `try/catch`)
 * ========================================================================= */

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRelPath(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function isSupportedDeltaCodeFile(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (norm.length === 0 || norm.startsWith("../") || norm.startsWith("/")) return false;
  if (IGNORED_PATH_SEG_RE.test(norm)) return false;
  return SUPPORTED_CODE_FILE_RE.test(norm);
}

function parseStringArray(
  raw: unknown,
  fieldName: string,
  allowUndefined = false,
): Result<string, readonly string[] | undefined> {
  if (raw === undefined) {
    return allowUndefined ? Ok(undefined) : Err(`Field "${fieldName}" must be a string array.`);
  }
  if (!Array.isArray(raw)) {
    return Err(`Field "${fieldName}" must be a string array.`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (typeof item !== "string") {
      return Err(`Field "${fieldName}[${i}]" must be a string.`);
    }
    const clean = item.trim();
    if (clean.length > 0) out.push(clean);
  }
  return Ok(out);
}

function parseRequirementKind(raw: unknown): Result<string, DeltaRequirementKind> {
  if (raw === "behavior_change" || raw === "new_proc" || raw === "forbid_effect") {
    return Ok(raw);
  }
  return Err(
    `Invalid requirement kind "${String(raw)}". Expected "behavior_change", "new_proc", or "forbid_effect".`,
  );
}

function parseExpectedOutcome(raw: unknown): Result<string, ExpectedOutcomeKind | undefined> {
  if (raw === undefined) return Ok(undefined);
  if (raw === "ok" || raw === "error" || raw === "any") return Ok(raw);
  return Err(`Invalid expectedOutcome "${String(raw)}". Expected "ok", "error", or "any".`);
}

function parseDeltaRequirement(raw: unknown, index: number): Result<string, DeltaRequirement> {
  if (!isRecord(raw)) {
    return Err(`requirements[${index}] must be an object.`);
  }
  const id = typeof raw["id"] === "string" ? raw["id"].trim() : "";
  if (id.length === 0) {
    return Err(`requirements[${index}].id must be a non-empty string.`);
  }
  const description = typeof raw["description"] === "string" ? raw["description"].trim() : "";
  if (description.length === 0) {
    return Err(`requirements[${index}].description must be a non-empty string.`);
  }
  const kindRes = parseRequirementKind(raw["kind"]);
  if (kindRes.tag === "Err") return Err(`requirements[${index}]: ${kindRes.error}`);

  const outcomeRes = parseExpectedOutcome(raw["expectedOutcome"]);
  if (outcomeRes.tag === "Err") return Err(`requirements[${index}]: ${outcomeRes.error}`);

  const reqEffRes = parseStringArray(
    raw["requiredEffectSubstr"],
    `requirements[${index}].requiredEffectSubstr`,
    true,
  );
  if (reqEffRes.tag === "Err") return reqEffRes;

  const forbEffRes = parseStringArray(
    raw["forbiddenEffectSubstr"],
    `requirements[${index}].forbiddenEffectSubstr`,
    true,
  );
  if (forbEffRes.tag === "Err") return forbEffRes;

  const forbLoopRes = parseStringArray(
    raw["forbidLoopEffectSubstr"],
    `requirements[${index}].forbidLoopEffectSubstr`,
    true,
  );
  if (forbLoopRes.tag === "Err") return forbLoopRes;

  const file = typeof raw["file"] === "string" && raw["file"].trim().length > 0
    ? normalizeRelPath(raw["file"])
    : undefined;
  const owner = typeof raw["owner"] === "string" && raw["owner"].trim().length > 0
    ? raw["owner"].trim()
    : undefined;
  const procName = typeof raw["procName"] === "string" && raw["procName"].trim().length > 0
    ? raw["procName"].trim()
    : undefined;
  const matchSubstring =
    typeof raw["matchSubstring"] === "boolean" ? raw["matchSubstring"] : undefined;

  return Ok({
    id,
    description,
    kind: kindRes.value,
    ...(file !== undefined ? { file } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(procName !== undefined ? { procName } : {}),
    ...(matchSubstring !== undefined ? { matchSubstring } : {}),
    ...(outcomeRes.value !== undefined ? { expectedOutcome: outcomeRes.value } : {}),
    ...(reqEffRes.value !== undefined && reqEffRes.value.length > 0
      ? { requiredEffectSubstr: reqEffRes.value }
      : {}),
    ...(forbEffRes.value !== undefined && forbEffRes.value.length > 0
      ? { forbiddenEffectSubstr: forbEffRes.value }
      : {}),
    ...(forbLoopRes.value !== undefined && forbLoopRes.value.length > 0
      ? { forbidLoopEffectSubstr: forbLoopRes.value }
      : {}),
  });
}

export function parseBehavioralDeltaSpecValue(raw: unknown): Result<string, BehavioralDeltaSpec> {
  if (!isRecord(raw)) {
    return Err("Delta spec JSON root must be an object.");
  }
  const id = typeof raw["id"] === "string" ? raw["id"].trim() : "";
  if (id.length === 0) {
    return Err('Delta spec field "id" must be a non-empty string.');
  }
  const task = typeof raw["task"] === "string" ? raw["task"].trim() : "";
  if (task.length === 0) {
    return Err('Delta spec field "task" must be a non-empty string.');
  }

  const allowedFilesRes = parseStringArray(raw["allowedFiles"] ?? [], "allowedFiles");
  if (allowedFilesRes.tag === "Err") return allowedFilesRes;
  const allowedProcsRes = parseStringArray(raw["allowedProcs"] ?? [], "allowedProcs");
  if (allowedProcsRes.tag === "Err") return allowedProcsRes;

  const rawReqs = raw["requirements"];
  if (!Array.isArray(rawReqs) || rawReqs.length === 0) {
    return Err('Delta spec field "requirements" must be a non-empty array.');
  }
  const requirements: DeltaRequirement[] = [];
  for (let i = 0; i < rawReqs.length; i += 1) {
    const reqRes = parseDeltaRequirement(rawReqs[i], i);
    if (reqRes.tag === "Err") return reqRes;
    requirements.push(reqRes.value);
  }

  const allowChaosRegressions =
    typeof raw["allowChaosRegressions"] === "boolean" ? raw["allowChaosRegressions"] : undefined;
  const allowTestFiles =
    typeof raw["allowTestFiles"] === "boolean" ? raw["allowTestFiles"] : undefined;

  return Ok({
    id,
    task,
    allowedFiles: (allowedFilesRes.value ?? []).map(normalizeRelPath),
    allowedProcs: allowedProcsRes.value ?? [],
    requirements,
    ...(allowChaosRegressions !== undefined ? { allowChaosRegressions } : {}),
    ...(allowTestFiles !== undefined ? { allowTestFiles } : {}),
  });
}

export function extractPromptCandidateFiles(prompt: string): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string): void => {
    const norm = normalizeRelPath(raw);
    if (!isSupportedDeltaCodeFile(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const m of prompt.matchAll(PROMPT_CODE_PATH_RE)) {
    if (m[1]) push(m[1]);
  }
  for (const m of prompt.matchAll(BACKTICK_CODE_PATH_RE)) {
    if (m[1]) push(m[1]);
  }
  return out;
}

export function extractInitialMapCandidateFiles(initialMap: string | null): readonly string[] {
  if (initialMap === null || initialMap.trim().length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of initialMap.matchAll(PROMPT_CODE_PATH_RE)) {
    const raw = m[1];
    if (!raw) continue;
    const norm = normalizeRelPath(raw);
    if (!isSupportedDeltaCodeFile(norm) || TEST_PATH_RE.test(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function selectTurn0DeltaCandidateFiles(params: {
  readonly promptFiles: readonly string[];
  readonly mapFiles: readonly string[];
  readonly extraFiles?: readonly string[];
  readonly fileExists: (relPath: string) => boolean;
  readonly maxFiles?: number;
}): readonly string[] {
  const limit = params.maxFiles ?? DEFAULT_MAX_CANDIDATE_FILES;
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (rel: string): void => {
    if (out.length >= limit) return;
    const norm = normalizeRelPath(rel);
    if (!isSupportedDeltaCodeFile(norm) || seen.has(norm)) return;
    if (!params.fileExists(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const pf of params.promptFiles) add(pf);
  for (const mf of params.mapFiles) add(mf);
  for (const ef of params.extraFiles ?? []) add(ef);
  return out;
}

export function deriveAutoDeltaSpecId(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "auto-delta";
  const slug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug.length > 0 ? `auto-${slug}` : "auto-delta";
}

export function formatDeltaCheckpointTelemetry(
  checkpoint: DeltaCheckpoint,
): Readonly<Record<string, unknown>> {
  return {
    type: "delta_checkpoint",
    specId: checkpoint.verification.specId,
    step: checkpoint.step,
    ...(checkpoint.label !== undefined ? { label: checkpoint.label } : {}),
    lyapunovPotential: checkpoint.lyapunovPotential,
    lyapunovDelta: checkpoint.lyapunovDelta,
    trend: checkpoint.trend,
    satisfiedCount: checkpoint.verification.progress.satisfiedCount,
    requiredCount: checkpoint.verification.progress.requiredCount,
    missingCount: checkpoint.verification.missing.length,
    extraCount: checkpoint.verification.extras.length,
    newlySatisfiedIds: checkpoint.newlySatisfiedIds,
    regressedRequirementIds: checkpoint.regressedRequirementIds,
    newlyIntroducedExtras: checkpoint.newlyIntroducedExtras.map((e) => ({
      kind: e.kind,
      file: e.file,
      procKey: e.procKey,
    })),
    resolvedExtras: checkpoint.resolvedExtras.map((e) => ({
      kind: e.kind,
      file: e.file,
      procKey: e.procKey,
    })),
    progressHint: checkpoint.progressHint,
  };
}

export function formatDeltaStopReadinessTelemetry(
  readiness: DeltaStopReadiness,
  phase: "pre_stop" | "final",
  deltaPreStopNudges: number,
): Readonly<Record<string, unknown>> {
  const missingCount = readiness.remainingRequirements.length;
  const extraCount = readiness.extraDivergences.length;
  return {
    type: "delta_stop_readiness",
    phase,
    specId: readiness.specId,
    allowStop: readiness.allowStop,
    trend: readiness.trend,
    lyapunovPotential: missingCount + 2 * extraCount,
    satisfiedCount: readiness.satisfiedCount,
    requiredCount: readiness.requiredCount,
    missingCount,
    extraCount,
    deltaPreStopNudges,
    remainingHints: readiness.remainingHints.slice(0, 5),
    revertExtraHints: readiness.revertExtraHints.slice(0, 5),
    summary: readiness.summary,
  };
}

/* =========================================================================
 * Adapter Boundary (Filesystem + In-Memory Wingbox BehaviorIR Extraction)
 * ========================================================================= */

function readCandidateFilesFromDisk(
  cwd: string,
  relPaths: readonly string[],
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of relPaths) {
    const abs = resolve(cwd, rel);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_CANDIDATE_FILE_BYTES) continue;
      out[rel] = readFileSync(abs, "utf8");
    } catch {
      // Skip unreadable candidate file
    }
  }
  return out;
}

export function loadBehavioralDeltaSpecFromFile(
  specPath: string,
): Result<string, BehavioralDeltaSpec> {
  if (!existsSync(specPath)) {
    return Err(`Delta spec file not found: ${specPath}`);
  }
  let rawText: string;
  try {
    rawText = readFileSync(specPath, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err(`Failed reading delta spec file ${specPath}: ${msg}`);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err(`Invalid JSON in delta spec file ${specPath}: ${msg}`);
  }
  return parseBehavioralDeltaSpecValue(parsedJson);
}

export function initializeDeltaSessionForCli(
  input: InitializeDeltaSessionInput,
): DeltaCliInitOutcome {
  if (input.deltaSpecPath === undefined && !input.deltaAuto) {
    return { tag: "Disabled" };
  }

  const extractIR =
    input.extractBehaviorIR ??
    ((files: Readonly<Record<string, string>>) =>
      extractBehaviorIRFromFiles(files, input.extractorConfig));

  const fileExists = (relPath: string): boolean => {
    const abs = resolve(input.cwd, relPath);
    if (!existsSync(abs)) return false;
    try {
      return statSync(abs).isFile();
    } catch {
      return false;
    }
  };

  if (input.deltaSpecPath !== undefined) {
    const specRes = loadBehavioralDeltaSpecFromFile(input.deltaSpecPath);
    if (specRes.tag === "Err") {
      return {
        tag: "Failed",
        mode: "spec",
        error: specRes.error,
        candidateFiles: [],
      };
    }
    const spec = specRes.value;
    const candidateFiles = selectTurn0DeltaCandidateFiles({
      promptFiles: [
        ...spec.allowedFiles,
        ...spec.requirements
          .map((r) => r.file ?? "")
          .filter((f) => f.length > 0),
      ],
      mapFiles: [],
      fileExists,
      maxFiles: input.maxCandidateFiles ?? DEFAULT_MAX_CANDIDATE_FILES,
    });
    const baselineContents = readCandidateFilesFromDisk(input.cwd, candidateFiles);
    const irRes =
      Object.keys(baselineContents).length > 0
        ? extractIR(baselineContents)
        : Ok<string, readonly IRModule[]>([]);
    if (irRes.tag === "Err") {
      return {
        tag: "Failed",
        mode: "spec",
        error: `Baseline BehaviorIR extraction failed: ${irRes.error}`,
        candidateFiles,
      };
    }
    const beforeProgram = linkBehaviorProgram(irRes.value);
    const sessRes = createDeltaSession(spec, beforeProgram);
    if (sessRes.tag === "Err") {
      return {
        tag: "Failed",
        mode: "spec",
        error: `Failed creating DeltaSession: ${sessRes.error.kind}`,
        candidateFiles,
      };
    }
    return {
      tag: "Attached",
      mode: "spec",
      spec,
      session: sessRes.value,
      candidateFiles,
      initialPotential: spec.requirements.length,
      baselineFileContents: baselineContents,
    };
  }

  // --delta-auto mode
  const promptFiles = extractPromptCandidateFiles(input.prompt);
  const mapFiles = extractInitialMapCandidateFiles(input.initialMap);
  const candidateFiles = selectTurn0DeltaCandidateFiles({
    promptFiles,
    mapFiles,
    extraFiles: input.extraCandidateFiles,
    fileExists,
    maxFiles: input.maxCandidateFiles ?? DEFAULT_MAX_CANDIDATE_FILES,
  });

  if (candidateFiles.length === 0) {
    return {
      tag: "Skipped",
      mode: "auto",
      reason: "no_candidate_source_files_found",
      candidateFiles: [],
    };
  }

  const baselineContents = readCandidateFilesFromDisk(input.cwd, candidateFiles);
  if (Object.keys(baselineContents).length === 0) {
    return {
      tag: "Skipped",
      mode: "auto",
      reason: "candidate_files_unreadable_or_too_large",
      candidateFiles,
    };
  }

  const irRes = extractIR(baselineContents);
  if (irRes.tag === "Err") {
    return {
      tag: "Skipped",
      mode: "auto",
      reason: `baseline_ir_extraction_failed: ${irRes.error}`,
      candidateFiles,
    };
  }

  const beforeProgram = linkBehaviorProgram(irRes.value);
  const derivedRes = deriveDeltaSpecFromTask({
    id: deriveAutoDeltaSpecId(input.prompt),
    task: input.prompt,
    beforeProgram,
  });

  if (derivedRes.tag === "Err") {
    const detail =
      derivedRes.error.kind === "NoCandidateRequirements"
        ? `${derivedRes.error.kind}: ${derivedRes.error.reason}`
        : derivedRes.error.kind;
    return {
      tag: "Skipped",
      mode: "auto",
      reason: detail,
      candidateFiles,
    };
  }

  const spec = derivedRes.value;
  if (spec.requirements.length === 0) {
    return {
      tag: "Skipped",
      mode: "auto",
      reason: "derived_spec_has_zero_requirements",
      candidateFiles,
    };
  }

  const sessRes = createDeltaSession(spec, beforeProgram);
  if (sessRes.tag === "Err") {
    return {
      tag: "Skipped",
      mode: "auto",
      reason: `create_delta_session_failed: ${sessRes.error.kind}`,
      candidateFiles,
    };
  }

  return {
    tag: "Attached",
    mode: "auto",
    spec,
    session: sessRes.value,
    candidateFiles,
    initialPotential: spec.requirements.length,
    baselineFileContents: baselineContents,
  };
}
