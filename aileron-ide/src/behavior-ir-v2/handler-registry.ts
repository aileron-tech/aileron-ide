// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { Err, Ok, type Result } from "../result.ts";
import type { EffectHandler, ScopedEffectHandler } from "./twin-handler.ts";

export interface PortConflictError {
  readonly kind: "DuplicatePortId";
  readonly portId: string;
}

export type WorldRegistryState = ReadonlyMap<string, unknown>;

export interface RegistryCompatibleHandler<W = unknown> extends ScopedEffectHandler<unknown> {
  readonly stateKey?: string;
  readonly initialState?: W;
  readonly handleTyped?: EffectHandler<W>;
}

export interface ComposedHandlerRegistry {
  readonly byPort: ReadonlyMap<
    string,
    { readonly stateKey: string; readonly handler: ScopedEffectHandler<unknown> }
  >;
  readonly handledPorts: ReadonlySet<string>;
  readonly initialWorld: WorldRegistryState;
  readonly toEffectHandler: () => EffectHandler<WorldRegistryState>;
}

function readStateKey(handler: ScopedEffectHandler<unknown>, idx: number): string {
  const rec = handler as RegistryCompatibleHandler<unknown>;
  if (typeof rec.stateKey === "string" && rec.stateKey.length > 0) {
    return rec.stateKey;
  }
  const firstPort = Array.from(handler.handledPorts).sort()[0] ?? `slot_${idx}`;
  return `handler:${idx}:${firstPort}`;
}

function readInitialState(handler: ScopedEffectHandler<unknown>): unknown {
  const rec = handler as RegistryCompatibleHandler<unknown>;
  return rec.initialState;
}

/**
 * Compose a list of scoped effect handlers into a flat Map-backed registry.
 * Rejects duplicate port ownership with `Err({ kind: "DuplicatePortId", portId })`
 * instead of silently shadowing earlier handlers.
 */
export function composeHandlerRegistry(
  handlers: readonly ScopedEffectHandler<unknown>[],
): Result<PortConflictError, ComposedHandlerRegistry> {
  const byPort = new Map<
    string,
    { readonly stateKey: string; readonly handler: ScopedEffectHandler<unknown> }
  >();
  const handledPorts = new Set<string>();
  const initialWorld = new Map<string, unknown>();

  for (let i = 0; i < handlers.length; i++) {
    const h = handlers[i]!;
    const stateKey = readStateKey(h, i);
    const init = readInitialState(h);
    if (init !== undefined && !initialWorld.has(stateKey)) {
      initialWorld.set(stateKey, init);
    }
    for (const portId of h.handledPorts) {
      if (byPort.has(portId)) {
        return Err({ kind: "DuplicatePortId", portId });
      }
      byPort.set(portId, { stateKey, handler: h });
      handledPorts.add(portId);
    }
  }

  const toEffectHandler = (): EffectHandler<WorldRegistryState> => {
    return (effect, world, stepIndex) => {
      const entry = byPort.get(effect.portId);
      if (!entry) {
        return Err(`No handler registered for port '${effect.portId}'`);
      }
      const subWorld = world.has(entry.stateKey)
        ? world.get(entry.stateKey)
        : initialWorld.get(entry.stateKey);
      const stepRes = entry.handler.handle(effect, subWorld, stepIndex);
      if (stepRes.tag === "Err") return stepRes;
      const nextWorld = new Map<string, unknown>(world);
      nextWorld.set(entry.stateKey, stepRes.value.nextWorld);
      return Ok({
        outcome: stepRes.value.outcome,
        nextWorld,
      });
    };
  };

  return Ok({
    byPort,
    handledPorts,
    initialWorld,
    toEffectHandler,
  });
}
