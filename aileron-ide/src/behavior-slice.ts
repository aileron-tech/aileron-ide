// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { executionRoot } from "./behavior-merkle.ts";

type Part = { start: number; column: number; end: number; last: number; leaf: string[] };
type Section = { expected: number; members: Map<string, Part>; count: number };
type Chain = { owner: string; line: number; sequence?: readonly string[] };

// The local key is scoped to the module. Imports point to indexed units by stable path hash.
export class ExecutionIndex {
  private readonly files = new Map<string, Section>();
  private readonly units = new Map<string, string[]>();

  add(line: string) {
    const fields = line.slice(1, -1).split(" ");
    const id = fields[1]!;
    if (fields[0] === "state-unit") {
      this.units.set(id, fields.slice(2));
      return;
    }
    if (fields[0] === "state-parts") {
      this.files.set(id, { expected: Number(fields[2]), members: new Map(), count: 0 });
      return;
    }
    const section = this.files.get(id);
    if (!section) return;
    const name = fields[2]!;
    section.count++;
    if (fields[0] === "state-ambiguous" || section.members.has(name)) {
      section.members.set(name, { start: 0, column: 0, end: 0, last: 0, leaf: [] });
      return;
    }
    section.members.set(name, {
      start: Number(fields[3]),
      column: Number(fields[4]),
      end: Number(fields[5]),
      last: Number(fields[6]),
      leaf: fields.slice(7),
    });
  }

  matches(fileKey: string, digest: string) {
    return this.units.get("%" + fileKey)?.[0] === digest;
  }

  bind(id: string, fileKey: string, chain: Chain) {
    const section = this.files.get(id);
    if (!section || section.count !== section.expected || !chain.sequence?.length) return;
    const entries = [...section.members].filter(
      ([key, p]) => key.endsWith("." + chain.owner) && p.start <= chain.line && p.end >= chain.line,
    );
    if (entries.length !== 1) return;
    const entry = entries[0]![0];
    const calls = [entry, ...chain.sequence.map((name) => entry.split(".")[0] + "." + name)];
    const pending = new Set(calls);
    const leaves = new Map<string, string[]>();
    for (const key of pending) {
      const leaf = key.startsWith("%") ? this.units.get(key) : section.members.get(key)?.leaf;
      if (!leaf?.length || !/^[a-f0-9]{64}$/.test(leaf[0]!)) return;
      leaves.set(key, leaf);
      for (const dependency of leaf.slice(1)) if (dependency !== "%" + fileKey) pending.add(dependency);
    }
    const root = executionRoot(fileKey, calls, leaves);
    function locate(step: string) {
      if (!step.startsWith("branch:")) return step;
      const [, row, col] = step.split(":");
      const line = Number(row),
        column = Number(col);
      for (const key of leaves.keys()) {
        const part = section!.members.get(key);
        if (!part || line < part.start || line > part.end) continue;
        if ((line === part.start && column < part.column) || (line === part.end && column >= part.last))
          continue;
        return (
          step +
          "~" +
          key +
          ":" +
          (line - part.start) +
          ":" +
          (line === part.start ? column - part.column : column)
        );
      }
      return;
    }
    return { root, calls, locate };
  }
}
