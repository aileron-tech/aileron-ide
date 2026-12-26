// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Deterministic Chaos & Crash-Recovery Simulator over static BehaviorIR.
 *
 * Models real-world physical & network failures purely on the static code graph
 * (ZERO user code execution, ZERO network/disk side effects, polyglot Py/Go/TS):
 *   1. Duplicate / Replayed Delivery (network retry after dropped ACK) -> double-effect / double-mutation without idempotency guard
 *   2. Crash / Power-Loss Between Two External I/Os (SIGKILL between I/O #1 and I/O #2 outside transaction/outbox)
 *   3. Unbounded External Network Call Without Timeout / Context / AbortSignal (hang under link jitter or TCP half-open)
 */

import {
  classifyOperationSemantics,
  isCleanupOnlyOp,
  isNonIdempotentEffectOp,
  looksLikeUrlArg,
} from "./effect-capability-graph.ts";
import {
  evaluateProc,
  linkBehaviorProgram,
  type IRModule,
  type IRNode,
  type IRProc,
  type IRProgram,
} from "./graph-evaluator.ts";
import { classifyIOCall, type IOContractHints } from "./io-world-model.ts";
import { exportEmpiricalProfile, inferProcProdWeight, type ProdWorldModel } from "./log-world-calibrator.ts";

export interface ChaosFinding {
  readonly kind:
    | "non-idempotent-retry-replay"
    | "crash-between-io-non-atomic"
    | "unbounded-io-without-timeout"
    | "retry-loop-without-backoff"
    | "tx-held-across-slow-network"
    | "timeout-below-prod-p99"
    | "error-path-pool-amplification";
  readonly severity: "high" | "medium";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
  readonly detail: string;
  readonly prodWeight?: number;
  readonly witness?: Readonly<Record<string, unknown>>;
}

export interface ChaosSimulationResult {
  readonly zeroCodeExecution: true;
  readonly modulesSimulated: number;
  readonly procsSimulated: number;
  readonly findings: readonly ChaosFinding[];
}

type CallNode = Extract<IRNode, { readonly kind: "call_external" }>;
type InternalCallNode = Extract<IRNode, { readonly kind: "call_internal" }>;

const IDEMPOTENCY_GUARD_RE =
  /(?:idempoten|dedup|already|processed|seen|exists|findById|findUnique|findFirst|findActive|upsert|onConflict|insertOrIgnore|ifNotExists)/i;
const POOL_ERROR_GUARD_RE =
  /(?:pool|timeout|aborted|circuit|overload|busy|ECONN|P2024|1222|defer|enqueue|outbox|skipOnTimeout|isPool|isTimeout)/i;
const TIMEOUT_HINT_RE =
  /(?:timeout|timeoutOption|timeoutFail|timeoutOrElse|Effect\.timeout|Stream\.timeout|deadline|signal|abort|ctx|context|withTimeout|AbortController|cancel|race)/i;
const REMOTE_HTTP_RPC_RE =
  /(?:^|[._])(?:fetch|axios|https?|got|requests|httpx|aiohttp|urllib|rpc|grpc|gateway|webhook|bank|stripe|payment|api|remote|upstream)$|(?:http|api|rest|rpc|grpc|fetch|webhook|openai|anthropic)client$|_https?$/i;
const REMOTE_CALL_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "request",
  "fetch",
  "call",
  "invoke",
  "send",
  "do",
  "execute",
  "charge",
  "transfer",
  "deliver",
]);
const LLM_REMOTE_RECEIVER_RE =
  /(?:^|[._])(?:openai|anthropic)$|(?:^|[._])(?:chat\.completions|anthropic\.messages|openai\.responses)$/i;
const LLM_REMOTE_METHODS = new Set(["create", "generate", "complete", "stream", "invoke", "call", "post", "send"]);

function isRemoteNetworkCall(c: CallNode): boolean {
  const m = c.method.toLowerCase();
  // Structural URL-argument check works for ANY HTTP/RPC client library without hardcoding its name
  if (REMOTE_CALL_METHODS.has(m) && c.argHint && looksLikeUrlArg(c.argHint)) {
    return true;
  }
  if (REMOTE_HTTP_RPC_RE.test(c.receiver) && REMOTE_CALL_METHODS.has(m)) {
    return true;
  }
  if (LLM_REMOTE_RECEIVER_RE.test(c.receiver) && LLM_REMOTE_METHODS.has(m)) {
    return true;
  }
  return false;
}

function isTxOrOutboxCall(c: CallNode): boolean {
  if (classifyOperationSemantics(c.method) === "tx_begin") return true;
  return /outbox/i.test(c.receiver) || /outbox/i.test(c.boundary);
}

function isBackoffCall(c: CallNode): boolean {
  if (classifyOperationSemantics(c.method) === "sleep") return true;
  return /\b(?:backoff|jitter|sleep|delay|after)\b/i.test(c.receiver + " " + (c.argHint ?? ""));
}

function collectCalls(proc: IRProc): { readonly ext: readonly CallNode[]; readonly internal: readonly InternalCallNode[] } {
  const ext: CallNode[] = [];
  const internal: InternalCallNode[] = [];
  const seen = new Set<string>();
  const stack = [proc.entry];
  while (stack.length && seen.size < 256) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = proc.nodes[id];
    if (!n) continue;
    if (n.kind === "call_external") {
      ext.push(n);
      stack.push(n.errorNext, n.normalNext);
    } else if (n.kind === "call_internal") {
      internal.push(n);
      stack.push(n.errorNext, n.normalNext);
    } else if (n.kind === "assign") {
      stack.push(n.next);
    } else if (n.kind === "branch") {
      stack.push(n.falseNext, n.trueNext);
    }
  }
  return { ext, internal };
}

function isDbAcquireKind(k: ReturnType<typeof classifyIOCall>): boolean {
  return (
    k === "db_read" ||
    k === "db_select_queue" ||
    k === "db_write" ||
    k === "db_cas_write" ||
    k === "db_delete" ||
    k === "db_tx"
  );
}

function isDbOrNetKind(k: ReturnType<typeof classifyIOCall>): boolean {
  return isDbAcquireKind(k) || k === "net_deliver";
}

function isDbAcquireExternal(c: CallNode, hints?: IOContractHints): boolean {
  if (isCleanupOnlyOp(c.method)) return false;
  if (c.argHint && /^\s*['"`]?\s*ROLLBACK\b/i.test(c.argHint)) return false;
  return isDbAcquireKind(classifyIOCall(c, hints));
}

function collectReachableNodeIds(proc: IRProc, startId: string): Set<string> {
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length && seen.size < 256) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = proc.nodes[id];
    if (!n) continue;
    if (n.kind === "call_external" || n.kind === "call_internal") {
      stack.push(n.normalNext);
    } else if (n.kind === "assign") {
      stack.push(n.next);
    } else if (n.kind === "branch") {
      stack.push(n.falseNext, n.trueNext);
    }
  }
  return seen;
}

function findInternalDbAcquire(
  mod: IRModule,
  procId: string,
  hints: IOContractHints | undefined,
  depth: number,
  visited: Set<string>,
): string | null {
  if (depth > 2 || visited.has(procId)) return null;
  visited.add(procId);
  const sub = mod.procs[procId];
  if (!sub) return null;
  const subAll = collectCalls(sub);
  const direct = subAll.ext.find((sc) => isDbAcquireExternal(sc, hints));
  if (direct) return `${procId} -> ${direct.boundary}`;
  for (const nested of subAll.internal) {
    const found = findInternalDbAcquire(mod, nested.proc, hints, depth + 1, visited);
    if (found) return `${procId} -> ${found}`;
  }
  return null;
}

function exprTextForGuard(expr: unknown): string {
  return JSON.stringify(expr);
}

function findDbAcquireInErrorBranch(
  mod: IRModule,
  proc: IRProc,
  errorStartId: string,
  stopAt: ReadonlySet<string>,
  hints?: IOContractHints,
): string | null {
  const startNode = proc.nodes[errorStartId];
  if (!startNode || startNode.kind === "exit_ok" || startNode.kind === "exit_error") return null;
  const visited = new Set<string>();
  const stack = [errorStartId];
  let foundBoundary: string | null = null;

  while (stack.length && visited.size < 128) {
    const id = stack.pop()!;
    if (visited.has(id) || stopAt.has(id)) continue;
    visited.add(id);
    const n = proc.nodes[id];
    if (!n || n.kind === "exit_ok" || n.kind === "exit_error") continue;
    if (n.kind === "branch") {
      if (POOL_ERROR_GUARD_RE.test(exprTextForGuard(n.cond))) return null;
      stack.push(n.falseNext, n.trueNext);
    } else if (n.kind === "assign") {
      stack.push(n.next);
    } else if (n.kind === "call_external") {
      if (POOL_ERROR_GUARD_RE.test(n.method) || POOL_ERROR_GUARD_RE.test(n.receiver) || POOL_ERROR_GUARD_RE.test(n.argHint ?? "")) {
        return null;
      }
      if (!foundBoundary && !n.inRetryLoop && isDbAcquireExternal(n, hints)) {
        foundBoundary = n.boundary;
      }
      stack.push(n.normalNext);
    } else if (n.kind === "call_internal") {
      if (POOL_ERROR_GUARD_RE.test(n.proc)) return null;
      if (!foundBoundary && !n.inRetryLoop) {
        const subDb = findInternalDbAcquire(mod, n.proc, hints, 0, new Set([proc.name]));
        if (subDb) foundBoundary = subDb;
      }
      stack.push(n.normalNext);
    }
  }
  return foundBoundary;
}

function extractConfiguredTimeoutMs(hint: string, lang: IRModule["language"]): number | null {
  if (!hint) return null;
  const msExplicit = /(?:timeoutMs|maxWait|connectTimeoutMs|socketTimeoutMs)\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(hint);
  if (msExplicit) return Number(msExplicit[1]);
  const abortMs = /AbortSignal\.timeout\(\s*(\d+(?:\.\d+)?)\s*\)/i.exec(hint);
  if (abortMs) return Number(abortMs[1]);
  const generic = /\btimeout\s*[:=]\s*(\d+(?:\.\d+)?)\b/i.exec(hint);
  if (generic) {
    const val = Number(generic[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    // Python requests/httpx/urllib timeouts are in seconds; JS/TS timeouts >= 50 are typically ms
    if (lang === "py" && val <= 60) return val * 1000;
    return val;
  }
  return null;
}

function stableVal(v: unknown): string {
  return JSON.stringify(v);
}

/**
 * Pure deterministic chaos simulator over BehaviorIR.
 * Optionally weights findings using a calibrated ProdWorldModel.
 */
export function simulateChaosMatrix(
  input: IRProgram | readonly IRModule[],
  options?: {
    readonly prodModel?: ProdWorldModel;
    readonly hints?: IOContractHints;
  },
): ChaosSimulationResult {
  const program = Array.isArray(input) ? linkBehaviorProgram(input) : (input as IRProgram);
  const prod = options?.prodModel;
  const hints = options?.hints;
  const findings: ChaosFinding[] = [];
  const seen = new Set<string>();
  let procsSimulated = 0;

  const addFinding = (f: ChaosFinding): void => {
    const k = `${f.kind}|${f.file}|${f.owner}|${f.proc}|${f.boundary}`;
    if (!seen.has(k)) {
      seen.add(k);
      findings.push(f);
    }
  };

  const empirical = prod ? exportEmpiricalProfile(prod) : undefined;
  const worstProdP99Ms =
    empirical && (empirical.poolAcquireP99Ms !== undefined || empirical.poolStatementP99Ms !== undefined)
      ? Math.max(empirical.poolAcquireP99Ms ?? 0, empirical.poolStatementP99Ms ?? 0)
      : undefined;

  for (const mod of program.modules.values()) {
    for (const [procName, proc] of Object.entries(mod.procs)) {
      procsSimulated++;
      const { ext: calls, internal: internalCalls } = collectCalls(proc);
      const prodWeight = prod ? inferProcProdWeight(mod, procName, proc, prod) : undefined;

      // --- 1. Duplicate / Replayed Delivery (network retry after dropped ACK) ---
      // Run proc(req) twice on BehaviorIR with identical inputs, propagating postState from run #1 -> run #2.
      // Flag ONLY when:
      //   - run #1 mutates numeric state or emits a non-idempotent effect (charge/transfer/issue/publish/create),
      //   - run #2 ALSO succeeds (status === "ok"), emits the EXACT same non-idempotent effect again, AND mutates state a second time (or has zero idempotency/lookup guard),
      //   - AND the procedure has NO idempotency/dedupe lookup or upsert guard!
      const hasIdempotencyGuard =
        calls.some((c) => IDEMPOTENCY_GUARD_RE.test(c.method) || IDEMPOTENCY_GUARD_RE.test(c.argHint ?? "")) ||
        proc.params.some((p) => /idempoten/i.test(p)) ||
        Object.keys(mod.initialState).some((f) => /processed|done|settled|completed|idempoten|seen/i.test(f));

      const numericInputs: Record<string, number | string> = {};
      for (const p of proc.params) {
        numericInputs[p] = /(?:amt|amount|qty|count|units|price|n|num|delta)/i.test(p) ? 10 : `req-${p}`;
      }

      const run1 = evaluateProc(mod, procName, { inputs: numericInputs });
      if (run1.status === "ok" && run1.effects.length > 0 && !hasIdempotencyGuard) {
        const nonIdempEff1 = run1.effects.filter((e) => isNonIdempotentEffectOp(e.method));
        if (nonIdempEff1.length > 0) {
          const run2 = evaluateProc(mod, procName, { state: run1.postState, inputs: numericInputs });
          const nonIdempEff2 = run2.effects.filter((e) => isNonIdempotentEffectOp(e.method));
          const numericStateChangedTwice = Object.keys(run1.postState).some((k) => {
            const v0 = run1.preState[k];
            const v1 = run1.postState[k];
            const v2 = run2.postState[k];
            return typeof v0 === "number" && typeof v1 === "number" && typeof v2 === "number" && v1 !== v0 && v2 !== v1;
          });
          if (
            run2.status === "ok" &&
            nonIdempEff2.length > 0 &&
            stableVal(nonIdempEff1) === stableVal(nonIdempEff2) &&
            numericStateChangedTwice
          ) {
            addFinding({
              kind: "non-idempotent-retry-replay",
              severity: "high",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: nonIdempEff1[0]!.boundary,
              detail: `Duplicate network retry of ${mod.owner}.${procName} executed ${nonIdempEff1[0]!.boundary} twice and applied numeric state delta twice with no idempotency/dedupe guard`,
              ...(prodWeight !== undefined ? { prodWeight } : {}),
              witness: {
                afterRun1: run1.postState,
                afterRetryRun2: run2.postState,
                duplicateEffect: nonIdempEff1[0]!.boundary,
              },
            });
          }
        }
      }

      // --- 2. Crash / SIGKILL Between Two Distinct External I/O Worlds (e.g., DB write + Network delivery without TX/Outbox) ---
      // Detect procedures that perform BOTH a durable DB write/commit AND a remote network delivery (or reverse)
      // with NO transaction/outbox guard -- a process crash right between I/O #1 and I/O #2 splits DB and network reality!
      const hasTxOrOutbox =
        calls.some((c) => isTxOrOutboxCall(c)) ||
        /outbox/i.test(procName + mod.owner);
      if (!hasTxOrOutbox && calls.length >= 2) {
        const classified = calls.map((c) => ({ node: c, kind: classifyIOCall(c, hints) }));
        const firstDbWriteIdx = classified.findIndex(
          (x) => x.kind === "db_write" || x.kind === "db_cas_write" || x.kind === "db_delete",
        );
        const firstNetDeliverIdx = classified.findIndex((x) => x.kind === "net_deliver");
        if (
          firstDbWriteIdx >= 0 &&
          firstNetDeliverIdx >= 0 &&
          classified[firstDbWriteIdx]!.node.receiver !== classified[firstNetDeliverIdx]!.node.receiver
        ) {
          const first = firstDbWriteIdx < firstNetDeliverIdx ? classified[firstDbWriteIdx]! : classified[firstNetDeliverIdx]!;
          const second = firstDbWriteIdx < firstNetDeliverIdx ? classified[firstNetDeliverIdx]! : classified[firstDbWriteIdx]!;
          // Exclude simple error-reply handlers (sendError)
          if (!/^sendError|handleError|logError/i.test(procName)) {
            addFinding({
              kind: "crash-between-io-non-atomic",
              severity: "medium",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: `${first.node.boundary} // CRASH // ${second.node.boundary}`,
              detail: `Dual-write across two distinct I/O worlds (${first.node.boundary} then ${second.node.boundary}) without transactional outbox: process crash between I/O #1 and I/O #2 permanently diverges durable state from external delivery`,
              ...(prodWeight !== undefined ? { prodWeight } : {}),
              witness: { io1Committed: first.node.boundary, io2LostOnCrash: second.node.boundary },
            });
          }
        }
      }

      // --- 3. Unbounded Remote HTTP/RPC I/O Without Timeout / Deadline / Context / AbortSignal ---
      const procHasTimeoutParam = proc.params.some((p) => TIMEOUT_HINT_RE.test(p));
      const procHasTimeoutWrapper =
        calls.some(
          (other) =>
            TIMEOUT_HINT_RE.test(other.method) ||
            TIMEOUT_HINT_RE.test(other.boundary) ||
            ((other.method === "pipe" || other.receiver === "Effect") &&
              TIMEOUT_HINT_RE.test(other.argHint ?? "")),
        ) || internalCalls.some((ic) => TIMEOUT_HINT_RE.test(ic.proc));
      for (const c of calls) {
        if (!isRemoteNetworkCall(c)) continue;
        const hint = c.argHint ?? "";
        const hasTimeout =
          mod.hasClientTimeout === true ||
          procHasTimeoutParam ||
          procHasTimeoutWrapper ||
          TIMEOUT_HINT_RE.test(hint) ||
          TIMEOUT_HINT_RE.test(c.method) ||
          TIMEOUT_HINT_RE.test(c.boundary);
        if (!hasTimeout) {
          addFinding({
            kind: "unbounded-io-without-timeout",
            severity: "high",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: c.boundary,
            detail: `Remote network call ${c.boundary} has no timeout, deadline, context, or AbortSignal; link hang or TCP half-open will stall worker indefinitely`,
            ...(prodWeight !== undefined ? { prodWeight } : {}),
            witness: { boundary: c.boundary, timeoutConfigured: false },
          });
        }
      }

      // --- 4. Retry Loop Without Backoff / Jitter (Thundering Herd Amplifier) ---
      const hasBackoff =
        calls.some((c) => isBackoffCall(c)) ||
        internalCalls.some((ic) => classifyOperationSemantics(ic.proc) === "sleep" || /backoff|jitter/i.test(ic.proc));
      if (!hasBackoff) {
        const retryExtIo = calls.find(
          (c) =>
            c.inRetryLoop &&
            (isDbOrNetKind(classifyIOCall(c, hints)) || isRemoteNetworkCall(c)),
        );
        let retryBoundary = retryExtIo?.boundary;
        if (!retryBoundary) {
          const findSubIo = (procId: string, depth: number, visited: Set<string>): string | undefined => {
            if (depth > 2 || visited.has(procId)) return undefined;
            visited.add(procId);
            const sub = mod.procs[procId];
            if (!sub) return undefined;
            const subAll = collectCalls(sub);
            const subIo = subAll.ext.find(
              (sc) => isDbOrNetKind(classifyIOCall(sc, hints)) || isRemoteNetworkCall(sc),
            );
            if (subIo) return `${procId} -> ${subIo.boundary}`;
            for (const nested of subAll.internal) {
              const found = findSubIo(nested.proc, depth + 1, visited);
              if (found) return `${procId} -> ${found}`;
            }
            return undefined;
          };
          for (const ic of internalCalls) {
            if (!ic.inRetryLoop) continue;
            const found = findSubIo(ic.proc, 0, new Set([procName]));
            if (found) {
              retryBoundary = found;
              break;
            }
          }
        }
        if (retryBoundary) {
          const saturated = empirical?.poolSaturated ?? false;
          addFinding({
            kind: "retry-loop-without-backoff",
            severity: saturated ? "high" : "medium",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: retryBoundary,
            detail: saturated
              ? `Tight retry loop around ${retryBoundary} has no backoff/jitter while empirical DB pool is saturated (acquire p95=${empirical?.poolAcquireP95Ms ?? 0}ms, maxPending=${empirical?.poolMaxPending ?? 0}); contention retries will amplify thundering-herd lock/pool collapse`
              : `Tight retry loop around ${retryBoundary} has no delay, backoff, or jitter; transient contention or link blips will trigger immediate retry storm`,
            ...(prodWeight !== undefined ? { prodWeight } : {}),
            witness: {
              retryBoundary,
              hasBackoff: false,
              ...(saturated
                ? {
                    thunderingHerdRisk: true,
                    poolAcquireP95Ms: empirical?.poolAcquireP95Ms,
                    poolMaxPending: empirical?.poolMaxPending,
                  }
                : {}),
            },
          });
        }
      }

      // --- 5. DB Transaction Held Across Slow Remote HTTP/RPC Network Call ---
      const txCall = calls.find((c) => classifyOperationSemantics(c.method) === "tx_begin");
      if (txCall && !/outbox/i.test(procName + mod.owner)) {
        const slowNetCall = calls.find(
          (c) => c.receiver !== txCall.receiver && isRemoteNetworkCall(c),
        );
        if (slowNetCall) {
          addFinding({
            kind: "tx-held-across-slow-network",
            severity: "high",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: `${txCall.boundary} + ${slowNetCall.boundary}`,
            detail: `DB transaction (${txCall.boundary}) is paired with slow remote network I/O (${slowNetCall.boundary}); network jitter will hold scarce DB pool slots open and trigger pool exhaustion`,
            ...(prodWeight !== undefined ? { prodWeight } : {}),
            witness: {
              txBoundary: txCall.boundary,
              remoteBoundary: slowNetCall.boundary,
              ...(empirical?.poolMaxOpen !== undefined ? { poolMaxOpen: empirical.poolMaxOpen } : {}),
              ...(empirical?.poolAcquireP95Ms !== undefined ? { poolAcquireP95Ms: empirical.poolAcquireP95Ms } : {}),
            },
          });
        }
      }

      // --- 6. Configured Timeout Below Empirical Production p99 Tail Latency ---
      if (worstProdP99Ms !== undefined && worstProdP99Ms > 0) {
        for (const c of calls) {
          const isIo = isDbOrNetKind(classifyIOCall(c, hints)) || isRemoteNetworkCall(c);
          if (!isIo || !c.argHint) continue;
          const cfgMs = extractConfiguredTimeoutMs(c.argHint, mod.language);
          if (cfgMs !== null && cfgMs < worstProdP99Ms) {
            addFinding({
              kind: "timeout-below-prod-p99",
              severity: "high",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: c.boundary,
              detail: `Configured timeout (${cfgMs}ms) on ${c.boundary} is below empirical production p99 tail latency (${worstProdP99Ms}ms), guaranteeing tail timeout failures under load`,
              ...(prodWeight !== undefined ? { prodWeight } : {}),
              witness: {
                configuredTimeoutMs: cfgMs,
                observedP99Ms: worstProdP99Ms,
                deficitMs: Number((worstProdP99Ms - cfgMs).toFixed(1)),
              },
            });
          }
        }
      }

      // --- 7. Error-Path DB Pool Amplification (Cascade Collapse Feedback Loop) ---
      // When a DB operation fails (e.g. pool timeout or lock contention) and the catch/error branch
      // acquires another DB connection (reset/cleanup/status-update) without checking for pool/timeout
      // errors, every failing request doubles pool pressure and turns transient saturation into collapse.
      for (const c of calls) {
        if (c.inRetryLoop || !isDbAcquireExternal(c, hints)) continue;
        let errorStart: string | null = null;
        let stopSet: ReadonlySet<string> = new Set();

        // Python / TS try-catch errorNext branch
        if (c.errorNext !== c.normalNext) {
          const errNode = proc.nodes[c.errorNext];
          if (errNode && errNode.kind !== "exit_ok" && errNode.kind !== "exit_error") {
            errorStart = c.errorNext;
            stopSet = collectReachableNodeIds(proc, c.normalNext);
          }
        }
        // Go `if err != nil { ... }` branch immediately following a call with errorLocal
        if (!errorStart && c.errorLocal) {
          const nextNode = proc.nodes[c.normalNext];
          if (nextNode && nextNode.kind === "branch" && nextNode.cond.op === "bin") {
            const cond = nextNode.cond;
            const isErrVar =
              (cond.left.op === "local" && cond.left.name === c.errorLocal && cond.right.op === "lit" && cond.right.value === null) ||
              (cond.right.op === "local" && cond.right.name === c.errorLocal && cond.left.op === "lit" && cond.left.value === null);
            if (isErrVar && cond.kind === "!=") {
              errorStart = nextNode.trueNext;
              stopSet = collectReachableNodeIds(proc, nextNode.falseNext);
            } else if (isErrVar && cond.kind === "==") {
              errorStart = nextNode.falseNext;
              stopSet = collectReachableNodeIds(proc, nextNode.trueNext);
            }
          }
        }
        if (!errorStart) continue;
        const errDbBoundary = findDbAcquireInErrorBranch(mod, proc, errorStart, stopSet, hints);
        if (errDbBoundary) {
          const saturated = empirical?.poolSaturated ?? false;
          addFinding({
            kind: "error-path-pool-amplification",
            severity: saturated ? "high" : "medium",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: `${c.boundary} [on-error] -> ${errDbBoundary}`,
            detail: saturated
              ? `Error handler after DB failure (${c.boundary}) re-enters saturated DB pool via ${errDbBoundary} (acquire p95=${empirical?.poolAcquireP95Ms ?? 0}ms, maxPending=${empirical?.poolMaxPending ?? 0}) without pool/timeout guard; failing requests amplify pool collapse`
              : `Error handler after DB failure (${c.boundary}) performs another DB operation (${errDbBoundary}) without guarding against pool exhaustion or timeout errors`,
            ...(prodWeight !== undefined ? { prodWeight } : {}),
            witness: {
              primaryDbBoundary: c.boundary,
              errorPathDbBoundary: errDbBoundary,
              cascadeFeedbackLoop: true,
              ...(saturated
                ? {
                    poolAcquireP95Ms: empirical?.poolAcquireP95Ms,
                    poolMaxPending: empirical?.poolMaxPending,
                  }
                : {}),
            },
          });
        }
      }
      for (const ic of internalCalls) {
        if (ic.inRetryLoop || ic.errorNext === ic.normalNext) continue;
        const errNode = proc.nodes[ic.errorNext];
        if (!errNode || errNode.kind === "exit_ok" || errNode.kind === "exit_error") continue;
        const primaryDb = findInternalDbAcquire(mod, ic.proc, hints, 0, new Set([procName]));
        if (!primaryDb) continue;
        const stopSet = collectReachableNodeIds(proc, ic.normalNext);
        const errDbBoundary = findDbAcquireInErrorBranch(mod, proc, ic.errorNext, stopSet, hints);
        if (errDbBoundary) {
          const saturated = empirical?.poolSaturated ?? false;
          addFinding({
            kind: "error-path-pool-amplification",
            severity: saturated ? "high" : "medium",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: `${primaryDb} [on-error] -> ${errDbBoundary}`,
            detail: saturated
              ? `Error handler after DB call (${primaryDb}) re-enters saturated DB pool via ${errDbBoundary} (acquire p95=${empirical?.poolAcquireP95Ms ?? 0}ms, maxPending=${empirical?.poolMaxPending ?? 0}) without pool/timeout guard; failing requests amplify pool collapse`
              : `Error handler after DB call (${primaryDb}) performs another DB operation (${errDbBoundary}) without guarding against pool exhaustion or timeout errors`,
            ...(prodWeight !== undefined ? { prodWeight } : {}),
            witness: {
              primaryDbBoundary: primaryDb,
              errorPathDbBoundary: errDbBoundary,
              cascadeFeedbackLoop: true,
              ...(saturated
                ? {
                    poolAcquireP95Ms: empirical?.poolAcquireP95Ms,
                    poolMaxPending: empirical?.poolMaxPending,
                  }
                : {}),
            },
          });
        }
      }
    }
  }

  return {
    zeroCodeExecution: true,
    modulesSimulated: program.modules.size,
    procsSimulated,
    findings,
  };
}
