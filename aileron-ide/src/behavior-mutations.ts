// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { branchPaths } from "./behavior-branches.ts";
type Edge = { readonly kind: string; readonly source: string; readonly target: string };
export type Mutation = {
  cell: string;
  writers: string[];
  via: string[];
  possible: string[];
  readers: string[];
  inputs: string[];
};

export function mutationIndex(edges: readonly Edge[]): Mutation[] {
  const slots = new Map<string, Mutation>();
  const slot = (cell: string): Mutation => {
    let s = slots.get(cell);
    if (!s) {
      s = { cell, writers: [], via: [], possible: [], readers: [], inputs: [] };
      slots.set(cell, s);
    }
    return s;
  };
  for (const { source, target, kind } of edges) {
    if (kind === "mutates") slot(target).writers.push(source);
    if (kind === "mutates-via") slot(target).via.push(source);
    if (kind === "may-mutate" || kind === "may-mutate-via") slot(target).possible.push(source);
    if (kind === "reads" || kind === "reads-via") slot(target).readers.push(source);
    if (["guarded-by", "indexed-by", "value-from"].includes(kind)) slot(source).inputs.push(target);
  }
  return [...slots.values()].map((s) => ({
    cell: s.cell,
    writers: [...new Set(s.writers)],
    via: [...new Set(s.via)],
    readers: [...new Set(s.readers)],
    possible: [...new Set(s.possible)],
    inputs: [...new Set(s.inputs)],
  }));
}

// A write can change the input or branch condition of a later write.
// The graph is a static slice. Ordering is checked against an execution separately.
export function mutationImpact(edges: readonly Edge[], cell: string) {
  const slots = mutationIndex(edges);
  const forward = new Map<string, Set<string>>();
  for (const s of slots)
    for (const input of s.inputs) {
      const next = forward.get(input) ?? new Set<string>();
      next.add(s.cell);
      forward.set(input, next);
    }
  const affected = new Set([cell]);
  for (const key of affected) for (const next of forward.get(key) ?? []) affected.add(next);
  const base = slots.find((v) => v.cell === cell);
  return {
    cell,
    paths: branchPaths(edges)(cell),
    writers: base?.writers ?? [],
    via: base?.via ?? [],
    possible: base?.possible ?? [],
    affected: [...affected],
    readers: [...new Set(slots.filter((v) => affected.has(v.cell)).flatMap((v) => v.readers))],
  };
}
