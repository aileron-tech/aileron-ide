// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type { OpSemanticKind } from "../effect-capability-graph.ts";
import { Err, Ok, type Result } from "../result.ts";
import {
  serializeValue,
  tLit,
  tRec,
  tSum,
  tUnit,
  validateValue,
  vRec,
  vStr,
  vUnit,
  vVariant,
  type EffectCall,
  type EffectCategory,
  type EffectOutcome,
  type EffectPort,
  type IRType,
  type IRValue,
  type Multiplicity,
  type PortRegistry,
  type TypeCheckError,
  type TypeRegistry,
} from "./algebra.ts";
import type { DomainFailure, FreeProgram } from "./free-monad.ts";

export interface TraceStep {
  readonly index: number;
  readonly portId: string;
  readonly operation: string;
  readonly multiplicity: Multiplicity;
  readonly payload: IRValue;
  readonly outcome: EffectOutcome;
  readonly semantics?: OpSemanticKind;
  readonly parBarrierId?: number;
}

export type RunError =
  | { readonly kind: "StepLimitExceeded"; readonly limit: number }
  | { readonly kind: "UnauthorizedPort"; readonly portId: string; readonly allowedPorts: readonly string[] }
  | { readonly kind: "UnknownPort"; readonly portId: string }
  | { readonly kind: "InvalidPortRequest"; readonly portId: string; readonly error: TypeCheckError }
  | { readonly kind: "InvalidPortOutcome"; readonly portId: string; readonly error: TypeCheckError }
  | { readonly kind: "HandlerRejected"; readonly portId: string; readonly reason: string }
  | { readonly kind: "ParallelRaceDetected"; readonly ports: readonly string[]; readonly detail: string }
  | { readonly kind: "SymbolicBranchDivergence"; readonly guard: string; readonly branchCount: number };

export interface HandlerStepResult<W> {
  readonly outcome: EffectOutcome;
  readonly nextWorld: W;
}

export type EffectHandler<W> = (
  effect: EffectCall,
  world: W,
  stepIndex: number,
) => Result<string, HandlerStepResult<W>>;

export interface CompositeWorld<WLeft, WRight> {
  readonly left: WLeft;
  readonly right: WRight;
}

export interface ScopedEffectHandler<W> {
  readonly handledPorts: ReadonlySet<string>;
  readonly handle: EffectHandler<W>;
}

export const composeEffectHandlers = <WLeft, WRight>(
  left: ScopedEffectHandler<WLeft>,
  right: ScopedEffectHandler<WRight>,
): ScopedEffectHandler<CompositeWorld<WLeft, WRight>> => {
  const handledPorts = new Set<string>([...left.handledPorts, ...right.handledPorts]);
  return {
    handledPorts,
    handle: (effect, world, stepIndex) => {
      if (left.handledPorts.has(effect.portId)) {
        const res = left.handle(effect, world.left, stepIndex);
        if (res.tag === "Err") return res;
        return Ok({
          outcome: res.value.outcome,
          nextWorld: { left: res.value.nextWorld, right: world.right },
        });
      }
      if (right.handledPorts.has(effect.portId)) {
        const res = right.handle(effect, world.right, stepIndex);
        if (res.tag === "Err") return res;
        return Ok({
          outcome: res.value.outcome,
          nextWorld: { left: world.left, right: res.value.nextWorld },
        });
      }
      return Err(`No composed handler registered for port '${effect.portId}'`);
    },
  };
};

export interface RunOptions {
  readonly ports: PortRegistry;
  readonly types?: TypeRegistry;
  readonly allowedPorts?: ReadonlySet<string>;
  readonly maxSteps?: number;
  readonly maxPaths?: number;
}

export type ProgramOutcome<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "fail"; readonly error: DomainFailure };

export interface RunResult<A, W> {
  readonly outcome: ProgramOutcome<A>;
  readonly finalWorld: W;
  readonly trace: readonly TraceStep[];
  readonly steps: number;
  readonly pathConditions?: readonly string[];
}

const traceStepKey = (s: TraceStep): string =>
  `${s.portId}.${s.operation}[${s.multiplicity}](${serializeValue(s.payload)})->${s.outcome.tag}:${serializeValue(s.outcome.tag === "Ok" ? s.outcome.value : s.outcome.fault)}`;

const runResultKey = <A, W>(r: RunResult<A, W>): string => {
  const out = r.outcome.kind === "ok" ? `ok:${JSON.stringify(r.outcome.value)}` : `fail:${r.outcome.error.code}`;
  return `${out}||${r.trace.map(traceStepKey).join(";")}`;
};

const runBranchesSequential = <W>(
  branches: readonly FreeProgram<IRValue>[],
  order: readonly number[],
  handler: EffectHandler<W>,
  initialWorld: W,
  options: RunOptions,
  barrierId: number,
): Result<RunError, { readonly values: readonly IRValue[]; readonly world: W; readonly trace: readonly TraceStep[]; readonly steps: number; readonly failed?: DomainFailure }> => {
  let world = initialWorld;
  const collected: TraceStep[] = [];
  const values: IRValue[] = new Array<IRValue>(branches.length);
  let totalSteps = 0;

  for (const idx of order) {
    const branchProg = branches[idx];
    if (!branchProg) continue;
    const res = runFree(branchProg, handler, world, options);
    if (res.tag === "Err") return res;
    totalSteps += res.value.steps;
    for (const s of res.value.trace) {
      collected.push({ ...s, parBarrierId: barrierId });
    }
    world = res.value.finalWorld;
    if (res.value.outcome.kind === "fail") {
      return Ok({ values, world, trace: collected, steps: totalSteps, failed: res.value.outcome.error });
    }
    values[idx] = res.value.outcome.value;
  }
  return Ok({ values, world, trace: collected, steps: totalSteps });
};

// Registry worlds contain Maps. JSON.stringify loses every entry and makes
// conflicting writes look identical. Compare data recursively, ignoring key order.
function sameWorld(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !sameWorld(value, b.get(key))) return false;
    }
    return true;
  }
  if (a instanceof Set && b instanceof Set) {
    return a.size === b.size && Array.from(a).every(value => b.has(value));
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameWorld(Reflect.get(a, key), Reflect.get(b, key)));
}

export const runFreePaths = <A, W>(
  program: FreeProgram<A>,
  handler: EffectHandler<W>,
  initialWorld: W,
  options: RunOptions,
): Result<RunError, readonly RunResult<A, W>[]> => {
  const maxSteps = options.maxSteps ?? 128;
  const maxPaths = options.maxPaths ?? 8;
  const types = options.types ?? {};

  const explore = (
    current: FreeProgram<A>,
    world: W,
    trace: readonly TraceStep[],
    step: number,
    conditions: readonly string[],
    nextBarrierId: number,
  ): Result<RunError, readonly RunResult<A, W>[]> => {
    let prog = current;
    let curWorld = world;
    let curTrace = [...trace];
    let curStep = step;
    let barrierId = nextBarrierId;

    while (curStep <= maxSteps) {
      if (prog.kind === "pure") {
        return Ok([
          {
            outcome: { kind: "ok", value: prog.value },
            finalWorld: curWorld,
            trace: curTrace,
            steps: curStep,
            pathConditions: conditions,
          },
        ]);
      }
      if (prog.kind === "fail") {
        return Ok([
          {
            outcome: { kind: "fail", error: prog.error },
            finalWorld: curWorld,
            trace: curTrace,
            steps: curStep,
            pathConditions: conditions,
          },
        ]);
      }
      if (curStep === maxSteps) {
        return Err({ kind: "StepLimitExceeded", limit: maxSteps });
      }
      if (prog.kind === "branch") {
        const left = explore(
          prog.onTrue(),
          curWorld,
          curTrace,
          curStep + 1,
          [...conditions, `${prog.guard}=true`],
          barrierId,
        );
        if (left.tag === "Err") return left;
        const right = explore(
          prog.onFalse(),
          curWorld,
          curTrace,
          curStep + 1,
          [...conditions, `${prog.guard}=false`],
          barrierId,
        );
        if (right.tag === "Err") return right;
        const combined = [...left.value, ...right.value].slice(0, maxPaths);
        return Ok(combined);
      }
      if (prog.kind === "par") {
        const count = prog.branches.length;
        const fwdOrder = Array.from({ length: count }, (_, i) => i);
        const fwd = runBranchesSequential(prog.branches, fwdOrder, handler, curWorld, options, barrierId);
        if (fwd.tag === "Err") return fwd;

        if (count >= 2 && !fwd.value.failed) {
          const revOrder = [...fwdOrder].reverse();
          const rev = runBranchesSequential(prog.branches, revOrder, handler, curWorld, options, barrierId);
          if (rev.tag === "Err") return rev;
          if (!rev.value.failed && !sameWorld(fwd.value.world, rev.value.world)) {
            const ports = Array.from(new Set(fwd.value.trace.map((t) => t.portId))).sort();
            return Err({
              kind: "ParallelRaceDetected",
              ports,
              detail: `Non-commutative parallel branches diverged world state across ports [${ports.join(", ")}]`,
            });
          }
        }

        // Canonicalize independent parallel barrier trace steps so reordering Promise.all is 0 FP
        const canonicalSteps = [...fwd.value.trace]
          .sort((a, b) => traceStepKey(a).localeCompare(traceStepKey(b)))
          .map((s, offset) => ({ ...s, index: curTrace.length + offset }));
        curTrace = [...curTrace, ...canonicalSteps];
        curWorld = fwd.value.world;
        curStep += Math.max(1, fwd.value.steps);
        barrierId += 1;

        if (fwd.value.failed) {
          return Ok([
            {
              outcome: { kind: "fail", error: fwd.value.failed },
              finalWorld: curWorld,
              trace: curTrace,
              steps: curStep,
              pathConditions: conditions,
            },
          ]);
        }
        prog = prog.next(fwd.value.values);
        continue;
      }

      const { effect, multiplicity, next } = prog;
      if (options.allowedPorts && !options.allowedPorts.has(effect.portId)) {
        return Err({
          kind: "UnauthorizedPort",
          portId: effect.portId,
          allowedPorts: Array.from(options.allowedPorts).sort(),
        });
      }
      const port = options.ports[effect.portId];
      if (!port) {
        return Err({ kind: "UnknownPort", portId: effect.portId });
      }
      const reqCheck = validateValue(effect.payload, port.requestType, types, `${effect.portId}.req`);
      if (reqCheck.tag === "Err") {
        return Err({ kind: "InvalidPortRequest", portId: effect.portId, error: reqCheck.error });
      }
      const handled = handler(effect, curWorld, curStep);
      if (handled.tag === "Err") {
        return Err({ kind: "HandlerRejected", portId: effect.portId, reason: handled.error });
      }
      const { outcome, nextWorld } = handled.value;
      const expectedType = outcome.tag === "Ok" ? port.okType : port.faultType;
      const actualVal = outcome.tag === "Ok" ? outcome.value : outcome.fault;
      const resCheck = validateValue(actualVal, expectedType, types, `${effect.portId}.res`);
      if (resCheck.tag === "Err") {
        return Err({ kind: "InvalidPortOutcome", portId: effect.portId, error: resCheck.error });
      }
      curTrace.push({
        index: curTrace.length,
        portId: effect.portId,
        operation: effect.operation,
        multiplicity,
        payload: effect.payload,
        outcome,
      });
      curWorld = nextWorld;
      curStep += 1;
      prog = next(outcome);
    }
    return Err({ kind: "StepLimitExceeded", limit: maxSteps });
  };

  return explore(program, initialWorld, [], 0, [], 1);
};

export const runFree = <A, W>(
  program: FreeProgram<A>,
  handler: EffectHandler<W>,
  initialWorld: W,
  options: RunOptions,
): Result<RunError, RunResult<A, W>> => {
  const pathsRes = runFreePaths(program, handler, initialWorld, options);
  if (pathsRes.tag === "Err") return pathsRes;
  const paths = pathsRes.value;
  const first = paths[0];
  if (!first) {
    return Err({ kind: "StepLimitExceeded", limit: options.maxSteps ?? 128 });
  }
  // Only divergent paths need a canonical trace key.
  if (paths.length === 1) return Ok(first);
  const uniqueKeys = new Set(paths.map(runResultKey));
  if (uniqueKeys.size > 1) {
    const guard = first.pathConditions?.[0] ?? "unknown";
    return Err({
      kind: "SymbolicBranchDivergence",
      guard,
      branchCount: uniqueKeys.size,
    });
  }
  return Ok(first);
};

export interface TelemetrySpan {
  readonly traceId: string;
  readonly entityId: string;
  readonly portId: string;
  readonly category: EffectCategory;
  readonly operation: string;
  readonly requestTag: string;
  readonly outcomeStatus: "ok" | "fault";
  readonly outcomeTag: string;
  readonly latencyMs: number;
}

export interface ObservedPortProfile {
  readonly port: EffectPort;
  readonly operations: readonly string[];
  readonly observedOkTags: readonly string[];
  readonly observedFaultTags: readonly string[];
  readonly spanCount: number;
  readonly faultRate: number;
  readonly p50LatencyMs: number;
}

export interface ObservedTwinSkeleton {
  readonly status: "observed";
  readonly ports: PortRegistry;
  readonly profiles: Readonly<Record<string, ObservedPortProfile>>;
  readonly entityTopology: Readonly<Record<string, readonly string[]>>;
}

const sumFromTags = (tags: readonly string[]): IRType => {
  if (tags.length === 0) return tUnit();
  const variants: Record<string, IRType> = {};
  for (const tag of [...tags].sort()) {
    variants[tag] = tUnit();
  }
  return tSum(variants);
};

export type BootstrapObservedSkeleton = (spans: readonly TelemetrySpan[]) => ObservedTwinSkeleton;

export const bootstrapObservedSkeleton: BootstrapObservedSkeleton = (spans) => {
  const byPort = new Map<string, TelemetrySpan[]>();
  const topology = new Map<string, Set<string>>();

  for (const span of spans) {
    const list = byPort.get(span.portId) ?? [];
    list.push(span);
    byPort.set(span.portId, list);

    const targets = topology.get(span.entityId) ?? new Set<string>();
    targets.add(span.portId);
    topology.set(span.entityId, targets);
  }

  const ports: Record<string, EffectPort> = {};
  const profiles: Record<string, ObservedPortProfile> = {};

  for (const [portId, portSpans] of Array.from(byPort.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const first = portSpans[0];
    if (!first) continue;
    const ops = Array.from(new Set(portSpans.map((s) => s.operation))).sort();
    const reqTags = Array.from(new Set(portSpans.map((s) => s.requestTag))).sort();
    const okTags = Array.from(
      new Set(portSpans.filter((s) => s.outcomeStatus === "ok").map((s) => s.outcomeTag)),
    ).sort();
    const faultTags = Array.from(
      new Set(portSpans.filter((s) => s.outcomeStatus === "fault").map((s) => s.outcomeTag)),
    ).sort();
    const faults = portSpans.filter((s) => s.outcomeStatus === "fault").length;
    const latencies = portSpans.map((s) => s.latencyMs).sort((a, b) => a - b);
    const mid = latencies[Math.floor(latencies.length / 2)] ?? 0;

    const port: EffectPort = {
      id: portId,
      category: first.category,
      requestType: tRec({ tag: sumFromTags(reqTags) }),
      okType: okTags.length > 0 ? sumFromTags(okTags) : tUnit(),
      faultType: faultTags.length > 0 ? sumFromTags(faultTags) : tLit("UNOBSERVED_FAULT"),
    };
    ports[portId] = port;
    profiles[portId] = {
      port,
      operations: ops,
      observedOkTags: okTags,
      observedFaultTags: faultTags,
      spanCount: portSpans.length,
      faultRate: portSpans.length > 0 ? faults / portSpans.length : 0,
      p50LatencyMs: mid,
    };
  }

  const entityTopology: Record<string, readonly string[]> = {};
  for (const [entityId, set] of Array.from(topology.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    entityTopology[entityId] = Array.from(set).sort();
  }

  return {
    status: "observed",
    ports,
    profiles,
    entityTopology,
  };
};

export interface DriftSignal {
  readonly kind: "unmodeled_port" | "unmodeled_operation" | "unmodeled_outcome";
  readonly entityId: string;
  readonly portId: string;
  readonly detail: string;
}

export const detectProductionDrift = (
  knownPorts: PortRegistry,
  entityAllowedPorts: Readonly<Record<string, readonly string[]>>,
  liveSpans: readonly TelemetrySpan[],
): readonly DriftSignal[] => {
  const signals: DriftSignal[] = [];
  const seen = new Set<string>();

  for (const span of liveSpans) {
    const port = knownPorts[span.portId];
    const allowed = entityAllowedPorts[span.entityId];
    if (!port || (allowed && !allowed.includes(span.portId))) {
      const key = `port:${span.entityId}:${span.portId}`;
      if (!seen.has(key)) {
        seen.add(key);
        signals.push({
          kind: "unmodeled_port",
          entityId: span.entityId,
          portId: span.portId,
          detail: `Observed ${span.portId}.${span.operation} outside modeled ports`,
        });
      }
      continue;
    }
    const expected = span.outcomeStatus === "ok" ? port.okType : port.faultType;
    const candidate = vVariant(span.outcomeTag, vUnit());
    const check = validateValue(candidate, expected);
    if (check.tag === "Err" && expected.kind === "sum") {
      const key = `outcome:${span.portId}:${span.outcomeStatus}:${span.outcomeTag}`;
      if (!seen.has(key)) {
        seen.add(key);
        signals.push({
          kind: "unmodeled_outcome",
          entityId: span.entityId,
          portId: span.portId,
          detail: `Observed ${span.outcomeStatus} variant '${span.outcomeTag}' not in ADT ${serializeValue(vRec({ port: vStr(span.portId) }))}`,
        });
      }
    }
  }
  return signals;
};
