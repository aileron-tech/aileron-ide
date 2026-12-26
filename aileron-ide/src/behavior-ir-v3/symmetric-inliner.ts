// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Joint Symmetric Helper Inliner, Complete V3Expr Evaluator, and Loop-Continue
 * Accumulator Symbolic Unroller for BehaviorIR v3.
 *
 * Solves:
 *   1. `llama_index@ce1c7bce3c` asymmetric inlining FP via `shouldInlinePair(before, after)`
 *      (`eligible(before) && eligible(after)`; asymmetric pairs collapse BOTH sides to
 *      canonical `call_twin(owner.method, normalizedArgs)`).
 *   2. Explicit one-sided opaque `call_twin` boundary (verifier amendment #4).
 *   3. `redmine-cli@01d4e6b11c` loop `continue` + accumulator semantic diff via
 *      2-iteration symbolic polarity unrolling (`skip` / `keep`).
 *   4. Direct evaluation of `V3Expr` nodes (`optional`, `construct`, `tagged_template`,
 *      `jsx_summary`) without collapsing them to `lit(null)`.
 *
 * Strictly pure, ZERO `any`, ZERO `try/catch`, 100% ASCII.
 */
import {
  classifyFileIoEquivalence,
  normalizeEnoentStatPattern,
} from "./equivalence.ts";
import {
  serializeV3Value,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  v3ModuleKey,
  v3ProcKey,
  type V3Expr,
  type V3Module,
  type V3Node,
  type V3Proc,
  type V3Program,
  type V3Value,
} from "./types.ts";

export type V3ValueEnv = Readonly<Record<string, V3Value>>;

export interface V3ExprEvalResult {
  readonly value: V3Value;
  readonly error?: string;
}

export interface InlinerOptions {
  readonly maxInlineDepth?: number;
  readonly maxInlineSteps?: number;
  readonly allowCrossModule?: boolean;
  readonly strictNoSymbolicBranch?: boolean;
}

export interface ResolvedV3Callee {
  readonly mod: V3Module;
  readonly proc: V3Proc;
  readonly key: string;
}

export interface CalleeEligibility {
  readonly eligible: boolean;
  readonly reason: string;
  readonly canonicalIoCount: number;
  readonly callTwinCount: number;
  readonly hasSymbolicBranch: boolean;
  readonly nodeCount: number;
}

export interface PairInlineDecision {
  readonly inline: boolean;
  readonly asymmetricPrevented: boolean;
  readonly reason: string;
  readonly beforeEligibility?: CalleeEligibility;
  readonly afterEligibility?: CalleeEligibility;
}

export interface SymmetricInlinePairResult {
  readonly beforeProc: V3Proc;
  readonly afterProc: V3Proc;
  readonly symmetricInlinesApplied: number;
  readonly asymmetricInlinesPrevented: number;
  readonly collapsedCalleeKeys: readonly string[];
}

const CANONICAL_IO_METHODS = new Set<string>([
  "query",
  "select",
  "findunique",
  "findfirst",
  "findmany",
  "insert",
  "update",
  "upsert",
  "delete",
  "deletemany",
  "save",
  "create",
  "exec",
  "execute",
  "readfile",
  "readfilesync",
  "writefile",
  "writefilesync",
  "readtext",
  "readjson",
  "readbytes",
  "writejson",
  "writetext",
  "writestream",
  "exists",
  "existssync",
  "stat",
  "statsync",
  "unlink",
  "remove",
  "truncate",
  "fetch",
  "get",
  "post",
  "put",
  "patch",
  "publish",
  "emit",
  "enqueue",
  "sleep",
  "delay",
]);

const CANONICAL_IO_RECEIVERS = new Set<string>([
  "db",
  "prisma",
  "sql",
  "knex",
  "pool",
  "fs",
  "fsp",
  "filesystem",
  "bun",
  "http",
  "https",
  "axios",
  "bus",
  "broker",
  "queue",
  "clock",
  "os",
]);

function isCanonicalIoCall(node: Extract<V3Node, { readonly kind: "effect_call" }>, mod: V3Module, proc: V3Proc): boolean {
  if (
    node.semanticHint === "db_read" ||
    node.semanticHint === "db_write" ||
    node.semanticHint === "db_delete" ||
    node.semanticHint === "fs_read" ||
    node.semanticHint === "fs_write" ||
    node.semanticHint === "fs_delete" ||
    node.semanticHint === "http_call" ||
    node.semanticHint === "mq_publish" ||
    node.semanticHint === "mq_subscribe" ||
    node.semanticHint === "sleep" ||
    node.semanticHint === "clock"
  ) {
    return true;
  }
  const ioRes = classifyFileIoEquivalence(node, [], {
    module: mod,
    proc,
    fileHandles: new Map(),
  });
  if (ioRes.kind === "canonical" || ioRes.kind === "handle") {
    return true;
  }
  const recvRoot = (node.receiver.replace(/^(?:this|self)\./, "").split(".")[0] ?? "").toLowerCase();
  return CANONICAL_IO_RECEIVERS.has(recvRoot) && CANONICAL_IO_METHODS.has(node.method.toLowerCase());
}

/**
 * Resolve an internal or same-file/cross-module helper callee in a `V3Program`.
 */
export function resolveV3Callee(
  program: V3Program,
  callerMod: V3Module,
  receiver: string,
  method: string,
  allowCrossModule = true,
): ResolvedV3Callee | null {
  if (!method) return null;
  if (!receiver || receiver === "this" || receiver === "self" || receiver === callerMod.owner) {
    if (Object.hasOwn(callerMod.procs, method)) {
      return {
        mod: callerMod,
        proc: callerMod.procs[method]!,
        key: v3ProcKey(v3ModuleKey(callerMod), method),
      };
    }
    const fileMod = program.modules.get(`${callerMod.file}::<module>`);
    if (fileMod && fileMod !== callerMod && Object.hasOwn(fileMod.procs, method)) {
      return {
        mod: fileMod,
        proc: fileMod.procs[method]!,
        key: v3ProcKey(v3ModuleKey(fileMod), method),
      };
    }
  } else {
    const sameFileOwner = program.modules.get(`${callerMod.file}::${receiver}`);
    if (sameFileOwner && Object.hasOwn(sameFileOwner.procs, method)) {
      return {
        mod: sameFileOwner,
        proc: sameFileOwner.procs[method]!,
        key: v3ProcKey(v3ModuleKey(sameFileOwner), method),
      };
    }
  }
  if (allowCrossModule) {
    const linked = program.resolveCallee(callerMod, receiver, method);
    if (linked && Object.hasOwn(linked.procs, method)) {
      return {
        mod: linked,
        proc: linked.procs[method]!,
        key: v3ProcKey(v3ModuleKey(linked), method),
      };
    }
  }
  return null;
}

/**
 * Evaluate single-side inlining eligibility of a helper procedure `proc`.
 */
export function checkCalleeEligibility(
  callee: ResolvedV3Callee,
  program: V3Program,
  callStack: ReadonlySet<string> = new Set<string>(),
  options: InlinerOptions = {},
): CalleeEligibility {
  const maxSteps = options.maxInlineSteps ?? 48;
  const nodeCount = Object.keys(callee.proc.nodes).length;

  if (callStack.has(callee.key)) {
    return {
      eligible: false,
      reason: "recursive-callee",
      canonicalIoCount: 0,
      callTwinCount: 0,
      hasSymbolicBranch: false,
      nodeCount,
    };
  }

  if (nodeCount === 0 || nodeCount > maxSteps) {
    return {
      eligible: false,
      reason: nodeCount === 0 ? "empty-callee" : "exceeds-step-budget",
      canonicalIoCount: 0,
      callTwinCount: 0,
      hasSymbolicBranch: false,
      nodeCount,
    };
  }

  let canonicalIoCount = 0;
  let callTwinCount = 0;
  let hasSymbolicBranch = false;
  let hasLoop = false;

  const visited = new Set<string>();
  const stack: string[] = [callee.proc.entry];
  let steps = 0;

  while (stack.length > 0 && steps <= maxSteps) {
    const id = stack.pop()!;
    if (!id) continue;
    if (visited.has(id)) {
      hasLoop = true;
      continue;
    }
    visited.add(id);
    steps += 1;
    const node = callee.proc.nodes[id];
    if (!node) continue;

    switch (node.kind) {
      case "assign":
        if (node.loopVar !== undefined) hasLoop = true;
        stack.push(node.next);
        if (node.loopExit) stack.push(node.loopExit);
        break;
      case "branch":
        hasSymbolicBranch = true;
        stack.push(node.trueNext, node.falseNext);
        break;
      case "effect_call": {
        if (isCanonicalIoCall(node, callee.mod, callee.proc)) {
          canonicalIoCount += 1;
        } else {
          const nested = resolveV3Callee(
            program,
            callee.mod,
            node.receiver,
            node.method,
            options.allowCrossModule ?? true,
          );
          if (!nested) {
            callTwinCount += 1;
          }
        }
        stack.push(node.normalNext);
        break;
      }
      case "internal_call":
        if (node.proc === callee.proc.name) {
          hasLoop = true;
        }
        stack.push(node.normalNext);
        break;
      case "par_barrier":
        for (const e of node.branchEntries) stack.push(e);
        stack.push(node.normalNext);
        break;
      case "exit_ok":
      case "exit_error":
        break;
    }
  }

  if (steps > maxSteps) {
    return {
      eligible: false,
      reason: "step-bound-exceeded",
      canonicalIoCount,
      callTwinCount,
      hasSymbolicBranch,
      nodeCount,
    };
  }

  if (hasLoop) {
    return {
      eligible: false,
      reason: "callee-contains-loop-or-self-recursion",
      canonicalIoCount,
      callTwinCount,
      hasSymbolicBranch,
      nodeCount,
    };
  }

  if (options.strictNoSymbolicBranch && hasSymbolicBranch) {
    return {
      eligible: false,
      reason: "symbolic-branch-in-expr-inline",
      canonicalIoCount,
      callTwinCount,
      hasSymbolicBranch,
      nodeCount,
    };
  }

  // Classic opaque call_twin-only helper (e.g. llama_index@ce1c7bce3c after refactor)
  if (canonicalIoCount === 0 && callTwinCount > 0) {
    return {
      eligible: false,
      reason: "opaque-call-twin-only",
      canonicalIoCount,
      callTwinCount,
      hasSymbolicBranch,
      nodeCount,
    };
  }

  return {
    eligible: true,
    reason: canonicalIoCount > 0 ? "canonical-io-callee" : "pure-callee",
    canonicalIoCount,
    callTwinCount,
    hasSymbolicBranch,
    nodeCount,
  };
}

/**
 * Joint symmetric inlining predicate (Spec Section 3.1 + Verifier Amendment #4):
 * - Symmetric pair `(before, after)`: `shouldInlinePair <=> eligible(before) && eligible(after)`.
 *   If one side is eligible and the other is not (e.g. `llama_index@ce1c7bce3c`), BOTH sides
 *   collapse to `call_twin`, preventing asymmetric inlining false positives by construction.
 * - One-sided helper (extracted/inlined on one side only): inline ONLY when `eligible && callTwinCount === 0`;
 *   one-sided opaque `call_twin` helpers (`callTwinCount > 0`) remain an explicit non-inlined boundary.
 */
export function shouldInlinePair(
  beforeCallee: ResolvedV3Callee | null,
  afterCallee: ResolvedV3Callee | null,
  beforeProgram: V3Program,
  afterProgram: V3Program,
  callStack: ReadonlySet<string> = new Set<string>(),
  options: InlinerOptions = {},
): PairInlineDecision {
  if (beforeCallee && afterCallee) {
    const bElig = checkCalleeEligibility(beforeCallee, beforeProgram, callStack, options);
    const aElig = checkCalleeEligibility(afterCallee, afterProgram, callStack, options);
    if (bElig.eligible && aElig.eligible) {
      return {
        inline: true,
        asymmetricPrevented: false,
        reason: "symmetric-pair-eligible",
        beforeEligibility: bElig,
        afterEligibility: aElig,
      };
    }
    const asymmetric = bElig.eligible !== aElig.eligible;
    return {
      inline: false,
      asymmetricPrevented: asymmetric,
      reason: asymmetric
        ? `asymmetric-pair-collapsed-to-call-twin(before=${bElig.reason},after=${aElig.reason})`
        : `both-ineligible(before=${bElig.reason},after=${aElig.reason})`,
      beforeEligibility: bElig,
      afterEligibility: aElig,
    };
  }

  const single = beforeCallee ?? afterCallee;
  const prog = beforeCallee ? beforeProgram : afterProgram;
  if (!single) {
    return { inline: false, asymmetricPrevented: false, reason: "unresolved-callee" };
  }
  const elig = checkCalleeEligibility(single, prog, callStack, options);
  if (elig.eligible && elig.callTwinCount === 0) {
    return {
      inline: true,
      asymmetricPrevented: false,
      reason: "one-sided-pure-or-canonical-io",
      ...(beforeCallee ? { beforeEligibility: elig } : { afterEligibility: elig }),
    };
  }
  return {
    inline: false,
    asymmetricPrevented: false,
    reason:
      elig.callTwinCount > 0
        ? "one-sided-opaque-call-twin-boundary"
        : `one-sided-ineligible(${elig.reason})`,
    ...(beforeCallee ? { beforeEligibility: elig } : { afterEligibility: elig }),
  };
}

function remapExprForInline(
  expr: V3Expr,
  localRename: ReadonlyMap<string, string>,
  paramBindings: ReadonlyMap<string, V3Expr>,
): V3Expr {
  switch (expr.op) {
    case "lit":
    case "field":
    case "ext_prop":
      return expr;
    case "local": {
      const bound = paramBindings.get(expr.name);
      if (bound) return bound;
      const renamed = localRename.get(expr.name);
      return renamed ? { ...expr, name: renamed } : expr;
    }
    case "prop":
      return {
        ...expr,
        base: remapExprForInline(expr.base, localRename, paramBindings),
      };
    case "obj": {
      const fields: Record<string, V3Expr> = {};
      for (const [k, v] of Object.entries(expr.fields)) {
        fields[k] = remapExprForInline(v, localRename, paramBindings);
      }
      return { op: "obj", fields };
    }
    case "arr":
      return {
        op: "arr",
        items: expr.items.map((i) => remapExprForInline(i, localRename, paramBindings)),
      };
    case "not":
      return { op: "not", arg: remapExprForInline(expr.arg, localRename, paramBindings) };
    case "regex_test":
      return {
        ...expr,
        arg: remapExprForInline(expr.arg, localRename, paramBindings),
      };
    case "subscript":
      return {
        ...expr,
        obj: remapExprForInline(expr.obj, localRename, paramBindings),
        key: remapExprForInline(expr.key, localRename, paramBindings),
        ...(expr.default
          ? { default: remapExprForInline(expr.default, localRename, paramBindings) }
          : {}),
      };
    case "str_op":
      return {
        ...expr,
        target: remapExprForInline(expr.target, localRename, paramBindings),
        args: expr.args.map((a) => remapExprForInline(a, localRename, paramBindings)),
      };
    case "construct":
      return {
        ...expr,
        args: expr.args.map((a) => remapExprForInline(a, localRename, paramBindings)),
      };
    case "tagged_template":
      return {
        ...expr,
        exprs: expr.exprs.map((e) => remapExprForInline(e, localRename, paramBindings)),
      };
    case "jsx_summary": {
      const props: Record<string, V3Expr> = {};
      for (const [k, v] of Object.entries(expr.props)) {
        props[k] = remapExprForInline(v, localRename, paramBindings);
      }
      return { ...expr, props };
    }
    case "bin":
      return {
        ...expr,
        left: remapExprForInline(expr.left, localRename, paramBindings),
        right: remapExprForInline(expr.right, localRename, paramBindings),
      };
  }
}

function spliceCalleeIntoNodes(
  callerNodes: Record<string, V3Node>,
  callNodeId: string,
  callArgs: readonly V3Expr[],
  resultLocal: string | undefined,
  normalNext: string,
  errorNext: string,
  callee: V3Proc,
  prefix: string,
): void {
  const paramBindings = new Map<string, V3Expr>();
  for (let i = 0; i < callee.params.length; i++) {
    const pName = callee.params[i]!;
    paramBindings.set(pName, callArgs[i] ?? { op: "lit", value: null });
  }
  const localRename = new Map<string, string>();
  for (const node of Object.values(callee.nodes)) {
    if (node.kind === "assign" && node.scope === "local" && !paramBindings.has(node.target)) {
      localRename.set(node.target, `${prefix}_${node.target}`);
    } else if (
      (node.kind === "effect_call" || node.kind === "internal_call") &&
      node.resultLocal &&
      !paramBindings.has(node.resultLocal)
    ) {
      localRename.set(node.resultLocal, `${prefix}_${node.resultLocal}`);
    }
  }

  const mapId = (nid: string): string => (nid === callee.entry ? callNodeId : `${prefix}_${nid}`);

  for (const [nid, node] of Object.entries(callee.nodes)) {
    const newId = mapId(nid);
    switch (node.kind) {
      case "assign":
        callerNodes[newId] = {
          ...node,
          id: newId,
          target:
            node.scope === "local" ? (localRename.get(node.target) ?? node.target) : node.target,
          expr: remapExprForInline(node.expr, localRename, paramBindings),
          next: mapId(node.next),
        };
        break;
      case "branch":
        callerNodes[newId] = {
          ...node,
          id: newId,
          cond: remapExprForInline(node.cond, localRename, paramBindings),
          trueNext: mapId(node.trueNext),
          falseNext: mapId(node.falseNext),
        };
        break;
      case "effect_call":
        callerNodes[newId] = {
          ...node,
          id: newId,
          args: node.args.map((a) => remapExprForInline(a, localRename, paramBindings)),
          ...(node.resultLocal
            ? { resultLocal: localRename.get(node.resultLocal) ?? node.resultLocal }
            : {}),
          normalNext: mapId(node.normalNext),
          errorNext: mapId(node.errorNext),
        };
        break;
      case "internal_call":
        callerNodes[newId] = {
          ...node,
          id: newId,
          args: node.args.map((a) => remapExprForInline(a, localRename, paramBindings)),
          ...(node.resultLocal
            ? { resultLocal: localRename.get(node.resultLocal) ?? node.resultLocal }
            : {}),
          normalNext: mapId(node.normalNext),
          errorNext: mapId(node.errorNext),
        };
        break;
      case "par_barrier":
        callerNodes[newId] = {
          ...node,
          id: newId,
          branchEntries: node.branchEntries.map(mapId),
          normalNext: mapId(node.normalNext),
          errorNext: mapId(node.errorNext),
        };
        break;
      case "exit_ok":
        if (resultLocal) {
          callerNodes[newId] = {
            id: newId,
            kind: "assign",
            scope: "local",
            target: resultLocal,
            expr: node.value
              ? remapExprForInline(node.value, localRename, paramBindings)
              : { op: "lit", value: null },
            next: normalNext,
          };
        } else {
          callerNodes[newId] = {
            id: newId,
            kind: "assign",
            scope: "local",
            target: `${prefix}_void`,
            expr: { op: "lit", value: null },
            next: normalNext,
          };
        }
        break;
      case "exit_error":
        callerNodes[newId] = {
          id: newId,
          kind: "exit_error",
          reason: node.reason,
          ...(node.payload
            ? { payload: remapExprForInline(node.payload, localRename, paramBindings) }
            : {}),
        };
        // Note: if caller had an error handler, rewrite edge callers -> errorNext in next pass
        void errorNext;
        break;
    }
  }
}

function collapseToCanonicalCallTwin(
  node: Extract<V3Node, { readonly kind: "internal_call" | "effect_call" }>,
  owner: string,
  method: string,
): Extract<V3Node, { readonly kind: "effect_call" }> {
  const boundary = `call_twin.${owner}.${method}`;
  return {
    id: node.id,
    kind: "effect_call",
    boundary,
    receiver: `call_twin_${owner}`,
    method,
    args: node.args,
    ...(node.resultLocal ? { resultLocal: node.resultLocal } : {}),
    ...(node.errorLocal ? { errorLocal: node.errorLocal } : {}),
    multiplicity: node.multiplicity,
    normalNext: node.normalNext,
    errorNext: node.errorNext,
  };
}

/**
 * Symmetrically inline or collapse helper calls across a `(beforeProc, afterProc)` pair.
 * Guarantees 0 asymmetric inlining false positives (`llama_index@ce1c7bce3c`).
 */
export function applySymmetricInlineToProcPair(
  beforeProgram: V3Program,
  afterProgram: V3Program,
  modId: string,
  procName: string,
  options: InlinerOptions = {},
): SymmetricInlinePairResult {
  const maxDepth = options.maxInlineDepth ?? 2;
  const bMod = beforeProgram.modules.get(modId);
  const aMod = afterProgram.modules.get(modId);
  const bOrig = bMod?.procs[procName];
  const aOrig = aMod?.procs[procName];

  if (!bMod || !aMod || !bOrig || !aOrig) {
    return {
      beforeProc: bOrig ?? aOrig!,
      afterProc: aOrig ?? bOrig!,
      symmetricInlinesApplied: 0,
      asymmetricInlinesPrevented: 0,
      collapsedCalleeKeys: [],
    };
  }

  let beforeProc = normalizeEnoentStatPattern(bOrig);
  let afterProc = normalizeEnoentStatPattern(aOrig);
  let symmetricInlinesApplied = 0;
  let asymmetricInlinesPrevented = 0;
  const collapsedCalleeKeys = new Set<string>();
  const callStack = new Set<string>([v3ProcKey(modId, procName)]);

  for (let depth = 0; depth < maxDepth; depth++) {
    const bNodes: Record<string, V3Node> = { ...beforeProc.nodes };
    const aNodes: Record<string, V3Node> = { ...afterProc.nodes };
    let didInlineThisRound = false;
    let spliceIdx = 0;

    // Collect callee targets referenced in beforeProc and afterProc
    type CallRef = {
      readonly nodeId: string;
      readonly receiver: string;
      readonly method: string;
      readonly node: Extract<V3Node, { readonly kind: "internal_call" | "effect_call" }>;
    };

    const collectCalls = (proc: V3Proc): readonly CallRef[] => {
      const refs: CallRef[] = [];
      for (const [nid, node] of Object.entries(proc.nodes)) {
        if (node.kind === "internal_call") {
          refs.push({ nodeId: nid, receiver: "this", method: node.proc, node });
        } else if (node.kind === "effect_call" && !node.boundary.startsWith("call_twin.")) {
          refs.push({ nodeId: nid, receiver: node.receiver, method: node.method, node });
        }
      }
      return refs;
    };

    const bCalls = collectCalls(beforeProc);
    const aCalls = collectCalls(afterProc);

    const allTargets = new Map<string, { bRefs: CallRef[]; aRefs: CallRef[] }>();
    for (const ref of bCalls) {
      const resolved = resolveV3Callee(
        beforeProgram,
        bMod,
        ref.receiver,
        ref.method,
        options.allowCrossModule ?? true,
      );
      if (!resolved) continue;
      let bucket = allTargets.get(resolved.key);
      if (!bucket) {
        bucket = { bRefs: [], aRefs: [] };
        allTargets.set(resolved.key, bucket);
      }
      bucket.bRefs.push(ref);
    }
    for (const ref of aCalls) {
      const resolved = resolveV3Callee(
        afterProgram,
        aMod,
        ref.receiver,
        ref.method,
        options.allowCrossModule ?? true,
      );
      if (!resolved) continue;
      let bucket = allTargets.get(resolved.key);
      if (!bucket) {
        bucket = { bRefs: [], aRefs: [] };
        allTargets.set(resolved.key, bucket);
      }
      bucket.aRefs.push(ref);
    }

    for (const [calleeKey, { bRefs, aRefs }] of allTargets.entries()) {
      const bSample = bRefs[0];
      const aSample = aRefs[0];
      const bCallee = bSample
        ? resolveV3Callee(
            beforeProgram,
            bMod,
            bSample.receiver,
            bSample.method,
            options.allowCrossModule ?? true,
          )
        : null;
      const aCallee = aSample
        ? resolveV3Callee(
            afterProgram,
            aMod,
            aSample.receiver,
            aSample.method,
            options.allowCrossModule ?? true,
          )
        : null;

      const decision = shouldInlinePair(
        bCallee,
        aCallee,
        beforeProgram,
        afterProgram,
        callStack,
        options,
      );

      if (decision.asymmetricPrevented) {
        asymmetricInlinesPrevented += 1;
        collapsedCalleeKeys.add(calleeKey);
        const owner = bCallee?.mod.owner ?? aCallee?.mod.owner ?? bMod.owner;
        const method = bCallee?.proc.name ?? aCallee?.proc.name ?? "";
        for (const ref of bRefs) {
          bNodes[ref.nodeId] = collapseToCanonicalCallTwin(ref.node, owner, method);
        }
        for (const ref of aRefs) {
          aNodes[ref.nodeId] = collapseToCanonicalCallTwin(ref.node, owner, method);
        }
        continue;
      }

      if (!decision.inline) {
        // Collapse both sides uniformly when ineligible so v2 never inlines one side accidentally
        if (bCallee && aCallee) {
          const owner = bCallee.mod.owner;
          const method = bCallee.proc.name;
          for (const ref of bRefs) {
            bNodes[ref.nodeId] = collapseToCanonicalCallTwin(ref.node, owner, method);
          }
          for (const ref of aRefs) {
            aNodes[ref.nodeId] = collapseToCanonicalCallTwin(ref.node, owner, method);
          }
        }
        continue;
      }

      // Symmetric eligible inline!
      if (bCallee && bRefs.length > 0) {
        for (const ref of bRefs) {
          spliceIdx += 1;
          spliceCalleeIntoNodes(
            bNodes,
            ref.nodeId,
            ref.node.args,
            ref.node.resultLocal,
            ref.node.normalNext,
            ref.node.errorNext,
            bCallee.proc,
            `inl_d${depth}_${spliceIdx}`,
          );
        }
      }
      if (aCallee && aRefs.length > 0) {
        for (const ref of aRefs) {
          spliceIdx += 1;
          spliceCalleeIntoNodes(
            aNodes,
            ref.nodeId,
            ref.node.args,
            ref.node.resultLocal,
            ref.node.normalNext,
            ref.node.errorNext,
            aCallee.proc,
            `inl_d${depth}_${spliceIdx}`,
          );
        }
      }
      symmetricInlinesApplied += 1;
      didInlineThisRound = true;
    }

    beforeProc = { ...beforeProc, nodes: bNodes };
    afterProc = { ...afterProc, nodes: aNodes };
    if (!didInlineThisRound) break;
  }

  return {
    beforeProc,
    afterProc,
    symmetricInlinesApplied,
    asymmetricInlinesPrevented,
    collapsedCalleeKeys: [...collapsedCalleeKeys].sort(),
  };
}

// ============================================================================
// Complete V3Expr Pure 3-Valued Kleene Evaluator
// ============================================================================

export function isV3Truthy(v: V3Value): boolean | "unknown" {
  switch (v.kind) {
    case "unit":
      return false;
    case "bool":
      return v.value;
    case "number":
      return v.value !== 0 && !Number.isNaN(v.value);
    case "string":
      return v.value.length > 0;
    case "list":
    case "record":
    case "variant":
    case "handle":
      return true;
    case "unknown":
      return "unknown";
  }
}

export function evalV3Expr(
  expr: V3Expr,
  fields: V3ValueEnv,
  locals: V3ValueEnv,
  language: V3Module["language"],
): V3ExprEvalResult {
  switch (expr.op) {
    case "lit":
      if (expr.value === null) return { value: vUnit() };
      if (typeof expr.value === "boolean") return { value: vBool(expr.value) };
      if (typeof expr.value === "number") return { value: vNum(expr.value) };
      return { value: vStr(expr.value) };
    case "field":
      return {
        value: Object.hasOwn(fields, expr.name)
          ? fields[expr.name]!
          : vUnknown(`field:this.${expr.name}`),
      };
    case "local":
      return {
        value: Object.hasOwn(locals, expr.name)
          ? locals[expr.name]!
          : vUnknown(`local:${expr.name}`),
      };
    case "ext_prop":
      return { value: vUnknown(`ext_prop:${expr.path}`) };
    case "prop": {
      const baseRes = evalV3Expr(expr.base, fields, locals, language);
      if (baseRes.error) return baseRes;
      const base = baseRes.value;
      if (base.kind === "unit" && expr.optional) {
        return { value: vUnit() };
      }
      if (base.kind === "record") {
        return {
          value: Object.hasOwn(base.fields, expr.name) ? base.fields[expr.name]! : vUnit(),
        };
      }
      if (base.kind === "list" && expr.name === "length") {
        return { value: vNum(base.items.length) };
      }
      if (base.kind === "string" && expr.name === "length") {
        return { value: vNum(base.value.length) };
      }
      if (base.kind === "unknown") {
        const opt = expr.optional ? "?." : ".";
        return { value: vUnknown(`${base.hint ?? "unknown"}${opt}${expr.name}`) };
      }
      return { value: vUnit() };
    }
    case "obj": {
      const out: Record<string, V3Value> = {};
      for (const [k, v] of Object.entries(expr.fields)) {
        const res = evalV3Expr(v, fields, locals, language);
        if (res.error) return res;
        out[k] = res.value;
      }
      return { value: vRec(out) };
    }
    case "arr": {
      const items: V3Value[] = [];
      for (const item of expr.items) {
        const res = evalV3Expr(item, fields, locals, language);
        if (res.error) return res;
        items.push(res.value);
      }
      return { value: vList(items) };
    }
    case "not": {
      const res = evalV3Expr(expr.arg, fields, locals, language);
      if (res.error) return res;
      const t = isV3Truthy(res.value);
      if (t === "unknown") {
        return { value: vUnknown(`not(${serializeV3Value(res.value)})`) };
      }
      return { value: vBool(!t) };
    }
    case "regex_test": {
      const res = evalV3Expr(expr.arg, fields, locals, language);
      if (res.error) return res;
      return { value: vUnknown(`regex(${expr.pattern},${expr.flags},${serializeV3Value(res.value)})`) };
    }
    case "subscript": {
      const objRes = evalV3Expr(expr.obj, fields, locals, language);
      if (objRes.error) return objRes;
      const keyRes = evalV3Expr(expr.key, fields, locals, language);
      if (keyRes.error) return keyRes;
      if (objRes.value.kind === "record" && (keyRes.value.kind === "string" || keyRes.value.kind === "number")) {
        const ks = String(keyRes.value.value);
        if (Object.hasOwn(objRes.value.fields, ks)) {
          return { value: objRes.value.fields[ks]! };
        }
        if (expr.strict ?? language === "py") {
          return {
            value: vVariant("Error", vRec({ message: vStr(`KeyError:${ks}`) })),
            error: `KeyError:${ks}`,
          };
        }
        return expr.default ? evalV3Expr(expr.default, fields, locals, language) : { value: vUnit() };
      }
      if (objRes.value.kind === "list" && keyRes.value.kind === "number") {
        const idx = keyRes.value.value;
        if (idx >= 0 && idx < objRes.value.items.length) {
          return { value: objRes.value.items[idx]! };
        }
        return expr.default ? evalV3Expr(expr.default, fields, locals, language) : { value: vUnit() };
      }
      return { value: vUnknown(`sub(${serializeV3Value(objRes.value)}[${serializeV3Value(keyRes.value)}])`) };
    }
    case "str_op": {
      const targetRes = evalV3Expr(expr.target, fields, locals, language);
      if (targetRes.error) return targetRes;
      if (expr.optional && targetRes.value.kind === "unit") {
        return { value: vUnit() };
      }
      const args: V3Value[] = [];
      for (const a of expr.args) {
        const r = evalV3Expr(a, fields, locals, language);
        if (r.error) return r;
        args.push(r.value);
      }
      if (expr.method === "append" || expr.method === "push") {
        if (targetRes.value.kind === "list") {
          return { value: vList([...targetRes.value.items, ...args]) };
        }
      }
      if (targetRes.value.kind === "string") {
        const s = targetRes.value.value;
        if (expr.method === "trim" || expr.method === "strip") return { value: vStr(s.trim()) };
        if (expr.method === "toLowerCase" || expr.method === "lower") return { value: vStr(s.toLowerCase()) };
        if (expr.method === "toUpperCase" || expr.method === "upper") return { value: vStr(s.toUpperCase()) };
        if (expr.method === "startsWith" && args[0]?.kind === "string") {
          return { value: vBool(s.startsWith(args[0].value)) };
        }
        if (expr.method === "endsWith" && args[0]?.kind === "string") {
          return { value: vBool(s.endsWith(args[0].value)) };
        }
        if (expr.method === "includes" && args[0]?.kind === "string") {
          return { value: vBool(s.includes(args[0].value)) };
        }
      }
      const optMark = expr.optional ? "?." : ".";
      return {
        value: vUnknown(
          `${serializeV3Value(targetRes.value)}${optMark}${expr.method}(${args.map(serializeV3Value).join(",")})`,
        ),
      };
    }
    case "construct": {
      const args: V3Value[] = [];
      for (const a of expr.args) {
        const r = evalV3Expr(a, fields, locals, language);
        if (r.error) return r;
        args.push(r.value);
      }
      return {
        value: vRec({
          __construct__: vStr(expr.callee),
          args: vList(args),
        }),
      };
    }
    case "tagged_template": {
      const vals: V3Value[] = [];
      for (const e of expr.exprs) {
        const r = evalV3Expr(e, fields, locals, language);
        if (r.error) return r;
        vals.push(r.value);
      }
      return {
        value: vRec({
          __tagged_template__: vStr(expr.tag),
          parts: vList(expr.parts.map(vStr)),
          exprs: vList(vals),
        }),
      };
    }
    case "jsx_summary": {
      const propVals: Record<string, V3Value> = {};
      for (const [k, v] of Object.entries(expr.props)) {
        const r = evalV3Expr(v, fields, locals, language);
        if (r.error) return r;
        propVals[k] = r.value;
      }
      return {
        value: vRec({
          __jsx__: vStr(expr.tag),
          props: vRec(propVals),
        }),
      };
    }
    case "bin": {
      const lRes = evalV3Expr(expr.left, fields, locals, language);
      if (lRes.error) return lRes;
      const rRes = evalV3Expr(expr.right, fields, locals, language);
      if (rRes.error) return rRes;
      const lv = lRes.value;
      const rv = rRes.value;

      if (expr.kind === "&&") {
        const lt = isV3Truthy(lv);
        if (lt === false) return { value: lv };
        if (lt === true) return { value: rv };
        return { value: vUnknown(`(${serializeV3Value(lv)}&&${serializeV3Value(rv)})`) };
      }
      if (expr.kind === "||") {
        const lt = isV3Truthy(lv);
        if (lt === true) return { value: lv };
        if (lt === false) return { value: rv };
        return { value: vUnknown(`(${serializeV3Value(lv)}||${serializeV3Value(rv)})`) };
      }
      if (lv.kind !== "unknown" && rv.kind !== "unknown") {
        if (expr.kind === "==") return { value: vBool(serializeV3Value(lv) === serializeV3Value(rv)) };
        if (expr.kind === "!=") return { value: vBool(serializeV3Value(lv) !== serializeV3Value(rv)) };
        if (lv.kind === "number" && rv.kind === "number") {
          switch (expr.kind) {
            case "<":
              return { value: vBool(lv.value < rv.value) };
            case "<=":
              return { value: vBool(lv.value <= rv.value) };
            case ">":
              return { value: vBool(lv.value > rv.value) };
            case ">=":
              return { value: vBool(lv.value >= rv.value) };
            case "+":
              return { value: vNum(lv.value + rv.value) };
            case "-":
              return { value: vNum(lv.value - rv.value) };
            case "*":
              return { value: vNum(lv.value * rv.value) };
            case "/":
              return rv.value !== 0 ? { value: vNum(lv.value / rv.value) } : { value: vUnknown("div0") };
            case "%":
              return rv.value !== 0 ? { value: vNum(lv.value % rv.value) } : { value: vUnknown("mod0") };
            case "&":
              return { value: vNum(lv.value & rv.value) };
            case "|":
              return { value: vNum(lv.value | rv.value) };
            case "^":
              return { value: vNum(lv.value ^ rv.value) };
            case "<<":
              return { value: vNum(lv.value << rv.value) };
            case ">>":
              return { value: vNum(lv.value >> rv.value) };
          }
        }
        if (expr.kind === "+" && lv.kind === "string" && rv.kind === "string") {
          return { value: vStr(lv.value + rv.value) };
        }
      }
      return {
        value: vUnknown(`(${serializeV3Value(lv)}${expr.kind}${serializeV3Value(rv)})`),
      };
    }
  }
}

// ============================================================================
// Loop `continue` + Accumulator Symbolic Unrolling (Closes redmine-cli@01d4e6b11c)
// ============================================================================

export interface LoopContinueEvalSummary {
  readonly hasContinueLoop: boolean;
  readonly hasV3ExtendedExpr: boolean;
  readonly branchSignatures: readonly string[];
  readonly outcomeSignature: string;
}

function exprHasV3Extension(expr: V3Expr): boolean {
  switch (expr.op) {
    case "construct":
    case "tagged_template":
    case "jsx_summary":
      return true;
    case "prop":
      return Boolean(expr.optional) || exprHasV3Extension(expr.base);
    case "str_op":
      return (
        Boolean(expr.optional) ||
        exprHasV3Extension(expr.target) ||
        expr.args.some(exprHasV3Extension)
      );
    case "bin":
      return exprHasV3Extension(expr.left) || exprHasV3Extension(expr.right);
    case "not":
      return exprHasV3Extension(expr.arg);
    case "obj":
      return Object.values(expr.fields).some(exprHasV3Extension);
    case "arr":
      return expr.items.some(exprHasV3Extension);
    case "subscript":
      return (
        exprHasV3Extension(expr.obj) ||
        exprHasV3Extension(expr.key) ||
        (expr.default ? exprHasV3Extension(expr.default) : false)
      );
    default:
      return false;
  }
}

function procHasV3Extensions(proc: V3Proc): boolean {
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "assign" && exprHasV3Extension(node.expr)) return true;
    if (node.kind === "branch" && exprHasV3Extension(node.cond)) return true;
    if (node.kind === "effect_call" && node.args.some(exprHasV3Extension)) return true;
    if (node.kind === "exit_ok" && node.value && exprHasV3Extension(node.value)) return true;
  }
  return false;
}

/**
 * Evaluate a `V3Proc` with explicit 2-iteration loop-`continue` polarity splitting
 * (`iter0 = skip`, `iter1 = keep`) and accumulator tracking, plus full `V3Expr`
 * evaluation (`optional`, `construct`, `tagged_template`, `jsx_summary`).
 */
export function evaluateV3ProcSymbolicSummary(
  mod: V3Module,
  proc: V3Proc,
): LoopContinueEvalSummary {
  let hasContinueLoop = false;
  for (const node of Object.values(proc.nodes)) {
    if (node.kind === "branch" && node.isContinueGuard) {
      hasContinueLoop = true;
      break;
    }
    if (node.kind === "assign" && node.loopVar !== undefined) {
      hasContinueLoop = true;
      break;
    }
  }
  const hasV3ExtendedExpr = procHasV3Extensions(proc);

  const initFields: Record<string, V3Value> = {};
  for (const [k, s] of Object.entries(mod.initialState)) {
    initFields[k] =
      s === null
        ? vUnknown(`field:this.${k}`)
        : typeof s === "boolean"
          ? vBool(s)
          : typeof s === "number"
            ? vNum(s)
            : vStr(s);
  }
  const initLocals: Record<string, V3Value> = {};
  for (const p of proc.params) {
    initLocals[p] = vUnknown(`param:${p}`);
  }

  const branchSignatures: string[] = [];

  const runPath = (
    continueChoices: readonly boolean[],
  ): string => {
    let fields: Record<string, V3Value> = { ...initFields };
    let locals: Record<string, V3Value> = { ...initLocals };
    const loopVisits = new Map<string, number>();
    let curId: string | undefined = proc.entry;
    let choiceIdx = 0;
    let steps = 0;

    while (curId && steps < 96) {
      steps += 1;
      const node: V3Node | undefined = proc.nodes[curId];
      if (!node) break;

      if (node.kind === "assign") {
        if (node.loopVar !== undefined) {
          const iterCount = loopVisits.get(node.id) ?? 0;
          if (iterCount >= 2 && node.loopExit) {
            curId = node.loopExit;
            continue;
          }
          loopVisits.set(node.id, iterCount + 1);
          locals = {
            ...locals,
            [node.loopVar]: vUnknown(`iter_${iterCount}:${node.loopVar}`),
          };
          curId = node.next;
          continue;
        }
        const ev = evalV3Expr(node.expr, fields, locals, mod.language);
        if (node.scope === "field") {
          fields = { ...fields, [node.target]: ev.value };
        } else {
          locals = { ...locals, [node.target]: ev.value };
        }
        curId = node.next;
      } else if (node.kind === "branch") {
        const condEv = evalV3Expr(node.cond, fields, locals, mod.language);
        const condSig = serializeV3Value(condEv.value);
        if (node.isContinueGuard) {
          const takeSkip = continueChoices[choiceIdx] ?? false;
          choiceIdx += 1;
          branchSignatures.push(`continue(${condSig})=${takeSkip ? "skip" : "keep"}`);
          curId = takeSkip ? node.trueNext : node.falseNext;
        } else {
          const truth = isV3Truthy(condEv.value);
          branchSignatures.push(`branch(${condSig})=${String(truth)}`);
          if (truth === true) {
            curId = node.trueNext;
          } else if (truth === false) {
            curId = node.falseNext;
          } else {
            const takeTrue = continueChoices[choiceIdx] ?? true;
            choiceIdx += 1;
            curId = takeTrue ? node.trueNext : node.falseNext;
          }
        }
      } else if (node.kind === "effect_call") {
        const args = node.args.map((a) => evalV3Expr(a, fields, locals, mod.language).value);
        branchSignatures.push(`eff(${node.boundary}:${args.map(serializeV3Value).join(",")})`);
        if (node.resultLocal) {
          locals = { ...locals, [node.resultLocal]: vUnknown(`res:${node.boundary}`) };
        }
        curId = node.normalNext;
      } else if (node.kind === "internal_call") {
        const args = node.args.map((a) => evalV3Expr(a, fields, locals, mod.language).value);
        branchSignatures.push(`icall(${node.proc}:${args.map(serializeV3Value).join(",")})`);
        if (node.resultLocal) {
          locals = { ...locals, [node.resultLocal]: vUnknown(`res:${node.proc}`) };
        }
        curId = node.normalNext;
      } else if (node.kind === "exit_ok") {
        const val = node.value
          ? evalV3Expr(node.value, fields, locals, mod.language).value
          : vUnit();
        return `ok:${serializeV3Value(val)}`;
      } else if (node.kind === "exit_error") {
        return `err:${node.reason ?? "error"}`;
      } else {
        break;
      }
    }
    return "bound";
  };

  // Run dual polarity schedules: [true, false] (skip iter 0, keep iter 1) and [false, true]
  const outA = runPath([true, false, false, true]);
  const outB = runPath([false, true, true, false]);

  return {
    hasContinueLoop,
    hasV3ExtendedExpr,
    branchSignatures,
    outcomeSignature: `${outA}|${outB}`,
  };
}
