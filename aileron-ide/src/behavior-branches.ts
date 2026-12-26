// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

// Branch reachability is a hypothesis, not a schedule or an execution trace.
type Edge = { readonly kind: string; readonly source: string; readonly target: string };
const controls = new Set([
  "controls-call",
  "controls-write",
  "controls-branch",
  "controls-return",
  "effect-input",
  "return-input",
]);
const terminal = new Set(["controls-call", "controls-return", "effect-input", "return-input"]);

// Keep a shortest path to each reachable arm and terminal. A visited set bounds feedback cycles.
export function branchPaths<E extends Edge>(edges: readonly E[]) {
  const outward = new Map<string, E[]>();
  for (const e of edges) {
    if (!e.kind.startsWith("branch-") && !controls.has(e.kind) && e.kind !== "value-from") continue;
    const step = e.kind === "value-from" ? { ...e, source: e.target, target: e.source, kind: "feeds" } : e;
    const adjacent = outward.get(step.source) ?? [];
    adjacent.push(step);
    outward.set(step.source, adjacent);
  }
  return (start: string) => {
    const prior = new Map<string, E>();
    const queue = [start];
    const paths: E[][] = [];
    for (const key of queue) {
      for (const e of outward.get(key) ?? []) {
        if (e.target === start || prior.has(e.target)) continue;
        prior.set(e.target, e);
        if (!terminal.has(e.kind)) {
          queue.push(e.target);
          continue;
        }
        const path: E[] = [e];
        for (let p = prior.get(e.source); p; p = prior.get(p.source)) path.push(p);
        paths.push(path.reverse());
      }
    }
    return paths;
  };
}

export function stateSequences<E extends Edge & { file: string; line: number }>(edges: readonly E[]) {
  const paths = branchPaths(edges);
  const writers = new Map<string, E[]>();
  for (const e of edges)
    if (["mutates", "mutates-via", "initializes"].includes(e.kind)) {
      const list = writers.get(e.target) ?? [];
      list.push(e);
      writers.set(e.target, list);
    }
  const sequences = [];
  for (const [cell, starts] of writers) {
    if (!cell.includes("::this.")) continue;
    for (const path of paths(cell)) {
      const last = path.at(-1)!;
      const target = last.target.slice(last.target.lastIndexOf("#") + 1);
      if (
        !/^(?:this\.)?[\w$]+(?:\.[\w$]+)*\.(?:send|write|publish|emit|dispatch|save|update|delete|create|insert|remove|notify)\w*$/i.test(
          target,
        )
      )
        continue;
      const downstream: string[] = [];
      for (const step of path) {
        if (step.kind === "branch-input" || step.kind === "controls-branch" || terminal.has(step.kind)) {
          downstream.push(step.target.split(">")[0]!);
        }
        if (step.kind === "feeds") {
          const matches =
            writers.get(step.target)?.filter((v) => v.file === step.file && v.line === step.line) ?? [];
          if (matches.length === 1) downstream.push(matches[0]!.source);
        }
      }
      const names = [...new Set(downstream)].map((id) => id.slice(id.lastIndexOf("#") + 1));
      for (const entry of starts) {
        if (entry.kind === "initializes" || downstream.includes(entry.source) || entry.file !== last.file)
          continue;
        sequences.push({ entry, target, names, path, cell });
      }
    }
  }
  return sequences;
}
