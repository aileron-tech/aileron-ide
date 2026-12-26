// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { Err, Ok, type Result } from "../result.ts";
import {
  diffTypeRegistries,
  serializeValue,
  validateValue,
  type IRType,
  type IRValue,
  type PortRegistry,
  type TypeChange,
  type TypeRegistry,
} from "./algebra.ts";
import type { FreeProgram } from "./free-monad.ts";
import {
  runFree,
  type EffectHandler,
  type ProgramOutcome,
  type RunError,
  type TraceStep,
} from "./twin-handler.ts";

export type EpistemicStatus = "observed" | "extracted" | "designed";

export interface BehavioralEntity {
  readonly id: string;
  readonly status: EpistemicStatus;
  readonly inType: IRType;
  readonly outType: IRType;
  readonly allowedPorts: readonly string[];
  readonly program: (input: IRValue) => FreeProgram<IRValue>;
}

export interface FormalState<W> {
  readonly version: string;
  readonly types: TypeRegistry;
  readonly ports: PortRegistry;
  readonly entities: Readonly<Record<string, BehavioralEntity>>;
  readonly handler: EffectHandler<W>;
  readonly initialWorld: W;
}

export interface VerificationScenario {
  readonly id: string;
  readonly entityId: string;
  readonly input: IRValue;
}

export interface TraceSignature {
  readonly outcome: string;
  readonly steps: readonly string[];
}

export const traceSignature = (
  outcome: ProgramOutcome<IRValue>,
  trace: readonly TraceStep[],
): TraceSignature => ({
  outcome:
    outcome.kind === "ok"
      ? `ok:${serializeValue(outcome.value)}`
      : `fail:${outcome.error.code}`,
  steps: trace.map(
    (s) =>
      `${s.portId}.${s.operation}[${s.multiplicity}](${serializeValue(s.payload)})->${s.outcome.tag}:${serializeValue(s.outcome.tag === "Ok" ? s.outcome.value : s.outcome.fault)}`,
  ),
});

export const equalTraceSignatures = (a: TraceSignature, b: TraceSignature): boolean => {
  if (a.outcome !== b.outcome) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let i = 0; i < a.steps.length; i++) {
    if (a.steps[i] !== b.steps[i]) return false;
  }
  return true;
};

export interface EntityChange {
  readonly entityId: string;
  readonly kind: "added" | "removed" | "modified";
}

export interface ScenarioTraceDelta {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly before?: TraceSignature;
  readonly after: TraceSignature;
}

export interface PreservedInvariant {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly expected: TraceSignature;
}

export interface StateDelta {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly typeChanges: readonly TypeChange[];
  readonly addedPorts: readonly string[];
  readonly removedPorts: readonly string[];
  readonly entityChanges: readonly EntityChange[];
  readonly requiredTraceDeltas: readonly ScenarioTraceDelta[];
  readonly preservedInvariants: readonly PreservedInvariant[];
}

export type StateDiffError =
  | { readonly kind: "UnknownEntity"; readonly entityId: string; readonly stateVersion: string }
  | { readonly kind: "InvalidScenarioInput"; readonly scenarioId: string; readonly detail: string }
  | { readonly kind: "InvalidEntityOutput"; readonly scenarioId: string; readonly detail: string }
  | { readonly kind: "ExecutionError"; readonly scenarioId: string; readonly error: RunError };

const evaluateEntityScenario = <W>(
  state: FormalState<W>,
  entity: BehavioralEntity,
  scenario: VerificationScenario,
): Result<StateDiffError, TraceSignature> => {
  const inputCheck = validateValue(scenario.input, entity.inType, state.types, `${entity.id}.in`);
  if (inputCheck.tag === "Err") {
    return Err({
      kind: "InvalidScenarioInput",
      scenarioId: scenario.id,
      detail: JSON.stringify(inputCheck.error),
    });
  }
  const run = runFree(entity.program(scenario.input), state.handler, state.initialWorld, {
    ports: state.ports,
    types: state.types,
    allowedPorts: new Set(entity.allowedPorts),
  });
  if (run.tag === "Err") {
    return Err({ kind: "ExecutionError", scenarioId: scenario.id, error: run.error });
  }
  if (run.value.outcome.kind === "ok") {
    const outCheck = validateValue(
      run.value.outcome.value,
      entity.outType,
      state.types,
      `${entity.id}.out`,
    );
    if (outCheck.tag === "Err") {
      return Err({
        kind: "InvalidEntityOutput",
        scenarioId: scenario.id,
        detail: JSON.stringify(outCheck.error),
      });
    }
  }
  return Ok(traceSignature(run.value.outcome, run.value.trace));
};

export const computeStateDelta = <WPrev, WNext>(
  prevState: FormalState<WPrev>,
  nextState: FormalState<WNext>,
  scenarios: readonly VerificationScenario[],
): Result<StateDiffError, StateDelta> => {
  const typeChanges = diffTypeRegistries(prevState.types, nextState.types);
  const prevPorts = new Set(Object.keys(prevState.ports));
  const nextPorts = new Set(Object.keys(nextState.ports));
  const addedPorts = Array.from(nextPorts)
    .filter((p) => !prevPorts.has(p))
    .sort();
  const removedPorts = Array.from(prevPorts)
    .filter((p) => !nextPorts.has(p))
    .sort();

  const entityChanges: EntityChange[] = [];
  const allEntities = Array.from(
    new Set([...Object.keys(prevState.entities), ...Object.keys(nextState.entities)]),
  ).sort();
  for (const id of allEntities) {
    if (!prevState.entities[id] && nextState.entities[id]) {
      entityChanges.push({ entityId: id, kind: "added" });
    } else if (prevState.entities[id] && !nextState.entities[id]) {
      entityChanges.push({ entityId: id, kind: "removed" });
    }
  }

  const requiredTraceDeltas: ScenarioTraceDelta[] = [];
  const preservedInvariants: PreservedInvariant[] = [];
  const modifiedEntities = new Set<string>();

  for (const scenario of scenarios) {
    const nextEntity = nextState.entities[scenario.entityId];
    if (!nextEntity) {
      return Err({
        kind: "UnknownEntity",
        entityId: scenario.entityId,
        stateVersion: nextState.version,
      });
    }
    const nextSig = evaluateEntityScenario(nextState, nextEntity, scenario);
    if (nextSig.tag === "Err") return nextSig;

    const prevEntity = prevState.entities[scenario.entityId];
    if (!prevEntity) {
      requiredTraceDeltas.push({
        scenarioId: scenario.id,
        entityId: scenario.entityId,
        after: nextSig.value,
      });
      continue;
    }

    const prevSig = evaluateEntityScenario(prevState, prevEntity, scenario);
    if (prevSig.tag === "Err") {
      // Input may use a new ADT variant introduced in State_{n+1}
      requiredTraceDeltas.push({
        scenarioId: scenario.id,
        entityId: scenario.entityId,
        after: nextSig.value,
      });
      modifiedEntities.add(scenario.entityId);
      continue;
    }

    if (equalTraceSignatures(prevSig.value, nextSig.value)) {
      preservedInvariants.push({
        scenarioId: scenario.id,
        entityId: scenario.entityId,
        expected: nextSig.value,
      });
    } else {
      requiredTraceDeltas.push({
        scenarioId: scenario.id,
        entityId: scenario.entityId,
        before: prevSig.value,
        after: nextSig.value,
      });
      modifiedEntities.add(scenario.entityId);
    }
  }

  for (const id of Array.from(modifiedEntities).sort()) {
    entityChanges.push({ entityId: id, kind: "modified" });
  }

  return Ok({
    fromVersion: prevState.version,
    toVersion: nextState.version,
    typeChanges,
    addedPorts,
    removedPorts,
    entityChanges,
    requiredTraceDeltas,
    preservedInvariants,
  });
};

export interface ValidationMismatch {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly category: "delta_mismatch" | "invariant_regression" | "runtime_violation";
  readonly expected?: TraceSignature;
  readonly actual?: TraceSignature;
  readonly reason: string;
}

export interface ConformanceReport {
  readonly passed: boolean;
  readonly checkedDeltas: number;
  readonly checkedInvariants: number;
  readonly mismatches: readonly ValidationMismatch[];
}

export const validateImplementationAgainstDelta = <W>(
  designedNextState: FormalState<W>,
  delta: StateDelta,
  candidateEntities: Readonly<Record<string, BehavioralEntity>>,
  scenarios: readonly VerificationScenario[],
): ConformanceReport => {
  const byScenario = new Map(scenarios.map((s) => [s.id, s]));
  const mismatches: ValidationMismatch[] = [];
  const candidateState: FormalState<W> = {
    ...designedNextState,
    entities: { ...designedNextState.entities, ...candidateEntities },
  };

  for (const reqDelta of delta.requiredTraceDeltas) {
    const scenario = byScenario.get(reqDelta.scenarioId);
    const entity = candidateState.entities[reqDelta.entityId];
    if (!scenario || !entity) continue;
    const res = evaluateEntityScenario(candidateState, entity, scenario);
    if (res.tag === "Err") {
      mismatches.push({
        scenarioId: scenario.id,
        entityId: entity.id,
        category: "runtime_violation",
        expected: reqDelta.after,
        reason: JSON.stringify(res.error),
      });
      continue;
    }
    if (!equalTraceSignatures(res.value, reqDelta.after)) {
      mismatches.push({
        scenarioId: scenario.id,
        entityId: entity.id,
        category: "delta_mismatch",
        expected: reqDelta.after,
        actual: res.value,
        reason: "Implementation trace diverges from designed State_{n+1} delta",
      });
    }
  }

  for (const inv of delta.preservedInvariants) {
    const scenario = byScenario.get(inv.scenarioId);
    const entity = candidateState.entities[inv.entityId];
    if (!scenario || !entity) continue;
    const res = evaluateEntityScenario(candidateState, entity, scenario);
    if (res.tag === "Err") {
      mismatches.push({
        scenarioId: scenario.id,
        entityId: entity.id,
        category: "runtime_violation",
        expected: inv.expected,
        reason: JSON.stringify(res.error),
      });
      continue;
    }
    if (!equalTraceSignatures(res.value, inv.expected)) {
      mismatches.push({
        scenarioId: scenario.id,
        entityId: entity.id,
        category: "invariant_regression",
        expected: inv.expected,
        actual: res.value,
        reason: "Silent regression on preserved State_n invariant",
      });
    }
  }

  return {
    passed: mismatches.length === 0,
    checkedDeltas: delta.requiredTraceDeltas.length,
    checkedInvariants: delta.preservedInvariants.length,
    mismatches,
  };
};
