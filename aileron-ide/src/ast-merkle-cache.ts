// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Single-pass per-revision TypeScript AST Merkle cache and instrumentation utilities.
 * Parses each unique TypeScript source revision once with ts.createSourceFile,
 * extracting function/class/enum units and top-level constant/enum/static-initializer
 * digests from the same AST. Integrates directly with CasStore and behavior-merkle.ts. */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import {
  behaviorTree,
  executionRoot,
  type GraphPart,
} from "./behavior-merkle.ts";

export type AstUnitKind = "function" | "method" | "const-fn" | "class" | "enum";

export interface AstFunctionUnit {
  readonly name: string;
  readonly kind: AstUnitKind;
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
  readonly bodyHash: string;
  readonly calls: readonly string[];
}

export interface AstBranchSite {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly expr: string;
  readonly enclosingFn: string;
}

export interface RevisionAstSnapshot {
  readonly revKey: string;
  readonly contentHash: string;
  readonly units: readonly AstFunctionUnit[];
  readonly unitsByName: ReadonlyMap<string, AstFunctionUnit>;
  readonly topLevelConstHash: string;
  readonly enumHashes: ReadonlyMap<string, string>;
  readonly staticInitHash: string;
  readonly parseMs: number;
}

export interface CasTextStore {
  put(content: Uint8Array | string): string;
  getText(
    hash: string,
  ):
    | { readonly tag: "Some"; readonly value: string }
    | { readonly tag: "None" };
}

export interface AstMerkleCacheOptions {
  readonly maxEntries?: number;
}

export interface InstrumentedSourceResult {
  readonly code: string;
  readonly sites: readonly AstBranchSite[];
  readonly units: readonly AstFunctionUnit[];
}

const sha256Full = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const sha256Hex16 = (text: string): string => sha256Full(text).slice(0, 16);

export function normalizeForSemanticHash(text: string): string {
  return text
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function collectCallsInNode(node: ts.Node): readonly string[] {
  const names = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) {
        names.add(n.expression.text);
      } else if (ts.isPropertyAccessExpression(n.expression)) {
        names.add(n.expression.name.text);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return [...names].sort();
}

function hasFunctionInitializer(node: ts.Node): boolean {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && hasFunctionInitializer(child)) found = true;
  });
  return found;
}

function hasModifier(
  node: ts.HasModifiers,
  kind: ts.SyntaxKind,
): boolean {
  const mods = ts.getModifiers(node);
  if (!mods) return false;
  return mods.some((m) => m.kind === kind);
}

/**
 * Parses a single TypeScript source revision in one ts.createSourceFile pass,
 * extracting function/method/class/enum units and hashing top-level constants,
 * enum declarations, static class initializers, and top-level module initializer expressions.
 */
export function parseRevisionAst(
  revKey: string,
  source: string,
): RevisionAstSnapshot {
  const t0 = performance.now();
  const sf = ts.createSourceFile(
    "input.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );

  const units: AstFunctionUnit[] = [];
  const enumHashes = new Map<string, string>();
  const topLevelConstChunks: string[] = [];
  const staticInitChunks: string[] = [];

  const addUnit = (
    name: string,
    kind: AstUnitKind,
    node: ts.Node,
  ): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(start).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(end).line + 1;
    const text = source.slice(start, end);
    const bodyHash = sha256Full(normalizeForSemanticHash(text));
    units.push({
      name,
      kind,
      start,
      end,
      startLine,
      endLine,
      text,
      bodyHash,
      calls: collectCallsInNode(node),
    });
    if (kind === "enum") {
      enumHashes.set(name, bodyHash);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      addUnit(node.name.text, "function", node);
    } else if (ts.isEnumDeclaration(node)) {
      addUnit(node.name.text, "enum", node);
      return;
    } else if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      addUnit(className, "class", node);
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const methodName = member.name.getText(sf);
          addUnit(`${className}.${methodName}`, "method", member);
        } else if (
          ts.isPropertyDeclaration(member) &&
          hasModifier(member, ts.SyntaxKind.StaticKeyword)
        ) {
          staticInitChunks.push(
            `${className}.static:${normalizeForSemanticHash(member.getText(sf))}`,
          );
        } else if (ts.isClassStaticBlockDeclaration(member)) {
          staticInitChunks.push(
            `${className}.staticBlock:${normalizeForSemanticHash(member.getText(sf))}`,
          );
        }
      }
      return;
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          hasFunctionInitializer(decl.initializer)
        ) {
          addUnit(decl.name.text, "const-fn", node);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const isFn = stmt.declarationList.declarations.some(
        (d) =>
          d.initializer !== undefined &&
          (ts.isArrowFunction(d.initializer) ||
            ts.isFunctionExpression(d.initializer)),
      );
      if (!isFn) {
        topLevelConstChunks.push(
          `var:${normalizeForSemanticHash(stmt.getText(sf))}`,
        );
      }
    } else if (ts.isEnumDeclaration(stmt)) {
      topLevelConstChunks.push(
        `enum:${normalizeForSemanticHash(stmt.getText(sf))}`,
      );
    } else if (ts.isExpressionStatement(stmt)) {
      staticInitChunks.push(
        `moduleInit:${normalizeForSemanticHash(stmt.getText(sf))}`,
      );
    }
  }

  const staticInitHash = sha256Hex16(JSON.stringify(staticInitChunks));
  const topLevelConstHash = sha256Hex16(
    JSON.stringify({
      topLevelConsts: topLevelConstChunks,
      staticInits: staticInitChunks,
    }),
  );

  const unitsByName = new Map<string, AstFunctionUnit>(
    units.map((u) => [u.name, u]),
  );
  const parseMs = performance.now() - t0;

  return {
    revKey,
    contentHash: sha256Full(source),
    units,
    unitsByName,
    topLevelConstHash,
    enumHashes,
    staticInitHash,
    parseMs,
  };
}

/**
 * Single-pass per-revision AST Merkle cache with optional bounded LRU eviction
 * and explicit invalidation helpers. Guarantees at most one AST parse per cached revision.
 */
export class AstMerkleCache {
  private readonly cache = new Map<string, RevisionAstSnapshot>();
  private readonly maxEntries: number;
  private parseCountValue = 0;
  private cacheHitCountValue = 0;

  constructor(options: AstMerkleCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 4096);
  }

  getOrParse(revKey: string, source: string): RevisionAstSnapshot {
    const existing = this.cache.get(revKey);
    if (existing !== undefined) {
      // Refresh LRU insertion order
      this.cache.delete(revKey);
      this.cache.set(revKey, existing);
      this.cacheHitCountValue++;
      return existing;
    }
    this.parseCountValue++;
    const snapshot = parseRevisionAst(revKey, source);
    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(revKey, snapshot);
    return snapshot;
  }

  getOrParseFromCas(
    store: CasTextStore,
    fileKey: string,
    blobHash: string,
  ): RevisionAstSnapshot | undefined {
    const revKey = `${fileKey}:${blobHash}`;
    const existing = this.cache.get(revKey);
    if (existing !== undefined) {
      this.cache.delete(revKey);
      this.cache.set(revKey, existing);
      this.cacheHitCountValue++;
      return existing;
    }
    const textOpt = store.getText(blobHash);
    if (textOpt.tag !== "Some") return undefined;
    return this.getOrParse(revKey, textOpt.value);
  }

  putSourceAndParse(
    store: CasTextStore,
    fileKey: string,
    source: string,
  ): { readonly blobHash: string; readonly snapshot: RevisionAstSnapshot } {
    const blobHash = store.put(source);
    const revKey = `${fileKey}:${blobHash}`;
    const snapshot = this.getOrParse(revKey, source);
    return { blobHash, snapshot };
  }

  has(revKey: string): boolean {
    return this.cache.has(revKey);
  }

  invalidate(revKey: string): boolean {
    return this.cache.delete(revKey);
  }

  invalidatePrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.cache.clear();
  }

  get parseCount(): number {
    return this.parseCountValue;
  }

  get cacheHitCount(): number {
    return this.cacheHitCountValue;
  }

  get uniqueRevisions(): number {
    return this.cache.size;
  }
}

function expandTransitiveReachableUnits(
  snapshot: RevisionAstSnapshot,
  executedFunctions: readonly string[],
): readonly string[] {
  const initial =
    executedFunctions.length > 0
      ? executedFunctions
      : [...snapshot.unitsByName.keys()];
  const seen = new Set<string>(initial);
  const methodSuffixIndex = new Map<string, string[]>();
  for (const name of snapshot.unitsByName.keys()) {
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx > 0) {
      const suffix = name.slice(dotIdx + 1);
      const list = methodSuffixIndex.get(suffix) ?? [];
      list.push(name);
      methodSuffixIndex.set(suffix, list);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of [...seen]) {
      const unit = snapshot.unitsByName.get(fn);
      if (!unit) continue;
      for (const callee of unit.calls) {
        if (snapshot.unitsByName.has(callee) && !seen.has(callee)) {
          seen.add(callee);
          changed = true;
        }
        const suffixMatches = methodSuffixIndex.get(callee);
        if (suffixMatches) {
          for (const matched of suffixMatches) {
            if (!seen.has(matched)) {
              seen.add(matched);
              changed = true;
            }
          }
        }
      }
    }
  }
  return [...seen].sort();
}

/**
 * Computes a deterministic per-test Merkle slice root from a cached RevisionAstSnapshot
 * without re-parsing the AST. Includes top-level constants, enums, and static initializers.
 */
export function computePerTestSliceRoot(
  snapshot: RevisionAstSnapshot,
  executedFunctions: readonly string[],
): string {
  const reachable = expandTransitiveReachableUnits(snapshot, executedFunctions);
  const parts = reachable.map(
    (name) => `${name}:${snapshot.unitsByName.get(name)?.bodyHash ?? "missing"}`,
  );
  return sha256Hex16(`${snapshot.topLevelConstHash}|${parts.join(",")}`);
}

/**
 * Converts a RevisionAstSnapshot into GraphPart nodes for behavior-merkle.ts.
 */
export function toBehaviorGraphParts(
  snapshot: RevisionAstSnapshot,
  fileKey: string,
): readonly GraphPart[] {
  const topLevelId = `${fileKey}::__topLevel__`;
  const parts: GraphPart[] = [
    {
      id: topLevelId,
      text: `${snapshot.topLevelConstHash}:${snapshot.staticInitHash}`,
      edges: [],
    },
  ];

  for (const unit of snapshot.units) {
    const edges: { readonly kind: string; readonly target: string }[] = [
      { kind: "top-level", target: topLevelId },
    ];
    for (const callee of unit.calls) {
      if (snapshot.unitsByName.has(callee)) {
        edges.push({ kind: "calls", target: `${fileKey}::${callee}` });
      }
    }
    parts.push({
      id: `${fileKey}::${unit.name}`,
      text: unit.bodyHash,
      edges,
    });
  }

  return parts;
}

/**
 * Computes a static behavior Merkle tree using behavior-merkle.ts directly from a RevisionAstSnapshot.
 */
export function computeBehaviorMerkleTree(
  snapshot: RevisionAstSnapshot,
  fileKey: string,
  verifier: string,
  previous?: ReturnType<typeof behaviorTree>,
): ReturnType<typeof behaviorTree> {
  const parts = toBehaviorGraphParts(snapshot, fileKey);
  return behaviorTree(parts, verifier, previous);
}

/**
 * Computes a behavior-merkle.ts executionRoot over the transitive slice of executed functions.
 */
export function computeExecutionSliceRoot(
  snapshot: RevisionAstSnapshot,
  fileKey: string,
  executedFunctions: readonly string[],
): string {
  const reachable = expandTransitiveReachableUnits(snapshot, executedFunctions);
  const leaves = new Map<string, readonly string[]>();
  leaves.set("__topLevel__", [snapshot.topLevelConstHash, snapshot.staticInitHash]);
  for (const name of reachable) {
    const unit = snapshot.unitsByName.get(name);
    leaves.set(name, [unit?.bodyHash ?? "missing"]);
  }
  return executionRoot(fileKey, reachable, leaves);
}

/**
 * Single-pass TypeScript source instrumentation inserting __capture(siteId, expr)
 * around branch conditions and __enter(fnName) at function/method body entry.
 */
export function instrumentTypeScriptSource(
  source: string,
): InstrumentedSourceResult {
  const sf = ts.createSourceFile(
    "input.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const sites: AstBranchSite[] = [];
  const units: AstFunctionUnit[] = [];
  interface TextEdit {
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }
  const edits: TextEdit[] = [];
  let nextSiteId = 1;

  const addUnit = (name: string, kind: AstUnitKind, node: ts.Node): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const text = source.slice(start, end);
    units.push({
      name,
      kind,
      start,
      end,
      startLine: sf.getLineAndCharacterOfPosition(start).line + 1,
      endLine: sf.getLineAndCharacterOfPosition(end).line + 1,
      text,
      bodyHash: sha256Full(normalizeForSemanticHash(text)),
      calls: collectCallsInNode(node),
    });
  };

  const visit = (node: ts.Node, currentFn: string): void => {
    let fn = currentFn;
    if (ts.isFunctionDeclaration(node) && node.name) {
      fn = node.name.text;
      addUnit(fn, "function", node);
      if (node.body) {
        const bracePos = node.body.getStart(sf) + 1;
        edits.push({
          start: bracePos,
          end: bracePos,
          replacement: `__enter(${JSON.stringify(fn)});`,
        });
      }
    } else if (ts.isMethodDeclaration(node) && node.name) {
      const parentClass =
        ts.isClassDeclaration(node.parent) && node.parent.name
          ? `${node.parent.name.text}.`
          : "";
      fn = `${parentClass}${node.name.getText(sf)}`;
      addUnit(fn, "method", node);
      if (node.body) {
        const bracePos = node.body.getStart(sf) + 1;
        edits.push({
          start: bracePos,
          end: bracePos,
          replacement: `__enter(${JSON.stringify(fn)});`,
        });
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      addUnit(node.name.text, "class", node);
    } else if (ts.isEnumDeclaration(node)) {
      addUnit(node.name.text, "enum", node);
      return;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      fn = node.name.text;
      if (ts.isBlock(node.initializer.body)) {
        const bracePos = node.initializer.body.getStart(sf) + 1;
        edits.push({
          start: bracePos,
          end: bracePos,
          replacement: `__enter(${JSON.stringify(fn)});`,
        });
      }
    }

    const cond = ts.isIfStatement(node)
      ? node.expression
      : ts.isConditionalExpression(node)
        ? node.condition
        : ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "test"
          ? node
          : undefined;

    if (cond) {
      const start = cond.getStart(sf);
      const end = cond.getEnd();
      if (!sites.some((s) => s.start < end && start < s.end)) {
        const id = nextSiteId++;
        const expr = source.slice(start, end);
        sites.push({
          id,
          start,
          end,
          line: sf.getLineAndCharacterOfPosition(start).line + 1,
          expr,
          enclosingFn: fn,
        });
        edits.push({
          start,
          end,
          replacement: `__capture(${id},(${expr}))`,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, fn));
  };

  visit(sf, "<module>");

  // Filter out __enter edits that collide with any expression replacement span
  const filteredEdits = edits.filter((e) => {
    if (e.start !== e.end) return true;
    return !edits.some(
      (other) => other.start !== other.end && other.start <= e.start && e.end <= other.end,
    );
  });
  filteredEdits.sort((a, b) => b.start - a.start || b.end - a.end);

  let instrumented = source;
  for (const e of filteredEdits) {
    instrumented =
      instrumented.slice(0, e.start) + e.replacement + instrumented.slice(e.end);
  }

  return {
    code: instrumented,
    sites,
    units,
  };
}
