// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

// Within one execution scope, both edges point from prerequisite to consumer.
// Only derived-from contributes values. Timestamps never create edges.
export interface CausalStep {
  readonly id: string;
  readonly after: readonly string[];
  readonly derivedFrom?: readonly string[];
}
export interface CausalEdge {
  readonly source: string;
  readonly target: string;
  readonly kind: "happens-before" | "derived-from";
}
export function prerequisites(step: CausalStep): readonly string[] {
  return step.derivedFrom?.length ? [...new Set([...step.after, ...step.derivedFrom])] : step.after;
}
export function causalEdges(step: CausalStep): readonly CausalEdge[] {
  return [
    ...step.after.map((source) => ({ source, target: step.id, kind: "happens-before" as const })),
    ...(step.derivedFrom ?? []).map((source) => ({ source, target: step.id, kind: "derived-from" as const })),
  ];
}

// The caller supplies one validated execution scope. A barrier alone does
// not make its upstream data an input to the value being inspected.
export function derivedInputs(steps: readonly CausalStep[], target: string): readonly string[] {
  const sources = new Map(steps.map((s) => [s.id, s.derivedFrom ?? []]));
  const found = new Set<string>();
  const pending = [...(sources.get(target) ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (found.has(id)) continue;
    found.add(id);
    pending.push(...(sources.get(id) ?? []));
  }
  return [...found];
}
