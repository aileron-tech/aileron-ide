// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { ExecutionIndex } from "./behavior-slice.ts";
type Edge = { file: string; kind: string; line: number; source: string; target: string; basis: "static" };
type Section = {
  id: string;
  file: string;
  hash: string;
  count: number;
  edges: Edge[];
  projected?: readonly Edge[];
};
const endpoint = /^\(state-edge (\S+) ([a-z-]+) (\d+) ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")\)$/;
const metadata = new Set(["call-target", "argument", "parameter", "predicate", "call-result", "call-guard"]);
const effect = new Set(["reads", "mutates", "may-mutate"]);

function expand(edges: readonly Edge[]) {
  const visible = edges.filter((e) => !metadata.has(e.kind));
  const local = new Map<string, Edge[]>();
  const slots = new Map<string, string>();
  for (const e of edges) {
    if (e.kind === "parameter" || e.kind === "argument") slots.set(e.kind + e.source, e.target);
    const from =
      e.kind === "call-target"
        ? e.source.slice(0, e.source.lastIndexOf(">"))
        : e.kind === "parameter"
          ? e.source.slice(0, e.source.lastIndexOf("/"))
          : e.source;
    const facts = local.get(from) ?? [];
    facts.push(e);
    local.set(from, facts);
  }
  // Track receivers across the actual argument at this call site. A callee's local is never shared.
  function project(call: Edge, touched: Iterable<Edge>) {
    const owner = call.target;
    const bindings = (local.get(call.source) ?? []).filter((e) => e.kind === "parameter");
    const result = new Map<string, Edge>();
    for (const e of touched) {
      let target = e.target;
      if (target.startsWith(owner + "::")) {
        const actual = bindings.find(
          (b) => target.startsWith(b.target + ".") || target.startsWith(b.target + "["),
        );
        if (!actual) continue;
        const argument = slots.get("argument" + actual.source);
        if (!argument) continue;
        target = argument + target.slice(actual.target.length);
      }
      result.set(e.kind + " " + target, { ...e, target });
    }
    return result;
  }

  type Frame = { call: Edge; touched: Map<string, Edge>; children: Iterator<Edge> };
  const closed = new Map<string, Map<string, Edge>>();
  function through(first: Edge, caller: string) {
    // Share unbound tails, never the incomplete result of cutting an active cycle.
    const active = new Set([caller]);
    const stack: Frame[] = [];
    const result = new Map<string, Edge>();
    let cut = 0;
    let pending: Edge | undefined = first;
    while (pending || stack.length) {
      if (pending) {
        const owner = pending.target;
        const cached = closed.get(owner);
        if (active.has(owner)) cut = stack.length;
        else if (cached) {
          const parent = stack.at(-1)?.touched ?? result;
          for (const [key, e] of project(pending, cached.values())) parent.set(key, e);
        } else {
          const body = local.get(owner) ?? [];
          const touched = new Map<string, Edge>();
          for (const e of body) if (effect.has(e.kind)) touched.set(e.kind + " " + e.target, e);
          active.add(owner);
          stack.push({
            call: pending,
            touched,
            children: body.filter((e) => e.kind === "call-target").values(),
          });
        }
      }
      const top = stack.at(-1);
      if (!top) break;
      pending = top.children.next().value;
      if (pending) continue;
      if (stack.length > cut) closed.set(top.call.target, top.touched);
      active.delete(top.call.target);
      stack.pop();
      cut = Math.min(cut, stack.length);
      const parent = stack.at(-1)?.touched ?? result;
      for (const [key, e] of project(top.call, top.touched.values())) parent.set(key, e);
    }
    return result.values();
  }
  for (const call of edges) {
    if (call.kind !== "call-target") continue;
    const caller = call.source.slice(0, call.source.lastIndexOf(">"));
    for (const e of through(call, caller)) {
      visible.push({ ...call, kind: e.kind + "-via", source: caller, target: e.target });
      for (const link of local.get(call.source) ?? []) {
        if (e.kind === "reads" && link.kind === "predicate")
          visible.push({ ...call, kind: "branch-input", source: e.target, target: link.target });
        if (e.kind === "reads" && link.kind === "call-result")
          visible.push({ ...call, kind: "value-from", source: link.target, target: e.target });
        if (e.kind !== "reads" && link.kind === "call-guard")
          visible.push({ ...call, kind: "guarded-by", source: e.target, target: link.target });
      }
    }
  }
  return visible;
}

export function textHash(text: string) {
  return createHash("sha256")
    .update(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"))
    .digest("hex");
}

export class StateIndex {
  private readonly parts = new Map<string, Section>();
  private readonly slices = new ExecutionIndex();
  private readonly sections = new Map<string, Section>();
  tree = "";
  commit = "";
  add(line: string) {
    if (/^\(state-(?:unit|parts?|ambiguous) /.test(line)) return this.slices.add(line);
    if (line.startsWith("(built-from ")) {
      this.tree = /:tree ([0-9a-f]{32})\b/.exec(line)?.[1] ?? "";
      this.commit = /:commit ([0-9a-f]{40,64})\b/.exec(line)?.[1] ?? "";
      return;
    }
    if (line.startsWith("(state-file ")) {
      const header = /^\(state-file (\S+) ([0-9a-f]{64}) (\d+) (".*")\)$/.exec(line);
      if (!header) return;
      const file: string = JSON.parse(header[4]!);
      const part = { id: header[1]!, file, hash: header[2]!, count: Number(header[3]), edges: [] };
      this.parts.set(file, part);
      this.sections.set(header[1]!, part);
      return;
    }
    const m = endpoint.exec(line);
    if (!m) return;
    const section = this.sections.get(m[1]!);
    if (!section) return;
    const file = section.file;
    const qualify = (encoded: string) => {
      const s: string = JSON.parse(encoded);
      return s ? file + s : "";
    };
    section.edges.push({
      file,
      kind: m[2]!,
      line: Number(m[3]),
      source: qualify(m[4]!),
      target: qualify(m[5]!),
      basis: "static",
    });
  }
  matches(file: string, text: string) {
    if (this.parts.has(file)) return this.relations(file, text) !== undefined;
    return this.slices.matches(textHash(file), textHash(text));
  }
  bind(file: string, chain: Parameters<ExecutionIndex["bind"]>[2]) {
    const s = this.parts.get(file);
    if (s && s.edges.length === s.count) return this.slices.bind(s.id, textHash(file), chain);
  }
  relations(file: string, text?: string): readonly Edge[] | undefined {
    const s = this.parts.get(file);
    if (!s || s.edges.length !== s.count || (text !== undefined && textHash(text) !== s.hash)) return;
    return (s.projected ??= expand(s.edges));
  }
}
