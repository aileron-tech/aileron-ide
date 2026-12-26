// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Cooperative 2-Worker Free-Monad Interleaver for BehaviorIR v2.
 *
 * Steps two `FreeProgram`s cooperatively at effect boundaries over a shared
 * immutable `WorldRegistryState` WITHOUT modifying `FreeProgram<A>`.
 * Explores bounded deterministic schedules to detect real concurrency races:
 *   1. `lost-update-without-cas` (concurrent RMW overwrite on same DB/file key without CAS/tx)
 *   2. `concurrent-revoke-delivery-race` (Worker A reads/authorizes entity, Worker B
 *      revokes/deletes entity, Worker A emits/delivers using stale authorization)
 *
 * Pure, deterministic, ZERO `any`, ZERO target code execution, ASCII-only.
 */
import {
  classifyOperationSemantics,
  type CapabilityPortKind,
  type OpSemanticKind,
} from "../effect-capability-graph.ts";
import { Err, Ok, type Result } from "../result.ts";
import type { EffectCall, EffectOutcome, IRValue } from "./algebra.ts";
import type { FreeProgram } from "./free-monad.ts";
import type { EffectHandler, ProgramOutcome } from "./twin-handler.ts";
import type { ComposedHandlerRegistry, WorldRegistryState } from "./v2-twin-handlers.ts";

export type WorkerId = "A" | "B";

export interface InterleavedStep {
  readonly stepIndex: number;
  readonly worker: WorkerId;
  readonly portId: string;
  readonly operation: string;
  readonly payload: IRValue;
  readonly outcome: EffectOutcome;
  readonly semantics?: OpSemanticKind;
}

export type ConcurrencyRaceKind =
  | "lost-update-without-cas"
  | "concurrent-revoke-delivery-race";

export interface ConcurrencyRaceFinding {
  readonly kind: ConcurrencyRaceKind;
  readonly severity: "high";
  readonly schedule: readonly WorkerId[];
  readonly entityKey: string;
  readonly detail: string;
  readonly trace: readonly InterleavedStep[];
}

export interface InterleaveOptions {
  readonly maxSchedules?: number;
  readonly maxStepsPerSchedule?: number;
}

export interface InterleavedRunSummary<A, B> {
  readonly schedule: readonly WorkerId[];
  readonly outcomeA: ProgramOutcome<A>;
  readonly outcomeB: ProgramOutcome<B>;
  readonly finalWorld: WorldRegistryState;
  readonly trace: readonly InterleavedStep[];
}

export interface InterleaveResult<A, B> {
  readonly schedulesExplored: number;
  readonly races: readonly ConcurrencyRaceFinding[];
  readonly runs: readonly InterleavedRunSummary<A, B>[];
}

export type InterleaveError =
  | { readonly kind: "StepLimitExceeded"; readonly limit: number }
  | { readonly kind: "HandlerError"; readonly worker: WorkerId; readonly portId: string; readonly reason: string };

const INACTIVE_STATUS_VALUES = new Set([
  "revoked",
  "deleted",
  "inactive",
  "disabled",
  "cancelled",
  "canceled",
  "banned",
  "suspended",
  "expired",
]);

function portIdToKind(portId: string): CapabilityPortKind | undefined {
  if (portId === "db_read" || portId === "db_write" || portId.startsWith("db:")) return "db";
  if (portId === "file_io" || portId.startsWith("fs:")) return "fs";
  if (portId === "emit" || portId.startsWith("mq:")) return "mq";
  if (portId === "ext:http" || portId.startsWith("http:")) return "http";
  if (portId.startsWith("cache:")) return "cache";
  return undefined;
}

function resolveStepSemantics(step: {
  readonly portId: string;
  readonly operation: string;
  readonly semantics?: OpSemanticKind;
}): OpSemanticKind {
  return step.semantics ?? classifyOperationSemantics(step.operation, portIdToKind(step.portId));
}

function isInactiveStatus(val: IRValue | undefined): boolean {
  return val?.kind === "string" && INACTIVE_STATUS_VALUES.has(val.value.toLowerCase());
}

function extractTargetKey(effect: EffectCall): string | null {
  const payload = effect.payload;
  if (payload.kind === "string" && payload.value.length > 0) {
    return `${effect.portId}:${payload.value}`;
  }
  if (payload.kind !== "record") return null;

  const tableVal = payload.fields["table"] ?? payload.fields["entity"] ?? payload.fields["model"];
  const table = tableVal?.kind === "string" ? tableVal.value.toLowerCase() : "";

  for (const field of ["entityKey", "key", "id", "entityId", "path", "file", "filePath", "rowKey"]) {
    const v = payload.fields[field];
    if (v?.kind === "string" && v.value.length > 0) {
      return table ? `${table}:${v.value}` : v.value;
    }
    if (v?.kind === "number") {
      return table ? `${table}:${v.value}` : String(v.value);
    }
  }
  return null;
}

function isRevokingUpdatePayload(payload: IRValue): boolean {
  if (payload.kind !== "record") return false;
  if (isInactiveStatus(payload.fields["status"])) return true;
  const data = payload.fields["data"] ?? payload.fields["fields"];
  if (data?.kind === "record" && isInactiveStatus(data.fields["status"])) return true;
  return false;
}

function isActiveReadOutcome(outcome: EffectOutcome): boolean {
  if (outcome.tag !== "Ok") return false;
  const val = outcome.value;
  if (val.kind === "variant" && val.tag === "None") return false;
  if (val.kind === "bool") return val.value;
  if (val.kind === "record") {
    if (isInactiveStatus(val.fields["status"])) return false;
    const active = val.fields["active"];
    if (active?.kind === "bool") return active.value;
    return true;
  }
  return val.kind !== "unit";
}

function stepHasCas(payload: IRValue, op: string): boolean {
  if (/cas|compareandswap/i.test(op)) return true;
  if (payload.kind !== "record") return false;
  const casVal = payload.fields["cas"];
  const casTruthy =
    casVal !== undefined &&
    casVal.kind !== "unit" &&
    !(casVal.kind === "bool" && !casVal.value);
  if (
    payload.fields["expectedVersion"] !== undefined ||
    payload.fields["expectedOwner"] !== undefined ||
    payload.fields["expectedStatus"] !== undefined ||
    casTruthy
  ) {
    return true;
  }
  const where = payload.fields["where"];
  if (where?.kind === "record") {
    return (
      where.fields["version"] !== undefined ||
      where.fields["owner"] !== undefined ||
      where.fields["expectedVersion"] !== undefined
    );
  }
  return false;
}

interface WorkerStepResult<X> {
  readonly nextProgram: FreeProgram<X>;
  readonly nextWorld: WorldRegistryState;
  readonly step: InterleavedStep;
}

function stepFreeWorker<X>(
  worker: WorkerId,
  program: Extract<FreeProgram<X>, { readonly kind: "impure" }>,
  handler: EffectHandler<WorldRegistryState>,
  world: WorldRegistryState,
  stepIndex: number,
): Result<InterleaveError, WorkerStepResult<X>> {
  const handled = handler(program.effect, world, stepIndex);
  if (handled.tag === "Err") {
    return Err({
      kind: "HandlerError",
      worker,
      portId: program.effect.portId,
      reason: handled.error,
    });
  }
  const step: InterleavedStep = {
    stepIndex,
    worker,
    portId: program.effect.portId,
    operation: program.effect.operation,
    payload: program.effect.payload,
    outcome: handled.value.outcome,
    semantics: program.effect.semantics,
  };
  return Ok({
    nextProgram: program.next(handled.value.outcome),
    nextWorld: handled.value.nextWorld,
    step,
  });
}

function programToOutcome<X>(prog: FreeProgram<X>): ProgramOutcome<X> | null {
  if (prog.kind === "pure") return { kind: "ok", value: prog.value };
  if (prog.kind === "fail") return { kind: "fail", error: prog.error };
  return null;
}

/**
 * Analyze a single interleaved 2-worker trace for concurrency races:
 * 1. `lost-update-without-cas`: Worker W1 reads key K -> Worker W2 writes key K -> Worker W1
 *    subsequently writes key K successfully without CAS (overwriting W2's committed write).
 * 2. `concurrent-revoke-delivery-race`: Worker W1 reads active entity K -> Worker W2
 *    revokes/deletes entity K -> Worker W1 emits/delivers for entity K using stale authorization
 *    without re-reading K after W2's revocation.
 */
function detectRacesInTrace(
  schedule: readonly WorkerId[],
  trace: readonly InterleavedStep[],
): readonly ConcurrencyRaceFinding[] {
  const findings: ConcurrencyRaceFinding[] = [];

  // Track last read step index per (worker, key)
  const lastReadByWorkerKey = new Map<string, { readonly stepIndex: number; readonly active: boolean }>();
  // Track writes per key: list of { worker, stepIndex, isRevoke }
  const writesByKey = new Map<
    string,
    Array<{ readonly worker: WorkerId; readonly stepIndex: number; readonly isRevoke: boolean }>
  >();

  for (const step of trace) {
    const key = extractTargetKey({
      portId: step.portId,
      operation: step.operation,
      payload: step.payload,
    });
    if (!key) continue;

    const isStoragePort =
      step.portId === "db_read" || step.portId === "db_write" || step.portId === "file_io";
    const sem = resolveStepSemantics(step);
    const isReadOp =
      sem === "db_read" ||
      sem === "fs_read" ||
      step.operation.toLowerCase() === "authorize" ||
      step.operation.toLowerCase() === "verify";
    const isWriteOp = sem === "db_write" || sem === "fs_write";
    const isDeleteOp = sem === "db_delete" || sem === "fs_delete";

    if (isStoragePort && isReadOp && step.outcome.tag === "Ok") {
      lastReadByWorkerKey.set(`${step.worker}|${key}`, {
        stepIndex: step.stepIndex,
        active: isActiveReadOutcome(step.outcome),
      });
      continue;
    }

    if (isStoragePort && (isWriteOp || isDeleteOp)) {
      const isRevoke = isDeleteOp || isRevokingUpdatePayload(step.payload);
      if (step.outcome.tag === "Ok") {
        // Check lost-update-without-cas: did this worker read key BEFORE another worker wrote key?
        const myRead = lastReadByWorkerKey.get(`${step.worker}|${key}`);
        if (myRead && isWriteOp && !stepHasCas(step.payload, step.operation)) {
          const interveningWrite = (writesByKey.get(key) ?? []).find(
            (w) => w.worker !== step.worker && w.stepIndex > myRead.stepIndex && w.stepIndex < step.stepIndex,
          );
          if (interveningWrite) {
            findings.push({
              kind: "lost-update-without-cas",
              severity: "high",
              schedule,
              entityKey: key,
              detail: `Worker ${step.worker} read '${key}' at step ${myRead.stepIndex}, Worker ${interveningWrite.worker} committed a write at step ${interveningWrite.stepIndex}, and Worker ${step.worker} overwrote '${key}' at step ${step.stepIndex} without CAS or transaction isolation`,
              trace,
            });
          }
        }
        const list = writesByKey.get(key) ?? [];
        list.push({ worker: step.worker, stepIndex: step.stepIndex, isRevoke });
        writesByKey.set(key, list);
      }
      continue;
    }

    if (
      (step.portId === "emit" || step.portId === "ext:http") &&
      (sem === "mq_publish" || sem === "http_call" || sem === "call") &&
      step.outcome.tag === "Ok"
    ) {
      const myRead = lastReadByWorkerKey.get(`${step.worker}|${key}`);
      if (myRead && myRead.active) {
        const interveningRevoke = (writesByKey.get(key) ?? []).find(
          (w) => w.worker !== step.worker && w.isRevoke && w.stepIndex > myRead.stepIndex && w.stepIndex < step.stepIndex,
        );
        if (interveningRevoke) {
          findings.push({
            kind: "concurrent-revoke-delivery-race",
            severity: "high",
            schedule,
            entityKey: key,
            detail: `Worker ${step.worker} read active '${key}' at step ${myRead.stepIndex}, Worker ${interveningRevoke.worker} revoked/deleted '${key}' at step ${interveningRevoke.stepIndex}, and Worker ${step.worker} delivered via ${step.portId}.${step.operation} at step ${step.stepIndex} using stale authorization`,
            trace,
          });
        }
      }
    }
  }

  return findings;
}

interface ExploreNode<A, B> {
  readonly progA: FreeProgram<A>;
  readonly progB: FreeProgram<B>;
  readonly world: WorldRegistryState;
  readonly lockOwner: WorkerId | null;
  readonly lockDepth: number;
  readonly schedule: readonly WorkerId[];
  readonly trace: readonly InterleavedStep[];
}

function nextLockState(
  prevOwner: WorkerId | null,
  prevDepth: number,
  worker: WorkerId,
  effect: EffectCall,
  outcome: EffectOutcome,
): { readonly lockOwner: WorkerId | null; readonly lockDepth: number } {
  const sem = resolveStepSemantics(effect);
  if (sem === "tx_begin" && outcome.tag === "Ok") {
    return { lockOwner: worker, lockDepth: prevDepth + 1 };
  }
  if (sem === "tx_end" && prevOwner === worker) {
    const nextDepth = Math.max(0, prevDepth - 1);
    return { lockOwner: nextDepth > 0 ? worker : null, lockDepth: nextDepth };
  }
  return { lockOwner: prevOwner, lockDepth: prevDepth };
}

/**
 * Cooperatively interleave two `FreeProgram`s over a shared immutable `WorldRegistryState`.
 * Respects critical sections (open DB transactions / acquired locks serialize the other worker)
 * and explores bounded deterministic interleavings at every effect yield point.
 */
export function interleaveTwoWorkers<A, B>(
  progA: FreeProgram<A>,
  progB: FreeProgram<B>,
  registry: ComposedHandlerRegistry,
  initialWorld: WorldRegistryState = registry.initialWorld,
  options: InterleaveOptions = {},
): Result<InterleaveError, InterleaveResult<A, B>> {
  const maxSchedules = options.maxSchedules ?? 32;
  const maxSteps = options.maxStepsPerSchedule ?? 64;
  const handler = registry.toEffectHandler();

  const runs: InterleavedRunSummary<A, B>[] = [];
  const races: ConcurrencyRaceFinding[] = [];
  const seenRace = new Set<string>();
  const seenSchedules = new Set<string>();

  const recordCompleted = (node: ExploreNode<A, B>): void => {
    const outA = programToOutcome(node.progA);
    const outB = programToOutcome(node.progB);
    if (!outA || !outB) return;
    const schedKey = node.schedule.join("");
    if (seenSchedules.has(schedKey)) return;
    seenSchedules.add(schedKey);
    runs.push({
      schedule: node.schedule,
      outcomeA: outA,
      outcomeB: outB,
      finalWorld: node.world,
      trace: node.trace,
    });
    for (const race of detectRacesInTrace(node.schedule, node.trace)) {
      const rKey = `${race.kind}|${race.entityKey}`;
      if (!seenRace.has(rKey)) {
        seenRace.add(rKey);
        races.push(race);
      }
    }
  };

  // BFS-ordered bounded schedule exploration prioritizing interleaving switches
  const startNode: ExploreNode<A, B> = {
    progA,
    progB,
    world: initialWorld,
    lockOwner: null,
    lockDepth: 0,
    schedule: [],
    trace: [],
  };

  const queue: ExploreNode<A, B>[] = [startNode];

  while (queue.length > 0 && runs.length < maxSchedules) {
    const cur = queue.shift()!;
    const aImpure = cur.progA.kind === "impure";
    const bImpure = cur.progB.kind === "impure";

    if (!aImpure && !bImpure) {
      recordCompleted(cur);
      continue;
    }

    if (cur.trace.length >= maxSteps) {
      return Err({ kind: "StepLimitExceeded", limit: maxSteps });
    }

    // Determine eligible workers (respecting active transaction/lock serialization)
    const eligible: WorkerId[] = [];
    if (cur.lockOwner !== null) {
      if (cur.lockOwner === "A" && aImpure) eligible.push("A");
      else if (cur.lockOwner === "B" && bImpure) eligible.push("B");
      else {
        if (aImpure) eligible.push("A");
        if (bImpure) eligible.push("B");
      }
    } else {
      // Alternate priority based on last worker so interleaving switches are explored early within budget
      const last = cur.schedule[cur.schedule.length - 1];
      if (last === "A") {
        if (bImpure) eligible.push("B");
        if (aImpure) eligible.push("A");
      } else {
        if (aImpure) eligible.push("A");
        if (bImpure) eligible.push("B");
      }
    }

    for (const w of eligible) {
      if (runs.length + queue.length >= maxSchedules * 4 && eligible.length > 1 && w === eligible[1]) {
        continue;
      }
      if (w === "A" && cur.progA.kind === "impure") {
        const res = stepFreeWorker("A", cur.progA, handler, cur.world, cur.trace.length);
        if (res.tag === "Err") return res;
        const lock = nextLockState(
          cur.lockOwner,
          cur.lockDepth,
          "A",
          cur.progA.effect,
          res.value.step.outcome,
        );
        queue.push({
          progA: res.value.nextProgram,
          progB: cur.progB,
          world: res.value.nextWorld,
          lockOwner: lock.lockOwner,
          lockDepth: lock.lockDepth,
          schedule: [...cur.schedule, "A"],
          trace: [...cur.trace, res.value.step],
        });
      } else if (w === "B" && cur.progB.kind === "impure") {
        const res = stepFreeWorker("B", cur.progB, handler, cur.world, cur.trace.length);
        if (res.tag === "Err") return res;
        const lock = nextLockState(
          cur.lockOwner,
          cur.lockDepth,
          "B",
          cur.progB.effect,
          res.value.step.outcome,
        );
        queue.push({
          progA: cur.progA,
          progB: res.value.nextProgram,
          world: res.value.nextWorld,
          lockOwner: lock.lockOwner,
          lockDepth: lock.lockDepth,
          schedule: [...cur.schedule, "B"],
          trace: [...cur.trace, res.value.step],
        });
      }
    }
  }

  return Ok({
    schedulesExplored: runs.length,
    races,
    runs,
  });
}
