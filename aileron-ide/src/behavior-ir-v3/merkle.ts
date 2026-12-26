// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Canonical Semantic Proc Fingerprints & Transitive Merkle Closure for BehaviorIR v3.
 *
 * Enables O(1) unchanged-proc fast-path skipping across large files (eliminating PROD-P1-5
 * tail latency) while remaining line-number-invariant, alpha-normalized for bound locals,
 * and sensitive to transitive callee and module initialState mutations.
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, 100% ASCII.
 */
import { createHash } from "node:crypto";
import {
  v3ModuleKey,
  v3ProcKey,
  type V3Expr,
  type V3Module,
  type V3Node,
  type V3Proc,
  type V3ProcMerkleDigest,
  type V3Program,
} from "./types.ts";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface AlphaContext {
  readonly paramSet: ReadonlySet<string>;
  readonly localMap: Map<string, string>;
}

function bindLocal(name: string, ctx: AlphaContext): string {
  if (ctx.paramSet.has(name) || name === "this" || name === "self") {
    return name;
  }
  const existing = ctx.localMap.get(name);
  if (existing !== undefined) return existing;
  const next = `L${ctx.localMap.size}`;
  ctx.localMap.set(name, next);
  return next;
}

function refLocal(name: string, ctx: AlphaContext): string {
  if (ctx.paramSet.has(name) || name === "this" || name === "self") {
    return name;
  }
  return ctx.localMap.get(name) ?? name;
}

function canonicalizeExpr(expr: V3Expr, ctx: AlphaContext): string {
  switch (expr.op) {
    case "lit":
      return `lit(${JSON.stringify(expr.value)})`;
    case "field":
      return `field(${expr.name})`;
    case "local":
      return `local(${refLocal(expr.name, ctx)})`;
    case "ext_prop":
      return `ext_prop(${expr.path})`;
    case "prop":
      return `prop(${canonicalizeExpr(expr.base, ctx)}.${expr.name}${expr.optional ? "?" : ""})`;
    case "obj": {
      const keys = Object.keys(expr.fields).sort();
      return `obj({${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeExpr(expr.fields[k]!, ctx)}`).join(",")}})`;
    }
    case "arr":
      return `arr([${expr.items.map((item) => canonicalizeExpr(item, ctx)).join(",")}])`;
    case "not":
      return `not(${canonicalizeExpr(expr.arg, ctx)})`;
    case "regex_test":
      return `regex(${JSON.stringify(expr.pattern)},${JSON.stringify(expr.flags)},${canonicalizeExpr(expr.arg, ctx)})`;
    case "subscript":
      return `sub(${canonicalizeExpr(expr.obj, ctx)}[${canonicalizeExpr(expr.key, ctx)}],s=${expr.strict ? 1 : 0},d=${expr.default ? canonicalizeExpr(expr.default, ctx) : ""})`;
    case "str_op":
      return `str_op(${expr.method}${expr.optional ? "?" : ""},${canonicalizeExpr(expr.target, ctx)},[${expr.args.map((a) => canonicalizeExpr(a, ctx)).join(",")}])`;
    case "construct":
      return `new(${expr.callee},[${expr.args.map((a) => canonicalizeExpr(a, ctx)).join(",")}])`;
    case "tagged_template":
      return `tpl(${expr.tag},${JSON.stringify(expr.parts)},[${expr.exprs.map((e) => canonicalizeExpr(e, ctx)).join(",")}])`;
    case "jsx_summary": {
      const keys = Object.keys(expr.props).sort();
      return `jsx(${expr.tag},{${keys.map((k) => `${k}:${canonicalizeExpr(expr.props[k]!, ctx)}`).join(",")}})`;
    }
    case "bin":
      return `bin(${expr.kind},${canonicalizeExpr(expr.left, ctx)},${canonicalizeExpr(expr.right, ctx)})`;
  }
}

function collectReachableOrder(proc: V3Proc): readonly string[] {
  const order: string[] = [];
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (!id || visited.has(id)) return;
    const node = proc.nodes[id];
    if (!node) return;
    visited.add(id);
    order.push(id);
    switch (node.kind) {
      case "assign":
        visit(node.next);
        if (node.loopExit) visit(node.loopExit);
        break;
      case "branch":
        visit(node.trueNext);
        visit(node.falseNext);
        break;
      case "effect_call":
      case "internal_call":
        visit(node.normalNext);
        visit(node.errorNext);
        break;
      case "par_barrier":
        for (const entry of node.branchEntries) visit(entry);
        visit(node.normalNext);
        visit(node.errorNext);
        break;
      case "exit_ok":
      case "exit_error":
        break;
    }
  };

  visit(proc.entry);
  return order;
}

function canonicalizeNode(
  node: V3Node,
  nodeIdMap: ReadonlyMap<string, string>,
  ctx: AlphaContext,
): string {
  const refNode = (id: string): string => nodeIdMap.get(id) ?? `EXT:${id}`;
  switch (node.kind) {
    case "assign": {
      const exprText = canonicalizeExpr(node.expr, ctx);
      const target =
        node.scope === "local" ? bindLocal(node.target, ctx) : node.target;
      const loopPart =
        node.loopVar !== undefined
          ? `,lv=${bindLocal(node.loopVar, ctx)},li=${node.loopIterable ? canonicalizeExpr(node.loopIterable, ctx) : ""},le=${node.loopExit ? refNode(node.loopExit) : ""}`
          : "";
      return `assign(${node.scope},${target},${exprText}${loopPart})->${refNode(node.next)}`;
    }
    case "branch":
      return `branch(${canonicalizeExpr(node.cond, ctx)},cont=${node.isContinueGuard ? 1 : 0})?${refNode(node.trueNext)}:${refNode(node.falseNext)}`;
    case "effect_call": {
      const argsText = node.args.map((a) => canonicalizeExpr(a, ctx)).join(",");
      const recv = refLocal(node.receiver, ctx);
      const res = node.resultLocal ? bindLocal(node.resultLocal, ctx) : "";
      const err = node.errorLocal ? bindLocal(node.errorLocal, ctx) : "";
      return `eff(${recv}.${node.method},b=${node.boundary},m=${node.multiplicity},sh=${node.semanticHint ?? ""},cb=${node.cbParamCount ?? 0},cg=${node.hasCloseGuard ? 1 : 0},[${argsText}],r=${res},e=${err})->${refNode(node.normalNext)}|${refNode(node.errorNext)}`;
    }
    case "internal_call": {
      const argsText = node.args.map((a) => canonicalizeExpr(a, ctx)).join(",");
      const res = node.resultLocal ? bindLocal(node.resultLocal, ctx) : "";
      const err = node.errorLocal ? bindLocal(node.errorLocal, ctx) : "";
      return `icall(${node.proc},m=${node.multiplicity},[${argsText}],r=${res},e=${err})->${refNode(node.normalNext)}|${refNode(node.errorNext)}`;
    }
    case "par_barrier": {
      const res = node.resultLocal ? bindLocal(node.resultLocal, ctx) : "";
      const entries = node.branchEntries.map(refNode).join(",");
      return `par(${node.combinator},[${entries}],r=${res})->${refNode(node.normalNext)}|${refNode(node.errorNext)}`;
    }
    case "exit_ok":
      return `ok(${node.value ? canonicalizeExpr(node.value, ctx) : ""})`;
    case "exit_error":
      return `err(${node.reason ?? ""},${node.payload ? canonicalizeExpr(node.payload, ctx) : ""})`;
  }
}

/**
 * Line-number-free, alpha-normalized canonical semantic fingerprint for a single `V3Proc`.
 */
export function canonicalProcFingerprintV3(proc: V3Proc): string {
  const order = collectReachableOrder(proc);
  const nodeIdMap = new Map<string, string>();
  for (let i = 0; i < order.length; i++) {
    nodeIdMap.set(order[i]!, `N${i}`);
  }
  const ctx: AlphaContext = {
    paramSet: new Set(proc.params),
    localMap: new Map<string, string>(),
  };

  // Pre-bind locals in deterministic reachable order so forward references stabilize
  for (const id of order) {
    const node = proc.nodes[id];
    if (!node) continue;
    if (node.kind === "assign") {
      if (node.scope === "local") bindLocal(node.target, ctx);
      if (node.loopVar) bindLocal(node.loopVar, ctx);
    } else if (node.kind === "effect_call" || node.kind === "internal_call") {
      if (node.resultLocal) bindLocal(node.resultLocal, ctx);
      if (node.errorLocal) bindLocal(node.errorLocal, ctx);
    } else if (node.kind === "par_barrier" && node.resultLocal) {
      bindLocal(node.resultLocal, ctx);
    }
  }

  const lines: string[] = [
    `proc:${proc.name}(${proc.params.join(",")})|async=${proc.isAsync ? 1 : 0}|exp=${proc.isExported ? 1 : 0}`,
  ];
  for (const id of order) {
    const node = proc.nodes[id];
    if (!node) continue;
    lines.push(`${nodeIdMap.get(id)!}:${canonicalizeNode(node, nodeIdMap, ctx)}`);
  }
  return sha256Hex(lines.join("\n"));
}

function initialStateHash(mod: V3Module): string {
  const stateKeys = Object.keys(mod.initialState).sort();
  const fieldTypeKeys = Object.keys(mod.fieldTypes ?? {}).sort();
  const stateStr = stateKeys.map((k) => `${k}=${JSON.stringify(mod.initialState[k])}`).join(",");
  const ftStr = fieldTypeKeys.map((k) => `${k}:${mod.fieldTypes?.[k] ?? ""}`).join(",");
  return sha256Hex(`${mod.language}|${mod.owner}|${stateStr}|${ftStr}`);
}

function countEffects(proc: V3Proc): number {
  let count = 0;
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "effect_call") count += 1;
  }
  return count;
}

export function computeProcMerkle(
  proc: V3Proc,
  mod: V3Module,
  calleeTransitiveHashes: readonly string[] = [],
): V3ProcMerkleDigest {
  const selfHash = canonicalProcFingerprintV3(proc);
  const sortedCallees = [...calleeTransitiveHashes].sort();
  const transitiveHash = sha256Hex(
    `${selfHash}|${initialStateHash(mod)}|${sortedCallees.join(",")}`,
  );
  return {
    selfHash,
    transitiveHash,
    nodeCount: Object.keys(proc.nodes).length,
    effectCount: countEffects(proc),
  };
}

function resolveDirectCalleeKeys(
  program: V3Program,
  mod: V3Module,
  proc: V3Proc,
): readonly string[] {
  const modId = v3ModuleKey(mod);
  const callees = new Set<string>();
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "internal_call") {
      if (Object.hasOwn(mod.procs, node.proc)) {
        callees.add(v3ProcKey(modId, node.proc));
      }
    } else if (node.kind === "effect_call") {
      if (
        (!node.receiver ||
          node.receiver === "this" ||
          node.receiver === "self" ||
          node.receiver === mod.owner) &&
        Object.hasOwn(mod.procs, node.method)
      ) {
        callees.add(v3ProcKey(modId, node.method));
      } else {
        const target = program.resolveCallee(mod, node.receiver, node.method);
        if (target && Object.hasOwn(target.procs, node.method)) {
          callees.add(v3ProcKey(v3ModuleKey(target), node.method));
        }
      }
    }
  }
  return [...callees].sort();
}

export function attachModuleMerkles(mod: V3Module): V3Module {
  const modId = v3ModuleKey(mod);
  const singletonProgram: V3Program = {
    version: "behavior-ir-v3",
    modules: new Map([[modId, mod]]),
    edges: [],
    ports: {},
    types: {},
    resolveCallee: () => null,
  };
  const attached = attachProgramMerkles(singletonProgram);
  return attached.modules.get(modId) ?? mod;
}

/**
 * Attach cycle-safe transitive Merkle digests (`V3ProcMerkleDigest`) to every proc
 * and `moduleMerkleHash` to every module in a `V3Program`.
 */
export function attachProgramMerkles(program: V3Program): V3Program {
  const selfHashByKey = new Map<string, string>();
  const stateHashByMod = new Map<string, string>();
  const adj = new Map<string, readonly string[]>();

  for (const [modId, mod] of program.modules.entries()) {
    stateHashByMod.set(modId, initialStateHash(mod));
    for (const [procName, proc] of Object.entries(mod.procs)) {
      const pk = v3ProcKey(modId, procName);
      selfHashByKey.set(pk, canonicalProcFingerprintV3(proc));
      adj.set(pk, resolveDirectCalleeKeys(program, mod, proc));
    }
  }

  const transitiveCache = new Map<string, string>();

  const computeTransitive = (pk: string, stack: ReadonlySet<string>): string => {
    const cached = transitiveCache.get(pk);
    if (cached !== undefined) return cached;
    const selfHash = selfHashByKey.get(pk) ?? "";
    const lastSep = pk.lastIndexOf("::");
    const modId = lastSep > 0 ? pk.slice(0, lastSep) : pk;
    const modStateHash = stateHashByMod.get(modId) ?? "";
    const nextStack = new Set(stack);
    nextStack.add(pk);

    const calleeHashes: string[] = [];
    let hasCycle = false;
    for (const callee of adj.get(pk) ?? []) {
      if (nextStack.has(callee)) {
        hasCycle = true;
        calleeHashes.push(`SCC:${callee}:${selfHashByKey.get(callee) ?? ""}`);
      } else {
        calleeHashes.push(computeTransitive(callee, nextStack));
      }
    }
    calleeHashes.sort();
    const digest = sha256Hex(`${selfHash}|${modStateHash}|${calleeHashes.join(",")}`);
    if (!hasCycle) {
      transitiveCache.set(pk, digest);
    }
    return digest;
  };

  const nextModules = new Map<string, V3Module>();
  for (const [modId, mod] of program.modules.entries()) {
    const nextProcs: Record<string, V3Proc> = {};
    const procDigestLines: string[] = [];
    for (const procName of Object.keys(mod.procs).sort()) {
      const proc = mod.procs[procName]!;
      const pk = v3ProcKey(modId, procName);
      const selfHash = selfHashByKey.get(pk) ?? canonicalProcFingerprintV3(proc);
      const transitiveHash = computeTransitive(pk, new Set<string>());
      const merkle: V3ProcMerkleDigest = {
        selfHash,
        transitiveHash,
        nodeCount: Object.keys(proc.nodes).length,
        effectCount: countEffects(proc),
      };
      nextProcs[procName] = { ...proc, merkle };
      procDigestLines.push(`${procName}:${transitiveHash}`);
    }
    const moduleMerkleHash = sha256Hex(
      `${stateHashByMod.get(modId) ?? ""}|${procDigestLines.join("|")}`,
    );
    nextModules.set(modId, {
      ...mod,
      procs: nextProcs,
      moduleMerkleHash,
    });
  }

  return {
    ...program,
    modules: nextModules,
    resolveCallee: (caller, receiver, method) => {
      const hit = program.resolveCallee(caller, receiver, method);
      if (!hit) return null;
      return nextModules.get(v3ModuleKey(hit)) ?? hit;
    },
  };
}

export interface ChangedProcEntry {
  readonly modId: string;
  readonly procName: string;
  readonly procKey: string;
  readonly beforeMerkle: string;
  readonly afterMerkle: string;
}

export interface ChangedProcPartition {
  readonly unchanged: readonly ChangedProcEntry[];
  readonly changed: readonly ChangedProcEntry[];
  readonly added: readonly ChangedProcEntry[];
  readonly removed: readonly ChangedProcEntry[];
}

/**
 * O(1) per-proc Merkle partition between `beforeProgram` and `afterProgram`.
 */
export function partitionChangedProcs(
  beforeProgram: V3Program,
  afterProgram: V3Program,
  scopeModIds?: ReadonlySet<string>,
): ChangedProcPartition {
  const unchanged: ChangedProcEntry[] = [];
  const changed: ChangedProcEntry[] = [];
  const added: ChangedProcEntry[] = [];
  const removed: ChangedProcEntry[] = [];

  const allModIds = Array.from(
    new Set([...beforeProgram.modules.keys(), ...afterProgram.modules.keys()]),
  ).sort();

  for (const modId of allModIds) {
    if (scopeModIds && !scopeModIds.has(modId)) continue;
    const bMod = beforeProgram.modules.get(modId);
    const aMod = afterProgram.modules.get(modId);
    const procNames = Array.from(
      new Set([
        ...Object.keys(bMod?.procs ?? {}),
        ...Object.keys(aMod?.procs ?? {}),
      ]),
    ).sort();

    for (const procName of procNames) {
      const bp = bMod?.procs[procName];
      const ap = aMod?.procs[procName];
      const procKey = v3ProcKey(modId, procName);
      const bHash = bp?.merkle?.transitiveHash ?? (bp ? canonicalProcFingerprintV3(bp) : "");
      const aHash = ap?.merkle?.transitiveHash ?? (ap ? canonicalProcFingerprintV3(ap) : "");

      if (bp && ap) {
        if (bHash === aHash) {
          unchanged.push({ modId, procName, procKey, beforeMerkle: bHash, afterMerkle: aHash });
        } else {
          changed.push({ modId, procName, procKey, beforeMerkle: bHash, afterMerkle: aHash });
        }
      } else if (!bp && ap) {
        added.push({ modId, procName, procKey, beforeMerkle: "", afterMerkle: aHash });
      } else if (bp && !ap) {
        removed.push({ modId, procName, procKey, beforeMerkle: bHash, afterMerkle: "" });
      }
    }
  }

  return { unchanged, changed, added, removed };
}
