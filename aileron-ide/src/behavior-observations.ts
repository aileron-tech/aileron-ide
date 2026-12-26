// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { stateSequences } from "./behavior-branches.ts";
// Static hypotheses are inputs to a probe, never execution verdicts.
type Edge = {
  readonly kind: string;
  readonly file: string;
  readonly source: string;
  readonly target: string;
  readonly line: number;
};
type Requirement = {
  file: string;
  line: number;
  rule: "case-sensitive" | "equal" | "copy" | "required" | "before" | "after";
};
const actions = {
  chain: "run downstream methods with and without the first state change",
  receiver: "vary the hidden field and compare two separate receivers",
  identity: "vary one operand and observe mutations to the current object",
  reread: "change the selected record across identical reads and observe the effect target",
  replacement: "fail each subsequent boundary and observe the surviving record",
  callback: "withhold completion and inject disconnect, then inspect settlement",
  grant: "compare requested items with full, missing and refused acknowledgements",
  conflict: "return zero matches and inspect the next write predicate",
  restore: "replay the written value through the reader and its default branch",
  connection: "invert cached and transport flags and compare the reported state",
  transaction: "separate rollback from loss of commit acknowledgement and reread the same operation",
  owner: "replace the owner before the external effect and observe the recipient",
  veto: "overlap requests on the same route and observe exclusion while a write is pending",
  key: "compare storage identity with in-memory key equality before ordering writers",
  timer: "fire during a pending operation and after completion, checking the next wake-up",
} as const;
type Kind = keyof typeof actions;
export type ObservationPlan = {
  readonly file: string;
  readonly owner: string;
  readonly line: number;
  readonly anchor: string;
  readonly kind: Kind;
  readonly subject: string;
  readonly intervention: string;
  readonly sequence?: readonly string[];
  readonly path?: readonly Edge[];
  readonly requirements: readonly Requirement[];
};
function rules(documents: ReadonlyMap<string, string>) {
  const result = new Map<string, Requirement[]>();
  for (const [file, text] of documents) {
    let fenced = false;
    for (const [i, s] of text.split(/\r?\n/).entries()) {
      if (/^\s*(?:\x60{3}|~~~)/.test(s)) {
        fenced = !fenced;
        continue;
      }
      if (fenced || !/\b(?:must|shall|required)\b/i.test(s) || /\b(?:not|never|unless)\b/i.test(s)) continue;
      const rule = /\bcase[- ]sensitive\b/i.test(s)
        ? "case-sensitive"
        : /\b(match|equal|same|echo|echoed)\b/i.test(s)
          ? "equal"
          : /\b(copy|verbatim)\b/i.test(s)
            ? "copy"
            : /\bbefore\b/i.test(s)
              ? "before"
              : /\bafter\b/i.test(s)
                ? "after"
                : "required";
      for (const name of new Set(s.match(/[a-zA-Z_$][\w$]*/g) ?? [])) {
        if (name.length < 3 || /^(the|this|must|shall|for|and|from|with|not|required|all)$/i.test(name))
          continue;
        const entries = result.get(name) ?? [];
        entries.push({ file, line: i + 1, rule });
        result.set(name, entries);
      }
    }
  }
  return result;
}

export function inferObservations(edges: readonly Edge[], documents: ReadonlyMap<string, string>) {
  const facts = edges.filter((e) => e.kind.startsWith("observe-"));
  const clauses = rules(documents);
  const plans = new Map<string, ObservationPlan>();
  const owner = (e: Edge) => e.source.slice(e.source.lastIndexOf("#") + 1);
  function add(edge: Edge, kind: Kind, subject: string, origin?: Edge) {
    const key = JSON.stringify([edge.source, kind, subject]);
    if (plans.has(key)) return;
    const requirements = clauses.get(subject) ?? [];
    plans.set(key, {
      file: edge.file,
      owner: owner(edge),
      line: edge.line,
      anchor: edge.source,
      kind,
      subject,
      requirements,
      intervention: actions[kind] + (origin ? " (" + origin.file + ":" + origin.line + ")" : ""),
    });
  }
  for (const edge of facts) {
    const kind = edge.kind.slice("observe-".length);
    if (Object.hasOwn(actions, kind)) add(edge, kind as Kind, edge.target);
    if (kind === "switch") {
      for (const consumer of facts) {
        if (consumer.kind !== "observe-consumes" || consumer.file !== edge.file) continue;
        const [name, path] = consumer.target.split("=");
        if (name !== owner(edge) || !path) continue;
        for (const writer of facts) {
          if (writer.kind !== "observe-written" || !writer.target.startsWith(path + "=")) continue;
          const value = writer.target.slice(path.length + 1);
          if (
            !facts.some(
              (f) => f.source === edge.source && f.kind === "observe-recognized" && f.target === value,
            )
          )
            add(edge, "restore", value, writer);
        }
      }
    }
    if (kind === "returns") {
      const flags = facts.filter(
        (f) => f.file === edge.file && f.kind === "observe-flag" && f.target === edge.target,
      );
      for (const flag of flags)
        for (const e of facts) {
          if (e.source !== flag.source || e.kind !== "observe-listener") continue;
          const [receiver, event] = e.target.split("=");
          if (event === "connect" && receiver) add(edge, "connection", edge.target + "=" + receiver, flag);
        }
    }
  }
  const guards = new Map<string, Set<string>>();
  for (const e of edges)
    if (e.kind === "guarded-by" && e.source.includes("::this.") && e.target.includes("::this.")) {
      const inputs = guards.get(e.source) ?? new Set<string>();
      inputs.add(e.target);
      guards.set(e.source, inputs);
    }
  for (const e of edges)
    if (e.kind === "mutates-via") {
      for (const input of guards.get(e.target) ?? []) {
        const field = input.split("::this.")[1],
          written = e.target.split("::this.")[1];
        if (field && written && field !== written && !field.includes(".") && !written.includes("."))
          add(e, "receiver", field + "=" + written);
      }
    }
  for (const { entry, target, names, path, cell } of stateSequences(edges)) {
    const key = JSON.stringify([entry.source, cell, target, names]);
    plans.set(key, {
      file: entry.file,
      line: entry.line,
      owner: owner(entry),
      anchor: entry.source,
      kind: "chain",
      subject: target,
      intervention: actions.chain,
      sequence: names,
      path: [entry, ...path],
      requirements: clauses.get(cell.split(".").at(-1)!) ?? [],
    });
  }
  return [...plans.values()];
}
