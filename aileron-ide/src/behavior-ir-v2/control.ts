// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { Err, Ok, type Result } from "../result.ts";
import type { EffectPort, IRValue } from "./algebra.ts";
import type { FreeProgram } from "./free-monad.ts";
import { composeHandlerRegistry, type WorldRegistryState } from "./handler-registry.ts";
import { runFree, type EffectHandler, type TraceStep } from "./twin-handler.ts";

export interface ControlModule {
  readonly key: string;
  readonly stepBudget?: number;
  readonly initial: unknown;
  readonly ports: readonly EffectPort[];
  readonly handle: EffectHandler<unknown>;
}

interface Rejection {
  readonly reason: string;
  readonly detail?: IRValue;
  readonly trace: readonly TraceStep[];
}
interface Commit<A> {
  readonly value: A;
  readonly world: WorldRegistryState;
  readonly trace: readonly TraceStep[];
}
export interface ControlRuntime {
  readonly initial: WorldRegistryState;
  readonly transition: <A>(world: WorldRegistryState, program: FreeProgram<A>) => Result<Rejection, Commit<A>>;
}

// Pure handlers own disjoint state slices. Only the successful path returns
// a successor world. Even a handled fault vetoes a control transition.
export function createControl(modules: readonly ControlModule[]): Result<string, ControlRuntime> {
  const keys = new Set<string>();
  const ports = new Map<string, EffectPort>();
  for (const m of modules) {
    if (!m.key || keys.has(m.key) || !m.ports.length || m.initial === undefined) return Err("InvalidStateOwner");
    keys.add(m.key);
    for (const p of m.ports) {
      if (!p.id || ports.has(p.id)) return Err("InvalidPortOwner");
      ports.set(p.id, p);
    }
  }
  const registry = composeHandlerRegistry(
    modules.map((m) => ({
      stateKey: m.key,
      initialState: m.initial,
      handledPorts: new Set(m.ports.map((p) => p.id)),
      handle: m.handle,
    })),
  );
  if (registry.tag === "Err") return Err(registry.error.kind);
  const { initialWorld, handledPorts, toEffectHandler } = registry.value;
  const handler = toEffectHandler();
  const maxSteps = Math.max(128, ...modules.map((m) => m.stepBudget ?? 128));
  if (!Number.isSafeInteger(maxSteps)) return Err("InvalidStepBudget");
  const options = { maxSteps, ports: Object.fromEntries(ports), allowedPorts: handledPorts };
  const transition: ControlRuntime["transition"] = (world, program) => {
    if (world.size !== keys.size || modules.some((m) => !world.has(m.key))) {
      return Err({ reason: "WrongWorld", trace: [] });
    }
    const result = runFree(program, handler, world, options);
    if (result.tag === "Err") return Err({ reason: result.error.kind, trace: [] });
    const { trace, finalWorld, outcome } = result.value;
    if (outcome.kind !== "ok") return Err({ reason: outcome.error.code, detail: outcome.error.detail, trace });
    if (trace.some((s) => s.outcome.tag === "Fault")) return Err({ reason: "EffectFault", trace });
    return Ok({ value: outcome.value, world: finalWorld, trace });
  };
  return Ok({ initial: initialWorld, transition });
}

// Minimal entry point for hosts supplying their own algebras.
export { perform, flatMapFree, pure } from "./free-monad.ts";
export { tNum, tRec, vNum, vRec } from "./algebra.ts";
export type { WorldRegistryState } from "./handler-registry.ts";
export * from "./inbox.ts";
export * from "./causality.ts";
