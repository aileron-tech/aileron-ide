// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { mutationIndex, type Mutation } from "./behavior-mutations.ts";
import { inferObservations, type ObservationPlan } from "./behavior-observations.ts";
import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import ts from "typescript";
import { behaviorTree, type GraphPart } from "./behavior-merkle.ts";
import { resolveWingboxBin } from "./env.ts";

type Site = { readonly file: string; readonly line: number };
type Finding = Site & { readonly owner: string; readonly message: string; readonly code: string };
type Relation = Site & {
  readonly source: string;
  readonly target: string;
  readonly kind: string;
  readonly basis: "static";
};
type Fragment = { findings: Finding[]; relations: Relation[]; incomplete: boolean };
type Tree = ReturnType<typeof behaviorTree>;
type Inspection =
  | {
      status: "inspected" | "partial";
      root: string;
      affected: readonly string[];
      removed: readonly string[];
      incomplete: readonly string[];
      findings: readonly Finding[];
      relations: readonly Relation[];
      observations: readonly ObservationPlan[];
      mutations: readonly Mutation[];
    }
  | { status: "unavailable"; reason: string };

function isSite(value: unknown): value is Site {
  return (
    typeof value === "object" &&
    value !== null &&
    "file" in value &&
    typeof value.file === "string" &&
    "line" in value &&
    typeof value.line === "number" &&
    Number.isSafeInteger(value.line) &&
    value.line > 0
  );
}

function isFinding(value: unknown): value is Finding {
  return (
    isSite(value) &&
    "code" in value &&
    typeof value.code === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "owner" in value &&
    typeof value.owner === "string"
  );
}

function isRelation(value: unknown): value is Relation {
  return (
    isSite(value) &&
    "basis" in value &&
    value.basis === "static" &&
    "source" in value &&
    typeof value.source === "string" &&
    "target" in value &&
    typeof value.target === "string" &&
    "kind" in value &&
    typeof value.kind === "string"
  );
}

function decode(raw: unknown, paths: readonly string[]): Map<string, Fragment> | undefined {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("checks" in raw) ||
    !Array.isArray(raw.checks) ||
    raw.checks.length !== 1 ||
    raw.checks[0] !== "behavior" ||
    !("checkedFiles" in raw) ||
    !Array.isArray(raw.checkedFiles) ||
    raw.checkedFiles.length !== paths.length ||
    !("incomplete" in raw) ||
    !Array.isArray(raw.incomplete) ||
    !("findings" in raw) ||
    !Array.isArray(raw.findings) ||
    !("relations" in raw) ||
    !Array.isArray(raw.relations) ||
    !("status" in raw) ||
    raw.status !== (raw.incomplete.length ? "partial" : "inspected")
  )
    return;
  const reported = new Set<unknown>(raw.checkedFiles);
  if (!paths.every((id) => reported.has(id))) return;
  const fragments = new Map<string, Fragment>();
  for (const id of paths) fragments.set(id, { findings: [], relations: [], incomplete: false });
  for (const id of raw.incomplete) {
    if (!fragments.has(id)) return;
    fragments.get(id)!.incomplete = true;
  }
  for (const finding of raw.findings) {
    if (!isFinding(finding) || !fragments.has(finding.file)) return;
    fragments.get(finding.file)!.findings.push(finding);
  }
  for (const edge of raw.relations) {
    if (!isRelation(edge) || !fragments.has(edge.file)) return;
    fragments.get(edge.file)!.relations.push(edge);
  }
  return fragments;
}

export function importCandidates(path: string, text: string): string[][] {
  return ts.preProcessFile(text, true, true).importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith(".")) return [];
    const target = posix.normalize(posix.join(posix.dirname(path), fileName)).replace(/\.jsx?$/, "");
    return [
      /\.(ts|tsx)$/.test(target)
        ? [target]
        : [target + ".ts", target + ".tsx", target + "/index.ts", target + "/index.tsx"],
    ];
  });
}

// Match only evidence in the same buffered snapshot. A shared key is a review hint.
function joinObligations(fragments: ReadonlyMap<string, Fragment>) {
  const edges = new Map<string, Relation[]>();
  const warnings: Finding[] = [];
  const writes = [...fragments.values()]
    .flatMap((f) => f.relations)
    .filter((e) => e.kind === "observe-written");
  const published = [...fragments.values()]
    .flatMap((f) => f.relations)
    .filter((r) => r.kind === "persists" || r.kind === "vetoes");
  for (const [file, fragment] of fragments) {
    const links: Relation[] = [];
    const seen = new Set<string>();
    for (const reader of fragment.relations) {
      if (reader.kind === "observe-consumes") {
        const field = reader.target.split("=")[1];
        for (const writer of writes)
          if (writer.file !== file && field && writer.target.startsWith(field + "="))
            links.push({ ...reader, kind: "requires", target: writer.file });
      }
      if (reader.kind !== "restores" && reader.kind !== "claims-active") continue;
      for (const writer of published) {
        const restore = reader.kind === "restores";
        if (
          restore
            ? writer.kind !== "persists" || !writer.target.startsWith(reader.target + "=")
            : writer.kind !== "vetoes" || reader.target !== writer.target
        )
          continue;
        links.push({ ...reader, kind: "requires", target: writer.file });
        const key = reader.source + "|" + writer.target;
        if (seen.has(key)) continue;
        seen.add(key);
        if (
          fragment.relations.some(
            (r) =>
              r.source === reader.source &&
              r.target === writer.target &&
              r.kind === (restore ? "accepts" : "checks-veto"),
          )
        )
          continue;
        warnings.push({
          file,
          line: reader.line,
          owner: reader.source.split("#").at(-1)!,
          code: restore ? "missing-state" : "independent-veto",
          message: restore
            ? "Persisted state may fall through to default: " + writer.target
            : "Active row has an independent veto record. Verify eligibility at claim.",
        });
      }
    }
    edges.set(file, links);
  }
  return { edges, warnings };
}

// The lifetime is one editing session. Runtime observations never enter this cache.
export function createBehaviorInspector(executable = resolveWingboxBin()) {
  let previous: Tree | undefined;
  let behavior: Tree | undefined;
  let cache = new Map<string, Fragment>();
  return (
    files: ReadonlyMap<string, string>,
    policy: string,
    documents: ReadonlyMap<string, string> = new Map(),
  ): Inspection => {
    if (!executable) return { status: "unavailable", reason: "Wingbox unavailable" };
    const incomplete = new Set<string>();
    const parts: GraphPart[] = [];
    for (const [id, text] of files) {
      const edges = importCandidates(id, text).map((candidates) => {
        const target = candidates.find((p) => files.has(p));
        if (!target) incomplete.add(id);
        return { kind: "imports", target: target ?? candidates[0]! };
      });
      parts.push({ id, text, edges });
    }
    const verifier = JSON.stringify([
      "behavior",
      executable,
      policy,
      [...documents].sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const tree = behaviorTree(parts, verifier, previous);
    const next = new Map(cache);
    for (const path of tree.removed) next.delete(path);
    if (tree.affected.length) {
      try {
        const input = JSON.stringify(
          Object.fromEntries(tree.affected.map((path) => [path, files.get(path)])),
        );
        const result = spawnSync(executable, ["inspect", "--check", "behavior", "--json", "-"], {
          input,
          encoding: "utf8",
          timeout: 15000,
          maxBuffer: 32 * 1024 * 1024,
        });
        if (result.error || result.status !== 0)
          return {
            status: "unavailable",
            reason: result.error?.message ?? "Wingbox behavior inspection failed",
          };
        const updates = decode(JSON.parse(result.stdout), tree.affected);
        if (!updates) return { status: "unavailable", reason: "Wingbox returned an incomplete report" };
        for (const [id, fragment] of updates) next.set(id, fragment);
      } catch (error) {
        return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
      }
    }
    const obligations = joinObligations(next);
    const findings: Finding[] = [...obligations.warnings];
    const relations: Relation[] = [];
    const decorated = parts.map((part) => {
      const fragment = next.get(part.id)!;
      if (fragment.incomplete) incomplete.add(part.id);
      for (const f of fragment.findings) findings.push(f);
      const links = obligations.edges.get(part.id)!;
      for (const edge of fragment.relations) relations.push(edge);
      for (const link of links) relations.push(link);
      const facts = fragment.relations.map((edge) => ({
        kind: edge.kind,
        target: JSON.stringify([edge.source, edge.target]),
      }));
      return { ...part, edges: [...part.edges, ...facts, ...links] };
    });
    behavior = behaviorTree(decorated, verifier, behavior);
    previous = tree;
    cache = next;
    return {
      status: incomplete.size || !files.size ? "partial" : "inspected",
      root: behavior.root,
      affected: behavior.affected,
      removed: behavior.removed,
      incomplete: [...incomplete].sort(),
      findings,
      relations,
      observations: inferObservations(relations, documents),
      mutations: mutationIndex(relations).filter(
        (s) => s.writers.length + s.possible.length + s.via.length > 0,
      ),
    };
  };
}
