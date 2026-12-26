// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";

export type GraphPart = {
  readonly id: string;
  readonly text: string;
  readonly edges: readonly { readonly kind: string; readonly target: string }[];
};
type Tree = {
  readonly root: string;
  readonly hashes: ReadonlyMap<string, string>;
  readonly affected: readonly string[];
  readonly removed: readonly string[];
};

function digest(...parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Iterative Kosaraju. Return components in dependency-first order, even for long chains.
function components(nodes: ReadonlyMap<string, GraphPart>): string[][] {
  const reverse = new Map([...nodes.keys()].map((id) => [id, [] as string[]]));
  const done: string[] = [];
  const seen = new Set<string>();
  for (const id of nodes.keys()) {
    const stack = [{ id, exit: false }];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.exit) {
        done.push(current.id);
      } else if (!seen.has(current.id)) {
        seen.add(current.id);
        stack.push({ id: current.id, exit: true });
        for (const { target } of nodes.get(current.id)!.edges) {
          if (!nodes.has(target)) continue;
          reverse.get(target)!.push(current.id);
          stack.push({ id: target, exit: false });
        }
      }
    }
  }
  const groups: string[][] = [];
  while (done.length) {
    const group: string[] = [];
    const stack = [done.pop()!];
    while (stack.length) {
      const id = stack.pop()!;
      if (!seen.delete(id)) continue;
      group.push(id);
      for (const dependent of reverse.get(id)!) stack.push(dependent);
    }
    if (group.length) groups.push(group.sort());
  }
  return groups.reverse();
}

// Hash static evidence only. A matching root cannot attest to a new execution.
export function behaviorTree(parts: readonly GraphPart[], verifier: string, previous?: Tree): Tree {
  const nodes = new Map(parts.map((p) => [p.id, p]));
  const hashes = new Map<string, string>();
  for (const group of components(nodes)) {
    const leaves = group.map((id) => {
      const part = nodes.get(id)!;
      const edges = part.edges.map(({ kind, target }) =>
        digest("edge", kind, target, hashes.get(target) ?? (nodes.has(target) ? "internal" : "missing")),
      );
      return digest("part", id, part.text, edges.sort());
    });
    const shared = digest("component", verifier, leaves);
    for (const id of group) hashes.set(id, digest("member", id, shared));
  }
  const keys = [...nodes.keys()].sort();
  const root = reduceTree(
    verifier,
    keys.map((k) => hashes.get(k)!),
  );
  return {
    root,
    hashes,
    affected: keys.filter((id) => previous?.hashes.get(id) !== hashes.get(id)),
    removed: [...(previous?.hashes.keys() ?? [])].filter((id) => !nodes.has(id)).sort(),
  };
}

function reduceTree(verifier: string, leaves: string[]) {
  let level = leaves;
  while (level.length > 1) {
    const parents: string[] = [];
    for (let i = 0; i < level.length; i += 2) parents.push(digest("pair", ...level.slice(i, i + 2)));
    level = parents;
  }
  return digest("tree", verifier, level);
}

// Preserve call order and membership. Source coordinates do not affect a body digest.
export function executionRoot(
  fileKey: string,
  calls: readonly string[],
  leaves: ReadonlyMap<string, readonly string[]>,
) {
  const hashes = [...leaves.keys()].sort().map((key) => digest("leaf", key, leaves.get(key)));
  return reduceTree("execution-v1", [digest("calls", fileKey, calls), ...hashes]);
}
