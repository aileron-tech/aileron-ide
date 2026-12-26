// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * BehaviorIR v2 Requirements -> State_{n+1} Delta Contract & Verifier (Step 1).
 *
 * Pure, deterministic verifier that checks a `before -> after` BehaviorIR v2 pair
 * against an explicit task `BehavioralDeltaSpec`:
 *   1. Completeness: every required delta obligation in State_{n+1} is realized.
 *   2. Minimality ("no extras"): no unlisted procedure/file diverges, no forbidden
 *      effect or loop-multiplicity leak appears, and no concurrency/chaos/prod-drift
 *      regression is introduced.
 *   3. Closed-loop feedback: emits a compact Lyapunov progress & drift hint
 *      suitable for IdeBus, CLI, or human review.
 *
 * Strictly pure (zero disk I/O, zero target execution, zero `any`, Result-typed).
 */
import { Err, Ok, type Result } from "../result.ts";
import {
  lowerV1ProcToFree,
  type V1IRModule,
  type V1IRProgram,
} from "./v1-to-v2-lower.ts";
import {
  createDefaultV2GateRegistry,
  evaluateV2GateDelta,
  type V2GateAdapterOptions,
  type V2GateDeltaResult,
  type V2GateFinding,
} from "./v2-gate-adapter.ts";
import {
  exploreProgramProfiles,
  type ComposedHandlerRegistry,
} from "./v2-twin-handlers.ts";

/* =========================================================================
 * Public Types & Contracts
 * ========================================================================= */

export type DeltaRequirementKind =
  | "behavior_change"
  | "new_proc"
  | "forbid_effect";

export type ExpectedOutcomeKind = "ok" | "error" | "any";

export interface DeltaRequirement {
  readonly id: string;
  readonly description: string;
  readonly kind: DeltaRequirementKind;
  /** Optional relative file suffix or exact path scope (e.g. "internal/config/config.go"). */
  readonly file?: string;
  /** Optional module/class/struct/namespace owner scope (e.g. "OpenAIEmbedding", "Snapshot", "<module>"). */
  readonly owner?: string;
  /** Optional procedure name (or `file::proc`, `owner::proc`, `file::owner::proc`, or substring when `matchSubstring: true`). */
  readonly procName?: string;
  readonly matchSubstring?: boolean;
  /** For behavior_change / new_proc: require an ok or error outcome on at least one explored profile. */
  readonly expectedOutcome?: ExpectedOutcomeKind;
  /** Substrings that MUST appear in at least one explored `after` effect step (port.op or trace text). */
  readonly requiredEffectSubstr?: readonly string[];
  /** Substrings that MUST NOT appear in any explored `after` effect step. */
  readonly forbiddenEffectSubstr?: readonly string[];
  /** Substrings that MUST NOT appear inside a `[loop]` effect step in `after`. */
  readonly forbidLoopEffectSubstr?: readonly string[];
}

export interface BehavioralDeltaSpec {
  readonly id: string;
  readonly task: string;
  /** Relative file paths/suffixes allowed to contain behavioral changes. Empty = unrestricted. */
  readonly allowedFiles: readonly string[];
  /** Procedure names or `file::proc` / `owner::proc` / `file::owner::proc` keys allowed to diverge. Empty = derive from requirements only. */
  readonly allowedProcs: readonly string[];
  readonly requirements: readonly DeltaRequirement[];
  readonly allowChaosRegressions?: boolean;
  /** When true, edits to test files outside `allowedFiles` do not trigger `EXTRA_FILE_DRIFT`. */
  readonly allowTestFiles?: boolean;
}

export interface RequirementVerdict {
  readonly requirementId: string;
  readonly description: string;
  readonly kind: DeltaRequirementKind;
  readonly satisfied: boolean;
  readonly matchedProcs: readonly string[];
  readonly evidence: string;
}

export type ExtraDivergenceKind =
  | "EXTRA_FILE_DRIFT"
  | "EXTRA_PROC_DRIFT"
  | "FORBIDDEN_EFFECT"
  | "FORBIDDEN_LOOP_EFFECT"
  | "EXTRA_CONCURRENCY_RACE"
  | "EXTRA_CHAOS_REGRESSION"
  | "EXTRA_PROD_DRIFT";

export interface ExtraDivergence {
  readonly kind: ExtraDivergenceKind;
  readonly file: string;
  readonly procKey: string;
  readonly detail: string;
}

export interface DeltaProgress {
  readonly satisfiedCount: number;
  readonly requiredCount: number;
  readonly extraCount: number;
  readonly completionRatio: number;
}

export interface DeltaVerificationResult {
  readonly specId: string;
  readonly passed: boolean;
  readonly satisfied: readonly RequirementVerdict[];
  readonly missing: readonly RequirementVerdict[];
  readonly extras: readonly ExtraDivergence[];
  readonly progress: DeltaProgress;
  readonly solverHint: string;
  readonly gateResult: V2GateDeltaResult;
}

export type DeltaSpecError =
  | { readonly kind: "EmptySpecId" }
  | { readonly kind: "EmptyRequirements" };

/* =========================================================================
 * Internal Helpers (Pure)
 * ========================================================================= */

interface ExploredProcSummary {
  readonly modId: string;
  readonly file: string;
  readonly owner: string;
  readonly procName: string;
  readonly procKey: string;
  readonly isNew: boolean;
  readonly outcomes: readonly string[];
  readonly effectSteps: readonly string[];
  readonly loopSteps: readonly string[];
}

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

function fileMatches(actualFile: string, pattern?: string): boolean {
  if (!pattern || pattern.trim().length === 0) return true;
  const normActual = normalizePath(actualFile);
  const normPat = normalizePath(pattern.trim());
  return normActual === normPat || normActual.endsWith(`/${normPat}`);
}

function matchesProcName(actualProc: string, expectedProc: string, matchSubstring: boolean): boolean {
  if (expectedProc.length === 0) return true;
  return matchSubstring
    ? actualProc.toLowerCase().includes(expectedProc.toLowerCase())
    : actualProc === expectedProc;
}

function procMatches(
  actualFile: string,
  actualOwner: string,
  actualProc: string,
  specFile?: string,
  specOwner?: string,
  specProc?: string,
  matchSubstring = false,
): boolean {
  if (!fileMatches(actualFile, specFile)) return false;
  if (specOwner && specOwner.trim().length > 0 && actualOwner !== specOwner.trim()) {
    return false;
  }
  if (!specProc || specProc.trim().length === 0) return true;
  const pat = specProc.trim();
  if (pat.includes("::")) {
    const parts = pat.split("::");
    if (parts.length >= 3) {
      const pFile = parts[0] ?? "";
      const pOwner = parts[1] ?? "";
      const pName = parts.slice(2).join("::");
      if (pFile && !fileMatches(actualFile, pFile)) return false;
      if (pOwner && actualOwner !== pOwner) return false;
      return matchesProcName(actualProc, pName, matchSubstring);
    }
    const pScope = parts[0] ?? "";
    const pName = parts[1] ?? "";
    const scopeMatches =
      pScope.length === 0 ||
      actualOwner === pScope ||
      fileMatches(actualFile, pScope);
    if (!scopeMatches) return false;
    return matchesProcName(actualProc, pName, matchSubstring);
  }
  return matchesProcName(actualProc, pat, matchSubstring);
}

function isProcAllowedBySpec(
  file: string,
  owner: string,
  procName: string,
  spec: BehavioralDeltaSpec,
): boolean {
  if (spec.allowedProcs.length > 0) {
    for (const entry of spec.allowedProcs) {
      if (procMatches(file, owner, procName, undefined, undefined, entry, false)) return true;
    }
    return false;
  }
  for (const req of spec.requirements) {
    if (
      (req.kind === "behavior_change" || req.kind === "new_proc") &&
      procMatches(file, owner, procName, req.file, req.owner, req.procName, req.matchSubstring ?? false)
    ) {
      return true;
    }
  }
  return false;
}

const DELTA_TEST_FILE_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$)/i;

function isDeltaTestFile(file: string): boolean {
  return DELTA_TEST_FILE_RE.test(normalizePath(file));
}

function isFileAllowedBySpec(file: string, spec: BehavioralDeltaSpec): boolean {
  if (spec.allowedFiles.length === 0) return true;
  if (spec.allowTestFiles === true && isDeltaTestFile(file)) return true;
  return spec.allowedFiles.some((pat) => fileMatches(file, pat));
}

function summarizeExplored(
  modId: string,
  mod: V1IRModule,
  procName: string,
  isNew: boolean,
  program: V1IRProgram,
  registry: ComposedHandlerRegistry,
  options: V2GateAdapterOptions,
): ExploredProcSummary {
  const procKey = `${modId}::${procName}`;
  const lowerRes = lowerV1ProcToFree(program, modId, procName, options.lowerOptions);
  if (lowerRes.tag === "Err") {
    return {
      modId,
      file: mod.file,
      owner: mod.owner,
      procName,
      procKey,
      isNew,
      outcomes: [],
      effectSteps: [],
      loopSteps: [],
    };
  }
  const exploredRes = exploreProgramProfiles(lowerRes.value, registry, undefined, {
    maxProfiles: options.maxProfiles ?? 32,
  });
  if (exploredRes.tag === "Err") {
    return {
      modId,
      file: mod.file,
      owner: mod.owner,
      procName,
      procKey,
      isNew,
      outcomes: [],
      effectSteps: [],
      loopSteps: [],
    };
  }
  const explored = exploredRes.value;
  const outcomes = new Set<string>();
  const effectSteps = new Set<string>();
  const loopSteps = new Set<string>();

  for (const prof of explored.profiles) {
    if (prof.run.outcome.kind === "ok") {
      outcomes.add("ok");
    } else {
      outcomes.add(`error:${prof.run.outcome.error.code}`);
    }
    for (const step of prof.run.trace) {
      const rendered = `${step.portId}.${step.operation}[${step.multiplicity}]`;
      effectSteps.add(rendered);
      if (step.multiplicity === "loop") {
        loopSteps.add(rendered);
      }
    }
  }

  return {
    modId,
    file: mod.file,
    owner: mod.owner,
    procName,
    procKey,
    isNew,
    outcomes: [...outcomes],
    effectSteps: [...effectSteps],
    loopSteps: [...loopSteps],
  };
}

function matchesOutcome(outcomes: readonly string[], expected?: ExpectedOutcomeKind): boolean {
  if (!expected || expected === "any") return true;
  if (expected === "error") {
    return outcomes.some((o) => o.startsWith("error:"));
  }
  return outcomes.includes("ok");
}

function findMissingSubstrings(
  haystack: readonly string[],
  needles: readonly string[] | undefined,
): readonly string[] {
  if (!needles || needles.length === 0) return [];
  const lowerHay = haystack.map((h) => h.toLowerCase());
  return needles.filter((n) => {
    const ln = n.toLowerCase();
    return !lowerHay.some((h) => h.includes(ln));
  });
}

function findMatchedSubstrings(
  haystack: readonly string[],
  needles: readonly string[] | undefined,
): readonly string[] {
  if (!needles || needles.length === 0) return [];
  const lowerHay = haystack.map((h) => h.toLowerCase());
  return needles.filter((n) => {
    const ln = n.toLowerCase();
    return lowerHay.some((h) => h.includes(ln));
  });
}

/* =========================================================================
 * Public API
 * ========================================================================= */

export function formatDeltaSolverHint(result: DeltaVerificationResult): string {
  const { satisfiedCount, requiredCount, extraCount } = result.progress;
  const parts: string[] = [
    `delta(${result.specId}): ${satisfiedCount}/${requiredCount} satisfied`,
  ];
  if (result.missing.length > 0) {
    const missText = result.missing
      .slice(0, 3)
      .map((m) => `${m.requirementId}: ${m.evidence}`)
      .join("; ");
    parts.push(`missing=[${missText}]`);
  }
  if (extraCount > 0) {
    const extraText = result.extras
      .slice(0, 3)
      .map((e) => `${e.kind}(${e.procKey}): ${e.detail}`)
      .join("; ");
    parts.push(`extra_drift=${extraCount} [${extraText}]`);
  } else {
    parts.push("extra_drift=0");
  }
  return parts.join(" | ");
}

export function evaluateDeltaSpec(
  beforeProgram: V1IRProgram,
  afterProgram: V1IRProgram,
  spec: BehavioralDeltaSpec,
  options: V2GateAdapterOptions = {},
): Result<DeltaSpecError, DeltaVerificationResult> {
  if (spec.id.trim().length === 0) {
    return Err({ kind: "EmptySpecId" });
  }
  if (spec.requirements.length === 0) {
    return Err({ kind: "EmptyRequirements" });
  }

  const registry = options.registry ?? createDefaultV2GateRegistry();
  const gateResult = evaluateV2GateDelta(beforeProgram, afterProgram, {
    ...options,
    registry,
  });

  // 1. Collect all diverged existing procedures and all newly added procedures
  const divergedFindings = new Map<string, V2GateFinding>();
  for (const f of gateResult.findings) {
    if (f.kind === "v2-behavioral-divergence") {
      divergedFindings.set(f.procKey, f);
    }
  }

  const exploredByProcKey = new Map<string, ExploredProcSummary>();
  const newProcKeys: string[] = [];

  for (const [modId, afterMod] of afterProgram.modules.entries()) {
    const beforeMod = beforeProgram.modules.get(modId);
    for (const procName of Object.keys(afterMod.procs)) {
      const procKey = `${modId}::${procName}`;
      const isNew = !(beforeMod && Object.hasOwn(beforeMod.procs, procName));
      if (isNew) {
        newProcKeys.push(procKey);
        exploredByProcKey.set(
          procKey,
          summarizeExplored(modId, afterMod, procName, true, afterProgram, registry, options),
        );
      } else if (divergedFindings.has(procKey)) {
        exploredByProcKey.set(
          procKey,
          summarizeExplored(modId, afterMod, procName, false, afterProgram, registry, options),
        );
      }
    }
  }

  // Helper to ensure an unchanged targeted proc is also explored if needed for forbid_effect checks
  const ensureExploredForFile = (
    filePat?: string,
    ownerPat?: string,
    procPat?: string,
    sub = false,
  ): readonly ExploredProcSummary[] => {
    const out: ExploredProcSummary[] = [];
    for (const [modId, afterMod] of afterProgram.modules.entries()) {
      for (const procName of Object.keys(afterMod.procs)) {
        if (!procMatches(afterMod.file, afterMod.owner, procName, filePat, ownerPat, procPat, sub)) {
          continue;
        }
        const procKey = `${modId}::${procName}`;
        let summary = exploredByProcKey.get(procKey);
        if (!summary) {
          const beforeMod = beforeProgram.modules.get(modId);
          const isNew = !(beforeMod && Object.hasOwn(beforeMod.procs, procName));
          summary = summarizeExplored(modId, afterMod, procName, isNew, afterProgram, registry, options);
          exploredByProcKey.set(procKey, summary);
        }
        out.push(summary);
      }
    }
    return out;
  };

  // 2. Evaluate each requirement obligation in State_{n+1}
  const satisfied: RequirementVerdict[] = [];
  const missing: RequirementVerdict[] = [];
  const extras: ExtraDivergence[] = [];

  for (const req of spec.requirements) {
    if (req.kind === "forbid_effect") {
      const scoped = ensureExploredForFile(
        req.file,
        req.owner,
        req.procName,
        req.matchSubstring ?? false,
      );
      const violations: string[] = [];
      for (const s of scoped) {
        const hitForbidden = findMatchedSubstrings(s.effectSteps, req.forbiddenEffectSubstr);
        if (hitForbidden.length > 0) {
          violations.push(`${s.procKey} emitted [${hitForbidden.join(", ")}]`);
          extras.push({
            kind: "FORBIDDEN_EFFECT",
            file: s.file,
            procKey: s.procKey,
            detail: `forbidden effect [${hitForbidden.join(", ")}]`,
          });
        }
        const hitLoop = findMatchedSubstrings(s.loopSteps, req.forbidLoopEffectSubstr);
        if (hitLoop.length > 0) {
          violations.push(`${s.procKey} looped [${hitLoop.join(", ")}]`);
          extras.push({
            kind: "FORBIDDEN_LOOP_EFFECT",
            file: s.file,
            procKey: s.procKey,
            detail: `forbidden loop effect [${hitLoop.join(", ")}]`,
          });
        }
      }
      const verdict: RequirementVerdict = {
        requirementId: req.id,
        description: req.description,
        kind: req.kind,
        satisfied: violations.length === 0,
        matchedProcs: scoped.map((s) => s.procKey),
        evidence:
          violations.length === 0
            ? `verified clean across ${scoped.length} proc(s)`
            : violations.join("; "),
      };
      (verdict.satisfied ? satisfied : missing).push(verdict);
      continue;
    }

    if (req.kind === "new_proc") {
      const matched = newProcKeys
        .map((k) => exploredByProcKey.get(k))
        .filter(
          (s): s is ExploredProcSummary =>
            s !== undefined &&
            procMatches(s.file, s.owner, s.procName, req.file, req.owner, req.procName, req.matchSubstring ?? false),
        );
      if (matched.length === 0) {
        missing.push({
          requirementId: req.id,
          description: req.description,
          kind: req.kind,
          satisfied: false,
          matchedProcs: [],
          evidence: `new proc not found (${req.file ?? "*"}::${req.procName ?? "*"})`,
        });
        continue;
      }

      const allOutcomes = matched.flatMap((m) => m.outcomes);
      const allEffects = matched.flatMap((m) => m.effectSteps);
      const allLoops = matched.flatMap((m) => m.loopSteps);
      const outcomeOk = matchesOutcome(allOutcomes, req.expectedOutcome);
      const missingEffects = findMissingSubstrings(allEffects, req.requiredEffectSubstr);
      const badEffects = findMatchedSubstrings(allEffects, req.forbiddenEffectSubstr);
      const badLoops = findMatchedSubstrings(allLoops, req.forbidLoopEffectSubstr);

      for (const m of matched) {
        const hitBad = findMatchedSubstrings(m.effectSteps, req.forbiddenEffectSubstr);
        if (hitBad.length > 0) {
          extras.push({
            kind: "FORBIDDEN_EFFECT",
            file: m.file,
            procKey: m.procKey,
            detail: `forbidden effect [${hitBad.join(", ")}]`,
          });
        }
        const hitLoop = findMatchedSubstrings(m.loopSteps, req.forbidLoopEffectSubstr);
        if (hitLoop.length > 0) {
          extras.push({
            kind: "FORBIDDEN_LOOP_EFFECT",
            file: m.file,
            procKey: m.procKey,
            detail: `forbidden loop effect [${hitLoop.join(", ")}]`,
          });
        }
      }

      const ok = outcomeOk && missingEffects.length === 0 && badEffects.length === 0 && badLoops.length === 0;
      const reasons: string[] = [];
      if (!outcomeOk) reasons.push(`expected outcome=${req.expectedOutcome}, saw [${allOutcomes.join(",")}]`);
      if (missingEffects.length > 0) reasons.push(`missing effects [${missingEffects.join(",")}]`);
      if (badEffects.length > 0) reasons.push(`forbidden effects [${badEffects.join(",")}]`);
      if (badLoops.length > 0) reasons.push(`forbidden loop effects [${badLoops.join(",")}]`);

      const verdict: RequirementVerdict = {
        requirementId: req.id,
        description: req.description,
        kind: req.kind,
        satisfied: ok,
        matchedProcs: matched.map((m) => m.procKey),
        evidence: ok
          ? `new proc ${matched.map((m) => m.procName).join(", ")} verified (outcomes=[${allOutcomes.join(",")}])`
          : reasons.join("; "),
      };
      (ok ? satisfied : missing).push(verdict);
      continue;
    }

    // kind === "behavior_change"
    const matchedFindings = [...divergedFindings.values()].filter((f) =>
      procMatches(f.file, f.owner, f.procName, req.file, req.owner, req.procName, req.matchSubstring ?? false),
    );
    if (matchedFindings.length === 0) {
      missing.push({
        requirementId: req.id,
        description: req.description,
        kind: req.kind,
        satisfied: false,
        matchedProcs: [],
        evidence: `no BehaviorIR v2 divergence observed in ${req.file ?? "*"}::${req.procName ?? "*"}`,
      });
      continue;
    }

    const summaries = matchedFindings
      .map((f) => exploredByProcKey.get(f.procKey))
      .filter((s): s is ExploredProcSummary => s !== undefined);
    const allOutcomes = summaries.flatMap((s) => s.outcomes);
    const allEffects = summaries.flatMap((s) => s.effectSteps);
    const allLoops = summaries.flatMap((s) => s.loopSteps);
    const outcomeOk = matchesOutcome(allOutcomes, req.expectedOutcome);
    const missingEffects = findMissingSubstrings(allEffects, req.requiredEffectSubstr);
    const badEffects = findMatchedSubstrings(allEffects, req.forbiddenEffectSubstr);
    const badLoops = findMatchedSubstrings(allLoops, req.forbidLoopEffectSubstr);

    for (const s of summaries) {
      const hitBad = findMatchedSubstrings(s.effectSteps, req.forbiddenEffectSubstr);
      if (hitBad.length > 0) {
        extras.push({
          kind: "FORBIDDEN_EFFECT",
          file: s.file,
          procKey: s.procKey,
          detail: `forbidden effect [${hitBad.join(", ")}]`,
        });
      }
      const hitLoop = findMatchedSubstrings(s.loopSteps, req.forbidLoopEffectSubstr);
      if (hitLoop.length > 0) {
        extras.push({
          kind: "FORBIDDEN_LOOP_EFFECT",
          file: s.file,
          procKey: s.procKey,
          detail: `forbidden loop effect [${hitLoop.join(", ")}]`,
        });
      }
    }

    const ok = outcomeOk && missingEffects.length === 0 && badEffects.length === 0 && badLoops.length === 0;
    const reasons: string[] = [];
    if (!outcomeOk) reasons.push(`expected outcome=${req.expectedOutcome}, saw [${allOutcomes.join(",")}]`);
    if (missingEffects.length > 0) reasons.push(`missing effects [${missingEffects.join(",")}]`);
    if (badEffects.length > 0) reasons.push(`forbidden effects [${badEffects.join(",")}]`);
    if (badLoops.length > 0) reasons.push(`forbidden loop effects [${badLoops.join(",")}]`);

    const verdict: RequirementVerdict = {
      requirementId: req.id,
      description: req.description,
      kind: req.kind,
      satisfied: ok,
      matchedProcs: matchedFindings.map((f) => f.procKey),
      evidence: ok
        ? matchedFindings[0]!.summary
        : reasons.join("; "),
    };
    (ok ? satisfied : missing).push(verdict);
  }

  // 3. Detect ALL extra/unintended divergences ("everything extra must not be implemented")
  const extraFileProcs = new Map<string, string[]>();
  const recordExtraFileDrift = (file: string, procKey: string): void => {
    const norm = normalizePath(file);
    let list = extraFileProcs.get(norm);
    if (!list) {
      list = [];
      extraFileProcs.set(norm, list);
    }
    if (!list.includes(procKey)) {
      list.push(procKey);
    }
  };

  for (const f of gateResult.findings) {
    if (f.kind === "v2-behavioral-divergence") {
      if (!isFileAllowedBySpec(f.file, spec)) {
        recordExtraFileDrift(f.file, f.procKey);
      } else if (!isProcAllowedBySpec(f.file, f.owner, f.procName, spec)) {
        extras.push({
          kind: "EXTRA_PROC_DRIFT",
          file: f.file,
          procKey: f.procKey,
          detail: `unlisted procedure diverged: ${f.summary}`,
        });
      }
      continue;
    }
    if (!spec.allowChaosRegressions) {
      if (f.kind === "v2-concurrency-race") {
        extras.push({
          kind: "EXTRA_CONCURRENCY_RACE",
          file: f.file,
          procKey: f.procKey,
          detail: f.summary,
        });
      } else if (f.kind === "v2-chaos-invariant") {
        extras.push({
          kind: "EXTRA_CHAOS_REGRESSION",
          file: f.file,
          procKey: f.procKey,
          detail: f.summary,
        });
      } else if (f.kind === "v2-prod-drift") {
        extras.push({
          kind: "EXTRA_PROD_DRIFT",
          file: f.file,
          procKey: f.procKey,
          detail: f.summary,
        });
      }
    }
  }

  for (const key of newProcKeys) {
    const summary = exploredByProcKey.get(key);
    if (!summary) continue;
    if (!isFileAllowedBySpec(summary.file, spec)) {
      recordExtraFileDrift(summary.file, summary.procKey);
    }
  }

  for (const [normFile, procKeys] of extraFileProcs.entries()) {
    const primaryProcKey = procKeys[0] ?? normFile;
    const countSuffix = procKeys.length > 1 ? ` (${procKeys.length} procs)` : "";
    extras.push({
      kind: "EXTRA_FILE_DRIFT",
      file: normFile,
      procKey: primaryProcKey,
      detail: `behavioral change in non-target file ${normFile}${countSuffix}`,
    });
  }

  const requiredCount = spec.requirements.length;
  const satisfiedCount = satisfied.length;
  const extraCount = extras.length;
  const progress: DeltaProgress = {
    satisfiedCount,
    requiredCount,
    extraCount,
    completionRatio: requiredCount > 0 ? Number((satisfiedCount / requiredCount).toFixed(3)) : 1,
  };

  const baseResult: DeltaVerificationResult = {
    specId: spec.id,
    passed: missing.length === 0 && extras.length === 0,
    satisfied,
    missing,
    extras,
    progress,
    solverHint: "",
    gateResult,
  };

  return Ok({
    ...baseResult,
    solverHint: formatDeltaSolverHint(baseResult),
  });
}
