// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";

import { causalEdges, prerequisites, type CausalStep as Step } from "./behavior-ir-v2/causality.ts";
type Scope = {
  readonly revision: string;
  readonly run: string;
  readonly operation: string;
  readonly attempt: string;
};
type Order = Scope & { readonly before: string; readonly after: string };

// "after" contains explicit causal predecessors. Neither timestamps nor array order count.
export function checkOrder(
  events: readonly (Scope & Step)[],
  rule: Order,
): "observed" | "violated" | "unknown" {
  const local = events.filter(
    (e) =>
      e.run === rule.run &&
      e.revision === rule.revision &&
      e.operation === rule.operation &&
      e.attempt === rule.attempt,
  );
  const links = new Map(local.map((e) => [e.id, prerequisites(e)]));
  if (
    !rule.revision ||
    !rule.run ||
    !rule.operation ||
    !rule.attempt ||
    !rule.before ||
    !rule.after ||
    links.size !== local.length ||
    !links.has(rule.before) ||
    !links.has(rule.after)
  )
    return "unknown";
  const degree = new Map(local.map((e) => [e.id, prerequisites(e).length]));
  const children = new Map(local.map((e) => [e.id, [] as string[]]));
  for (const event of local) {
    for (const from of prerequisites(event)) {
      if (!from || !children.has(from)) return "unknown";
      children.get(from)!.push(event.id);
    }
  }
  const queue = local.filter((e) => !prerequisites(e).length).map((e) => e.id);
  const before = new Set([rule.before]);
  const after = new Set([rule.after]);
  for (const src of queue) {
    for (const dest of children.get(src)!) {
      if (before.has(src)) before.add(dest);
      if (after.has(src)) after.add(dest);
      const n = degree.get(dest)! - 1;
      degree.set(dest, n);
      if (!n) queue.push(dest);
    }
  }
  if (queue.length !== local.length) return "unknown";
  if (after.has(rule.before)) return "violated";
  return before.has(rule.after) ? "observed" : "unknown";
}

// Enumerate one small failure window at a time. Never materialize the full product.
export function* schedules(events: readonly Step[]): Generator<readonly string[]> {
  if (new Set(events.map((e) => e.id)).size !== events.length) return;
  function* walk(prefix: readonly string[]): Generator<readonly string[]> {
    if (prefix.length === events.length) {
      yield prefix;
      return;
    }
    for (const step of events) {
      if (!prefix.includes(step.id) && prerequisites(step).every((id) => prefix.includes(id)))
        yield* walk([...prefix, step.id]);
    }
  }
  yield* walk([]);
}

type Terminal = { readonly key: string; readonly outcome: string };
type Observation = Step & { readonly label: string; readonly terminal?: Terminal };
type Summary = Terminal & { readonly cost: number; readonly path: string };
type Trace = Scope & {
  readonly complete: boolean;
  readonly nodes: readonly Observation[];
  readonly edges: readonly { source: string; target: string; kind: "happens-before" | "derived-from" | "terminates-at" }[];
  readonly terminals: readonly Summary[];
};

function causalPaths(nodes: readonly Observation[]) {
  const summaries = new Map<string, string>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const degree = new Map(nodes.map((n) => [n.id, prerequisites(n).length]));
  const followers = new Map(nodes.map((n) => [n.id, [] as string[]]));
  for (const n of nodes) for (const prev of prerequisites(n)) followers.get(prev)?.push(n.id);
  const ready = nodes.filter((n) => !prerequisites(n).length).map((n) => n.id);
  for (const id of ready) {
    const node = byId.get(id)!;
    const parents = node.after.map((p) => summaries.get(p)).sort();
    const inputs = node.derivedFrom?.map((p) => summaries.get(p)).sort();
    summaries.set(
      id,
      createHash("sha256")
        .update(JSON.stringify(inputs?.length ? [node.label, parents, inputs] : [node.label, parents]))
        .digest("hex"),
    );
    for (const child of followers.get(id)!) {
      const remaining = degree.get(child)! - 1;
      degree.set(child, remaining);
      if (!remaining) ready.push(child);
    }
  }
  return summaries;
}

// Each terminal has its own causal slice. A side branch cannot inflate another terminal's cost.
export function traceGraph(scope: Scope, nodes: readonly Observation[]): Trace {
  const paths = causalPaths(nodes);
  const edges: Trace["edges"][number][] = [];
  const terminals: Summary[] = [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const keys = new Set<string>();
  const reached = new Set<string>();
  let complete = !!(
    scope.revision &&
    scope.operation &&
    scope.run &&
    scope.attempt &&
    nodes.length &&
    byId.size === nodes.length
  );
  for (const n of nodes) {
    edges.push(...causalEdges(n));
    if (!n.terminal) continue;
    const { key, outcome } = n.terminal;
    if (keys.has(key) || !key || !outcome || outcome === "unknown") complete = false;
    keys.add(key);
    edges.push({ source: n.id, target: "terminal:" + key, kind: "terminates-at" });
    const stack = [n.id];
    const slice = new Map<string, Observation>();
    while (stack.length) {
      const id = stack.pop()!;
      if (slice.has(id)) continue;
      const node = byId.get(id);
      if (!node || !node.id || !node.label) {
        complete = false;
        continue;
      }
      slice.set(id, node);
      reached.add(id);
      for (const prev of prerequisites(node)) stack.push(prev);
    }
    const path = paths.get(n.id) ?? "unknown";
    terminals.push({ key, outcome, cost: slice.size, path });
  }
  if (reached.size !== nodes.length || paths.size !== nodes.length) complete = false;
  return { ...scope, nodes, edges, terminals, complete };
}

export function compareTerminals(before: Trace, after: Trace) {
  function index(trace: Trace) {
    const groups = new Map<string, Summary[]>();
    for (const terminal of trace.terminals) {
      const key = JSON.stringify([trace.operation, trace.attempt, terminal.key]);
      const group = groups.get(key) ?? [];
      group.push(terminal);
      groups.set(key, group);
    }
    return groups;
  }
  const old = index(before),
    current = index(after);
  const changes = [];
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(id) ?? [],
      b = current.get(id) ?? [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const left = a[i],
        right = b[i];
      const outcomeChanged = left?.outcome !== right?.outcome;
      const pathChanged = left?.path !== right?.path || left?.cost !== right?.cost;
      if (pathChanged || outcomeChanged || before.complete !== after.complete)
        changes.push({ key: (left ?? right)!.key, before: left, after: right, pathChanged, outcomeChanged });
    }
  }
  return changes;
}
