// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type { EffectCall, EffectOutcome, IRValue, Multiplicity } from "./algebra.ts";

export interface DomainFailure {
  readonly code: string;
  readonly message: string;
  readonly detail?: IRValue;
}

export type FreeProgram<A> =
  | { readonly kind: "pure"; readonly value: A }
  | { readonly kind: "fail"; readonly error: DomainFailure }
  | {
      readonly kind: "impure";
      readonly effect: EffectCall;
      readonly multiplicity: Multiplicity;
      readonly next: (outcome: EffectOutcome) => FreeProgram<A>;
    }
  | {
      readonly kind: "par";
      readonly branches: readonly FreeProgram<IRValue>[];
      readonly next: (results: readonly IRValue[]) => FreeProgram<A>;
    }
  | {
      readonly kind: "branch";
      readonly guard: string;
      readonly onTrue: () => FreeProgram<A>;
      readonly onFalse: () => FreeProgram<A>;
    };

export const pure = <A>(value: A): FreeProgram<A> => ({
  kind: "pure",
  value,
});

export const fail = <A = never>(
  code: string,
  message: string,
  detail?: IRValue,
): FreeProgram<A> => ({
  kind: "fail",
  error: detail === undefined ? { code, message } : { code, message, detail },
});

export const perform = (
  effect: EffectCall,
  multiplicity: Multiplicity = "once",
): FreeProgram<EffectOutcome> => ({
  kind: "impure",
  effect,
  multiplicity,
  next: (outcome) => pure(outcome),
});

export const performOrFail = (
  effect: EffectCall,
  faultCode: string,
  multiplicity: Multiplicity = "once",
): FreeProgram<IRValue> => ({
  kind: "impure",
  effect,
  multiplicity,
  next: (outcome) =>
    outcome.tag === "Ok"
      ? pure(outcome.value)
      : fail(faultCode, `Port ${effect.portId}.${effect.operation} returned fault`, outcome.fault),
});

export const par = (branches: readonly FreeProgram<IRValue>[]): FreeProgram<readonly IRValue[]> => ({
  kind: "par",
  branches,
  next: (results) => pure(results),
});

export const branch = <A>(
  guard: string,
  onTrue: () => FreeProgram<A>,
  onFalse: () => FreeProgram<A>,
): FreeProgram<A> => ({
  kind: "branch",
  guard,
  onTrue,
  onFalse,
});

export const mapFree = <A, B>(
  program: FreeProgram<A>,
  fn: (value: A) => B,
): FreeProgram<B> => {
  switch (program.kind) {
    case "pure":
      return pure(fn(program.value));
    case "fail":
      return program;
    case "impure":
      return {
        kind: "impure",
        effect: program.effect,
        multiplicity: program.multiplicity,
        next: (outcome) => mapFree(program.next(outcome), fn),
      };
    case "par":
      return {
        kind: "par",
        branches: program.branches,
        next: (results) => mapFree(program.next(results), fn),
      };
    case "branch":
      return {
        kind: "branch",
        guard: program.guard,
        onTrue: () => mapFree(program.onTrue(), fn),
        onFalse: () => mapFree(program.onFalse(), fn),
      };
  }
};

export const flatMapFree = <A, B>(
  program: FreeProgram<A>,
  fn: (value: A) => FreeProgram<B>,
): FreeProgram<B> => {
  switch (program.kind) {
    case "pure":
      return fn(program.value);
    case "fail":
      return program;
    case "impure":
      return {
        kind: "impure",
        effect: program.effect,
        multiplicity: program.multiplicity,
        next: (outcome) => flatMapFree(program.next(outcome), fn),
      };
    case "par":
      return {
        kind: "par",
        branches: program.branches,
        next: (results) => flatMapFree(program.next(results), fn),
      };
    case "branch":
      return {
        kind: "branch",
        guard: program.guard,
        onTrue: () => flatMapFree(program.onTrue(), fn),
        onFalse: () => flatMapFree(program.onFalse(), fn),
      };
  }
};

export type Kleisli<A, B> = (input: A) => FreeProgram<B>;

export const composeKleisli =
  <A, B, C>(first: Kleisli<A, B>, second: Kleisli<B, C>): Kleisli<A, C> =>
  (input) =>
    flatMapFree(first(input), second);

export const recoverFree = <A>(
  program: FreeProgram<A>,
  handler: (error: DomainFailure) => FreeProgram<A>,
): FreeProgram<A> => {
  switch (program.kind) {
    case "pure":
      return program;
    case "fail":
      return handler(program.error);
    case "impure":
      return {
        kind: "impure",
        effect: program.effect,
        multiplicity: program.multiplicity,
        next: (outcome) => recoverFree(program.next(outcome), handler),
      };
    case "par":
      return {
        kind: "par",
        branches: program.branches,
        next: (results) => recoverFree(program.next(results), handler),
      };
    case "branch":
      return {
        kind: "branch",
        guard: program.guard,
        onTrue: () => recoverFree(program.onTrue(), fnOrId(handler)),
        onFalse: () => recoverFree(program.onFalse(), fnOrId(handler)),
      };
  }
};

const fnOrId = <A>(
  handler: (error: DomainFailure) => FreeProgram<A>,
): ((error: DomainFailure) => FreeProgram<A>) => handler;
