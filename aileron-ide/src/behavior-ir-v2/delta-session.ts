// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * BehaviorIR v2 Live Edit Loop Delta Session Manager (Step 2).
 *
 * Pure, immutable state machine tracking iterative edits against a
 * `BehavioralDeltaSpec` from a fixed `baselineProgram` (`State_0`) toward
 * `State_{n+1}`:
 *   - Computes scalar Lyapunov potential `V = missingCount + 2 * extraCount`
 *     and monotonic delta trend (`improving | stalled | regressing | converged`).
 *   - Flags newly introduced `EXTRA_PROC_DRIFT` / `EXTRA_FILE_DRIFT` (and
 *     forbidden effect / chaos / race regressions) immediately on each edit.
 *   - Evaluates `pre-stop` readiness (`allowStop`, concrete remaining-work hints,
 *     and concrete revert-extra hints).
 *
 * Strictly pure (zero disk I/O, zero `any`, zero `try/catch`, Result-typed, ASCII-only).
 */
import { Err, Ok, type Result } from "../result.ts";
import {
  evaluateDeltaSpec,
  formatDeltaSolverHint,
  type BehavioralDeltaSpec,
  type DeltaSpecError,
  type DeltaVerificationResult,
  type ExtraDivergence,
  type RequirementVerdict,
} from "./delta-spec.ts";
import type { V1IRProgram } from "./v1-to-v2-lower.ts";
import type { V2GateAdapterOptions } from "./v2-gate-adapter.ts";

/* =========================================================================
 * Public Types
 * ========================================================================= */

export type DeltaTrend = "improving" | "stalled" | "regressing" | "converged";

export type DeltaSessionError = DeltaSpecError;

export interface DeltaCheckpoint {
  readonly step: number;
  readonly label?: string;
  readonly verification: DeltaVerificationResult;
  readonly trend: DeltaTrend;
  /** Lyapunov potential V = missingCount + 2 * extraCount (0 = converged). */
  readonly lyapunovPotential: number;
  /** Change in Lyapunov potential vs previous step (or vs baseline potential on step 1). */
  readonly lyapunovDelta: number;
  readonly newlySatisfiedIds: readonly string[];
  readonly regressedRequirementIds: readonly string[];
  readonly newlyIntroducedExtras: readonly ExtraDivergence[];
  readonly resolvedExtras: readonly ExtraDivergence[];
  readonly progressHint: string;
}

export interface DeltaSessionState {
  readonly spec: BehavioralDeltaSpec;
  readonly baselineProgram: V1IRProgram;
  readonly options: V2GateAdapterOptions;
  readonly checkpoints: readonly DeltaCheckpoint[];
  readonly latestCheckpoint: DeltaCheckpoint | null;
}

export interface DeltaCheckpointTransition {
  readonly session: DeltaSessionState;
  readonly checkpoint: DeltaCheckpoint;
}

export interface DeltaStopReadiness {
  readonly specId: string;
  readonly allowStop: boolean;
  readonly trend: DeltaTrend;
  readonly satisfiedCount: number;
  readonly requiredCount: number;
  readonly extraCount: number;
  readonly remainingRequirements: readonly RequirementVerdict[];
  readonly extraDivergences: readonly ExtraDivergence[];
  readonly remainingHints: readonly string[];
  readonly revertExtraHints: readonly string[];
  readonly summary: string;
}

/* =========================================================================
 * Pure Helpers
 * ========================================================================= */

function extraKey(extra: ExtraDivergence): string {
  return `${extra.kind}|${extra.file}|${extra.procKey}`;
}

function computeLyapunovPotential(result: DeltaVerificationResult): number {
  return result.missing.length + 2 * result.extras.length;
}

function formatSignedDelta(delta: number): string {
  if (delta > 0) return `+${delta}`;
  return `${delta}`;
}

function classifyTrend(
  verification: DeltaVerificationResult,
  potential: number,
  prevPotential: number,
  newlyIntroducedExtras: readonly ExtraDivergence[],
  regressedRequirementIds: readonly string[],
): DeltaTrend {
  if (verification.passed) {
    return "converged";
  }
  if (
    newlyIntroducedExtras.length > 0 ||
    regressedRequirementIds.length > 0 ||
    potential > prevPotential
  ) {
    return "regressing";
  }
  if (potential < prevPotential) {
    return "improving";
  }
  return "stalled";
}

function formatRevertAction(extra: ExtraDivergence): string {
  if (extra.kind === "EXTRA_FILE_DRIFT") {
    return `revert non-target file ${extra.file} (${extra.procKey})`;
  }
  if (extra.kind === "EXTRA_PROC_DRIFT") {
    return `revert unlisted proc ${extra.procKey}`;
  }
  return `resolve ${extra.kind} in ${extra.procKey}: ${extra.detail}`;
}

function formatRemainingAction(verdict: RequirementVerdict): string {
  return `${verdict.requirementId} (${verdict.description}): ${verdict.evidence}`;
}

/* =========================================================================
 * Public API
 * ========================================================================= */

export function createDeltaSession(
  spec: BehavioralDeltaSpec,
  baselineProgram: V1IRProgram,
  options: V2GateAdapterOptions = {},
): Result<DeltaSessionError, DeltaSessionState> {
  if (spec.id.trim().length === 0) {
    return Err({ kind: "EmptySpecId" });
  }
  if (spec.requirements.length === 0) {
    return Err({ kind: "EmptyRequirements" });
  }
  return Ok({
    spec,
    baselineProgram,
    options,
    checkpoints: [],
    latestCheckpoint: null,
  });
}

export function formatSessionProgressHint(checkpoint: DeltaCheckpoint): string {
  const { verification, step, label, trend, lyapunovPotential, lyapunovDelta } = checkpoint;
  const { satisfiedCount, requiredCount, extraCount } = verification.progress;
  const labelTag = label && label.trim().length > 0 ? `@${label.trim()}` : "";
  const parts: string[] = [
    `delta-session(${verification.specId}#${step}${labelTag}) [${trend} V=${lyapunovPotential} (${formatSignedDelta(lyapunovDelta)})]: ${satisfiedCount}/${requiredCount} satisfied, extra_drift=${extraCount}`,
  ];

  if (checkpoint.newlySatisfiedIds.length > 0) {
    parts.push(`+satisfied=[${checkpoint.newlySatisfiedIds.join(",")}]`);
  }
  if (checkpoint.regressedRequirementIds.length > 0) {
    parts.push(`-regressed=[${checkpoint.regressedRequirementIds.join(",")}]`);
  }
  if (checkpoint.newlyIntroducedExtras.length > 0) {
    const newDriftText = checkpoint.newlyIntroducedExtras
      .slice(0, 3)
      .map((e) => `${e.kind}(${e.procKey})`)
      .join("; ");
    parts.push(`NEW_DRIFT=[${newDriftText}]`);
  }
  if (checkpoint.resolvedExtras.length > 0) {
    const resolvedText = checkpoint.resolvedExtras
      .slice(0, 3)
      .map((e) => `${e.kind}(${e.procKey})`)
      .join("; ");
    parts.push(`resolved_drift=[${resolvedText}]`);
  }
  if (verification.missing.length > 0) {
    const remText = verification.missing
      .slice(0, 3)
      .map((m) => `${m.requirementId}: ${m.evidence}`)
      .join("; ");
    parts.push(`remaining=[${remText}]`);
  }
  if (verification.extras.length > 0) {
    const revertText = verification.extras
      .slice(0, 3)
      .map((e) => formatRevertAction(e))
      .join("; ");
    parts.push(`revert=[${revertText}]`);
  }

  return parts.join(" | ");
}

export function recordDeltaCheckpoint(
  session: DeltaSessionState,
  currentProgram: V1IRProgram,
  label?: string,
): Result<DeltaSessionError, DeltaCheckpointTransition> {
  const evalRes = evaluateDeltaSpec(
    session.baselineProgram,
    currentProgram,
    session.spec,
    session.options,
  );
  if (evalRes.tag === "Err") {
    return evalRes;
  }

  const verification = evalRes.value;
  const prev = session.latestCheckpoint;
  const step = session.checkpoints.length + 1;

  const prevSatisfiedSet = new Set<string>(
    prev ? prev.verification.satisfied.map((s) => s.requirementId) : [],
  );
  const currSatisfiedSet = new Set<string>(
    verification.satisfied.map((s) => s.requirementId),
  );

  const newlySatisfiedIds = verification.satisfied
    .map((s) => s.requirementId)
    .filter((id) => !prevSatisfiedSet.has(id));
  const regressedRequirementIds = prev
    ? prev.verification.satisfied
        .map((s) => s.requirementId)
        .filter((id) => !currSatisfiedSet.has(id))
    : [];

  const prevExtrasByKey = new Map<string, ExtraDivergence>();
  if (prev) {
    for (const e of prev.verification.extras) {
      prevExtrasByKey.set(extraKey(e), e);
    }
  }
  const currExtrasByKey = new Map<string, ExtraDivergence>();
  for (const e of verification.extras) {
    currExtrasByKey.set(extraKey(e), e);
  }

  const newlyIntroducedExtras: ExtraDivergence[] = [];
  for (const [k, e] of currExtrasByKey.entries()) {
    if (!prevExtrasByKey.has(k)) {
      newlyIntroducedExtras.push(e);
    }
  }
  const resolvedExtras: ExtraDivergence[] = [];
  for (const [k, e] of prevExtrasByKey.entries()) {
    if (!currExtrasByKey.has(k)) {
      resolvedExtras.push(e);
    }
  }

  const lyapunovPotential = computeLyapunovPotential(verification);
  const prevPotential = prev
    ? prev.lyapunovPotential
    : session.spec.requirements.length;
  const lyapunovDelta = lyapunovPotential - prevPotential;
  const trend = classifyTrend(
    verification,
    lyapunovPotential,
    prevPotential,
    newlyIntroducedExtras,
    regressedRequirementIds,
  );

  const baseCheckpoint: DeltaCheckpoint = {
    step,
    ...(label !== undefined ? { label } : {}),
    verification,
    trend,
    lyapunovPotential,
    lyapunovDelta,
    newlySatisfiedIds,
    regressedRequirementIds,
    newlyIntroducedExtras,
    resolvedExtras,
    progressHint: "",
  };
  const checkpoint: DeltaCheckpoint = {
    ...baseCheckpoint,
    progressHint: formatSessionProgressHint(baseCheckpoint),
  };

  const nextSession: DeltaSessionState = {
    ...session,
    checkpoints: [...session.checkpoints, checkpoint],
    latestCheckpoint: checkpoint,
  };

  return Ok({ session: nextSession, checkpoint });
}

export function evaluateStopReadiness(session: DeltaSessionState): DeltaStopReadiness {
  let verification: DeltaVerificationResult;
  let trend: DeltaTrend;

  if (session.latestCheckpoint !== null) {
    verification = session.latestCheckpoint.verification;
    trend = session.latestCheckpoint.trend;
  } else {
    const baselineEval = evaluateDeltaSpec(
      session.baselineProgram,
      session.baselineProgram,
      session.spec,
      session.options,
    );
    if (baselineEval.tag === "Err") {
      return {
        specId: session.spec.id,
        allowStop: false,
        trend: "stalled",
        satisfiedCount: 0,
        requiredCount: session.spec.requirements.length,
        extraCount: 0,
        remainingRequirements: [],
        extraDivergences: [],
        remainingHints: [`invalid delta spec: ${baselineEval.error.kind}`],
        revertExtraHints: [],
        summary: `pre-stop BLOCK (${session.spec.id}): invalid delta spec (${baselineEval.error.kind})`,
      };
    }
    verification = baselineEval.value;
    trend = verification.passed ? "converged" : "stalled";
  }

  const allowStop = verification.passed;
  const remainingHints = verification.missing.map(formatRemainingAction);
  const revertExtraHints = verification.extras.map(formatRevertAction);
  const { satisfiedCount, requiredCount, extraCount } = verification.progress;

  const summary = allowStop
    ? `pre-stop ALLOW (${session.spec.id}): ${formatDeltaSolverHint(verification)}`
    : `pre-stop BLOCK (${session.spec.id}) [${trend}]: ${formatDeltaSolverHint(verification)}`;

  return {
    specId: session.spec.id,
    allowStop,
    trend,
    satisfiedCount,
    requiredCount,
    extraCount,
    remainingRequirements: verification.missing,
    extraDivergences: verification.extras,
    remainingHints,
    revertExtraHints,
    summary,
  };
}
