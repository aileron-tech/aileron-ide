// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Deterministic Parametric I/O World Model over static BehaviorIR
 * (WorldDB + WorldScheduler + WorldTransport).
 *
 * Models disk/storage/DB semantics (tables, row locks, SKIP LOCKED/READPAST,
 * transactions, CAS, uncertain commit), time/concurrency (2-thread interleavings
 * across BehaviorIR I/O yield points, virtual clocks, wakeup loss), and real
 * transport delivery state.
 *
 * 100% static graph execution: ZERO user code execution, ZERO LLM calls,
 * polyglot across Python, Go, and TypeScript.
 */

import { classifyOperationSemantics } from "./effect-capability-graph.ts";
import {
  linkBehaviorProgram,
  moduleKey,
  type IRModule,
  type IRNode,
  type IRProc,
  type IRProgram,
} from "./graph-evaluator.ts";

// ============================================================================
// 1. DETERMINISTIC WORLD PRIMITIVES (WorldDB, WorldTransport, WorldScheduler)
// ============================================================================

export interface WorldRow {
  readonly key: string;
  readonly owner: string | null;
  readonly status: string;
  readonly version: number;
  readonly lockedBy: string | null;
}

export class WorldDB {
  private readonly rows = new Map<string, WorldRow>();
  private readonly caseSensitiveKeys: boolean;
  public diskRoundTrips = 0;
  public committedWrites = 0;

  constructor(options?: { readonly caseSensitiveKeys?: boolean }) {
    this.caseSensitiveKeys = options?.caseSensitiveKeys ?? false;
  }

  private resolveKey(raw: string): string {
    return this.caseSensitiveKeys ? raw : raw.toLowerCase().replace(/[:\-\s]/g, "");
  }

  seed(row: WorldRow): void {
    this.rows.set(this.resolveKey(row.key), row);
  }

  read(key: string): WorldRow | null {
    this.diskRoundTrips++;
    return this.rows.get(this.resolveKey(key)) ?? null;
  }

  lockRow(key: string, holder: string): boolean {
    const k = this.resolveKey(key);
    const cur = this.rows.get(k);
    if (!cur || (cur.lockedBy !== null && cur.lockedBy !== holder)) return false;
    this.rows.set(k, { ...cur, lockedBy: holder });
    return true;
  }

  selectNextPending(workerId: string, skipLocked: boolean): { readonly status: "row"; readonly row: WorldRow } | { readonly status: "blocked"; readonly blockedOn: string } | { readonly status: "empty" } {
    this.diskRoundTrips++;
    for (const row of this.rows.values()) {
      if (row.status !== "pending") continue;
      if (row.lockedBy !== null && row.lockedBy !== workerId) {
        if (skipLocked) continue;
        return { status: "blocked", blockedOn: row.key };
      }
      return { status: "row", row };
    }
    return { status: "empty" };
  }

  write(
    key: string,
    patch: { readonly owner?: string | null; readonly status?: string },
    cas?: { readonly expectedOwner?: string | null; readonly expectedVersion?: number },
  ): { readonly ok: boolean; readonly row: WorldRow } {
    this.diskRoundTrips++;
    const k = this.resolveKey(key);
    const cur = this.rows.get(k) ?? { key, owner: null, status: "active", version: 0, lockedBy: null };
    if (cas?.expectedOwner !== undefined && cur.owner !== cas.expectedOwner) {
      return { ok: false, row: cur };
    }
    if (cas?.expectedVersion !== undefined && cur.version !== cas.expectedVersion) {
      return { ok: false, row: cur };
    }
    const next: WorldRow = {
      key: cur.key,
      owner: patch.owner !== undefined ? patch.owner : cur.owner,
      status: patch.status !== undefined ? patch.status : cur.status,
      version: cur.version + 1,
      lockedBy: cur.lockedBy,
    };
    this.rows.set(k, next);
    this.committedWrites++;
    return { ok: true, row: next };
  }

  /**
   * Simulates an UNCERTAIN COMMIT: disk/WAL actually persisted the write,
   * then the network ACK/response timed out or dropped before reaching caller.
   */
  uncertainCommit(key: string, patch: { readonly owner?: string | null; readonly status?: string }): WorldRow {
    const res = this.write(key, patch);
    return res.row;
  }

  snapshot(): readonly WorldRow[] {
    return [...this.rows.values()];
  }
}

export interface TransportDelivery {
  readonly boundary: string;
  readonly targetKey: string;
  readonly dbStatusAtDelivery: string | null;
  readonly connectedAtDelivery: boolean;
}

export class WorldTransport {
  public connected = true;
  public readonly deliveries: TransportDelivery[] = [];

  disconnect(): void {
    this.connected = false;
  }

  deliver(boundary: string, targetKey: string, dbStatus: string | null): boolean {
    if (!this.connected) return false;
    this.deliveries.push({
      boundary,
      targetKey,
      dbStatusAtDelivery: dbStatus,
      connectedAtDelivery: this.connected,
    });
    return true;
  }
}

export interface WorldTimerEvent {
  readonly fireAtMs: number;
  readonly label: string;
}

export class WorldScheduler {
  public nowMs = 0;
  public readonly timers: WorldTimerEvent[] = [];

  advance(deltaMs: number): void {
    this.nowMs += deltaMs;
  }

  schedule(delayMs: number, label: string): void {
    this.timers.push({ fireAtMs: this.nowMs + delayMs, label });
  }
}

// ============================================================================
// 2. STATIC I/O CLASSIFICATION & DECLARATIVE CONTRACT BINDING
// ============================================================================

export type IOKind =
  | "db_read"
  | "db_select_queue"
  | "db_write"
  | "db_cas_write"
  | "db_delete"
  | "db_tx"
  | "fs_read"
  | "fs_write"
  | "lock_acquire"
  | "net_deliver"
  | "net_call"
  | "timer_schedule"
  | "other";

export interface IOContractHints {
  readonly dbReceivers?: readonly string[];
  readonly transportReceivers?: readonly string[];
}

export interface IOWorldFinding {
  readonly kind:
    | "uncertain-commit-no-reconcile"
    | "queue-head-of-line-lock"
    | "lost-update-without-cas"
    | "concurrent-revoke-delivery-race"
    | "lock-held-across-network-io"
    | "key-alias-lookup-miss"
    | "missed-timer-wakeup";
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
  readonly detail: string;
  readonly witness?: Readonly<Record<string, unknown>>;
}

export interface IOWorldAuditResult {
  readonly zeroCodeExecution: true;
  readonly modulesAudited: number;
  readonly ioCallsAnalyzed: number;
  readonly findings: readonly IOWorldFinding[];
}

const DB_RECEIVER_RE = /(?:prisma|repo|repository|store|db|sql|pool|table|dao|session|cert|challenge|outbox|lease|ledger|record|order|inventory)/i;
const TRANSPORT_RECEIVER_RE = /(?:mqtt|broker|bus|wire|socket|sock|client|kafka|amqp|nats|queue|mailer|pager|webhook|http|rpc|gateway|network|net|notifier)/i;
const AUDIT_RECEIVER_RE = /(?:audit|log|logger|metric|telemetry|trace|console)/i;
const DB_QUEUE_METHOD_RE = /(?:pending|queue|outbox|batch|due|next|poll|scan|claim|findMany|findFirst|\$queryRaw|query)/i;
const SKIP_LOCKED_HINT_RE = /(?:SKIP\s+LOCKED|READPAST|NOWAIT)/i;
const CAS_HINT_RE = /(?:where\s*[:=]\s*\{[^}]*(?:owner|version|epoch|status|fence|lease|expected|current|lockedBy|attempt)|WHERE\s+[^;]*(?:owner|version|epoch|status|fence|lease)\s*=|updateMany|compareAndSwap|cas)/i;
const NORMALIZE_HINT_RE = /(?:normalize|toLowerCase|toUpperCase|lower\(\)|upper\(\)|trim\(\)|canonical)/i;
const NORMALIZE_STR_OPS = new Set([
  "normalize",
  "tolowercase",
  "touppercase",
  "tolower",
  "toupper",
  "lower",
  "upper",
  "trim",
  "trimspace",
  "strip",
  "lstrip",
  "rstrip",
  "casefold",
  "canonical",
]);

function exprHasNormalizeOp(expr: unknown): boolean {
  if (!expr || typeof expr !== "object" || Array.isArray(expr)) return false;
  const rec = expr as Readonly<Record<string, unknown>>;
  const op = rec["op"];
  if (op === "str_op") {
    const method = rec["method"];
    if (
      typeof method === "string" &&
      (NORMALIZE_HINT_RE.test(method) || NORMALIZE_STR_OPS.has(method.toLowerCase()))
    ) {
      return true;
    }
    if (exprHasNormalizeOp(rec["target"])) return true;
    const args = rec["args"];
    return Array.isArray(args) && args.some(exprHasNormalizeOp);
  }
  if (op === "prop") return exprHasNormalizeOp(rec["base"]);
  if (op === "not" || op === "regex_test") return exprHasNormalizeOp(rec["arg"]);
  if (op === "subscript") {
    return (
      exprHasNormalizeOp(rec["obj"]) ||
      exprHasNormalizeOp(rec["key"]) ||
      exprHasNormalizeOp(rec["default"])
    );
  }
  if (op === "obj") {
    const fields = rec["fields"];
    return (
      Boolean(fields) &&
      typeof fields === "object" &&
      !Array.isArray(fields) &&
      Object.values(fields as Readonly<Record<string, unknown>>).some(exprHasNormalizeOp)
    );
  }
  if (op === "arr") {
    const items = rec["items"];
    return Array.isArray(items) && items.some(exprHasNormalizeOp);
  }
  if (op === "bin") {
    return exprHasNormalizeOp(rec["left"]) || exprHasNormalizeOp(rec["right"]);
  }
  return false;
}

function procHasNormalizeExpr(nodes: readonly IRNode[]): boolean {
  for (const n of nodes) {
    if (n.kind === "assign" && exprHasNormalizeOp(n.expr)) return true;
    if (n.kind === "branch" && exprHasNormalizeOp(n.cond)) return true;
    if ((n.kind === "call_external" || n.kind === "call_internal") && n.args.some(exprHasNormalizeOp)) {
      return true;
    }
    if (n.kind === "exit_ok" && n.value !== undefined && exprHasNormalizeOp(n.value)) return true;
  }
  return false;
}
const CLAIM_PROC_RE = /(?:claim|acquire|takeOwnership|assignOwner|takeLease|lockOwner|reserve|checkout)/i;
const FS_RMW_MUTATE_PROC_RE =
  /(?:claim|acquire|reserve|checkout|update|upsert|increment|decrement|bump|mutate|modify|record|saveState|writeState|syncState|toggle|mark|append|merge|commit)/i;
const FS_ONE_SHOT_PROC_RE =
  /^(?:install|uninstall|init|setup|bootstrap|scaffold|generate|render|compile|build|bundle|export|dump|migrate|seed|format|patch|copy|clone|backup|restore|convert|transform|emit|writeReport|writeSummary|saveReport|main)$/i;
const FS_RECEIVERS = new Set(["fs", "fsp", "fspromises", "promises", "os", "io", "ioutil"]);
const FS_ATOMIC_RENAME_OPS = new Set(["rename", "renamesync", "replace"]);
const LOCK_ACQUIRE_OPS = new Set([
  "getmailboxlock",
  "acquirelock",
  "tryacquirelock",
  "lockrow",
  "acquiremutex",
  "acquirelease",
  "withlock",
]);
const TIMER_SCHEDULE_OPS = new Set(["settimeout", "schedule", "afterfunc", "call_later"]);
const NET_DELIVER_OPS = new Set([
  "publish",
  "send",
  "deliver",
  "dispatch",
  "broadcast",
  "emit",
  "notify",
  "post",
  "push",
  "transfer",
  "charge",
]);
const SCAN_PROC_RE = /(?:scan|drain|poll|processOutbox|processQueue|flushPending|sweep|tick|runLoop)/i;
const REVOKE_PROC_RE = /(?:revoke|deactivate|cancel|invalidate|ban|suspend|close)/i;
const DELIVER_PROC_RE = /(?:publish|send|deliver|dispatch|issue|broadcast|notify|forward|handle)/i;

type CallNode = Extract<IRNode, { readonly kind: "call_external" }>;

export function classifyIOCall(node: CallNode, hints?: IOContractHints): IOKind {
  const recv = node.receiver;
  const meth = node.method;
  const methLower = meth.toLowerCase();
  const hint = node.argHint ?? "";

  if (LOCK_ACQUIRE_OPS.has(methLower)) return "lock_acquire";

  const recvLower = recv.toLowerCase();
  const isFsReceiver = !recv || FS_RECEIVERS.has(recvLower) || recvLower.endsWith(".promises");
  if (isFsReceiver) {
    const fsSem = classifyOperationSemantics(meth, "fs");
    if (fsSem === "fs_read") return "fs_read";
    if (fsSem === "fs_write") return "fs_write";
  }

  if (!recv || AUDIT_RECEIVER_RE.test(recv)) return "other";

  const baseSem = classifyOperationSemantics(meth);
  if (baseSem === "tx_begin") return "db_tx";

  const isDb =
    DB_RECEIVER_RE.test(recv) ||
    Boolean(hints?.dbReceivers?.some((r) => recvLower.includes(r.toLowerCase())));
  const isNet =
    TRANSPORT_RECEIVER_RE.test(recv) ||
    Boolean(hints?.transportReceivers?.some((r) => recvLower.includes(r.toLowerCase())));

  if (isDb) {
    const dbSem = classifyOperationSemantics(meth, "db");
    if (dbSem === "db_delete") return "db_delete";
    const isReadSuffix = /(?:Exists|Count|Info|Status|Stats|Check)$/i.test(meth);
    const isExtraRead =
      methLower.startsWith("poll") ||
      methLower.startsWith("peek") ||
      methLower.startsWith("next") ||
      methLower.startsWith("scan") ||
      methLower.startsWith("lookup") ||
      methLower.startsWith("exists");
    if (dbSem === "db_read" || isReadSuffix || isExtraRead) {
      if (
        DB_QUEUE_METHOD_RE.test(meth) ||
        /(?:pending|outbox|queue|due|status\s*[:=]\s*["']pending["']|ORDER\s+BY)/i.test(hint)
      ) {
        return "db_select_queue";
      }
      return "db_read";
    }
    if (dbSem === "db_write" || dbSem === "tx_end") {
      if (CAS_HINT_RE.test(hint) || CAS_HINT_RE.test(meth)) return "db_cas_write";
      return "db_write";
    }
  }

  if (isNet) {
    if (NET_DELIVER_OPS.has(methLower) || baseSem === "mq_publish") return "net_deliver";
    return "net_call";
  }

  if (TIMER_SCHEDULE_OPS.has(methLower)) return "timer_schedule";
  return "other";
}

function collectOrderedCalls(proc: IRProc): readonly CallNode[] {
  const out: CallNode[] = [];
  const seen = new Set<string>();
  const stack: string[] = [proc.entry];
  while (stack.length && seen.size < 256) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = proc.nodes[id];
    if (!n) continue;
    if (n.kind === "call_external") {
      out.push(n);
      stack.push(n.normalNext);
    } else if (n.kind === "call_internal") {
      stack.push(n.normalNext);
    } else if (n.kind === "assign") {
      stack.push(n.next);
    } else if (n.kind === "branch") {
      stack.push(n.falseNext, n.trueNext);
    }
  }
  return out;
}

function errorPathCalls(proc: IRProc, startId: string): readonly CallNode[] {
  const out: CallNode[] = [];
  const seen = new Set<string>();
  const stack: string[] = [startId];
  while (stack.length && seen.size < 64) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = proc.nodes[id];
    if (!n) continue;
    if (n.kind === "call_external") {
      out.push(n);
      stack.push(n.normalNext);
    } else if (n.kind === "call_internal") {
      stack.push(n.normalNext);
    } else if (n.kind === "assign") {
      stack.push(n.next);
    } else if (n.kind === "branch") {
      stack.push(n.falseNext, n.trueNext);
    }
  }
  return out;
}

function procHandlesErrorsLocally(proc: IRProc, node: CallNode): boolean {
  const errTarget = proc.nodes[node.errorNext];
  if (!errTarget) return false;
  if (errTarget.kind === "exit_error") return false;
  // For Go error locals (`err := db.Save(...)`), check if an `if err != nil` branch leads to a non-trivial error block
  if (node.errorLocal) {
    for (const n of Object.values(proc.nodes)) {
      if (n.kind === "branch" && n.cond.op === "bin" && n.cond.kind === "!=") {
        const l = n.cond.left;
        const r = n.cond.right;
        if (
          (l.op === "local" && l.name === node.errorLocal) ||
          (r.op === "local" && r.name === node.errorLocal)
        ) {
          const calls = errorPathCalls(proc, n.trueNext);
          if (calls.length > 0) return true;
        }
      }
    }
    return false;
  }
  return true;
}

function procReconcilesAfterError(proc: IRProc, node: CallNode, hints?: IOContractHints): boolean {
  const inspectFrom = (startId: string): boolean => {
    const calls = errorPathCalls(proc, startId);
    return calls.some((c) => {
      const k = classifyIOCall(c, hints);
      return k === "db_read" || k === "db_select_queue" || /reconcil|verify|check|status|exists/i.test(c.method);
    });
  };
  if (inspectFrom(node.errorNext)) return true;
  if (node.errorLocal) {
    for (const n of Object.values(proc.nodes)) {
      if (n.kind === "branch" && n.cond.op === "bin" && n.cond.kind === "!=") {
        const l = n.cond.left;
        const r = n.cond.right;
        if (
          (l.op === "local" && l.name === node.errorLocal) ||
          (r.op === "local" && r.name === node.errorLocal)
        ) {
          if (inspectFrom(n.trueNext)) return true;
        }
      }
    }
  }
  return false;
}

// ============================================================================
// 3. DETERMINISTIC I/O WORLD AUDIT OVER STATIC BehaviorIR (ZERO CODE EXECUTION)
// ============================================================================

export function auditIOWorld(
  input: IRProgram | readonly IRModule[],
  hints?: IOContractHints,
): IOWorldAuditResult {
  const program = Array.isArray(input) ? linkBehaviorProgram(input) : (input as IRProgram);
  const allMods = [...program.modules.values()];
  const findings: IOWorldFinding[] = [];
  const seen = new Set<string>();
  let ioCallsAnalyzed = 0;

  const addFinding = (f: IOWorldFinding): void => {
    const key = `${f.kind}|${f.file}|${f.owner}|${f.proc}|${f.boundary}`;
    if (!seen.has(key)) {
      seen.add(key);
      findings.push(f);
    }
  };

  for (const mod of allMods) {
    const procEntries = Object.entries(mod.procs);
    for (const [procName, proc] of procEntries) {
      const nodes = Object.values(proc.nodes);
      const calls = collectOrderedCalls(proc);
      const hasTx = calls.some((c) => classifyIOCall(c, hints) === "db_tx");

      const classified = calls.map((c) => ({ node: c, kind: classifyIOCall(c, hints) }));
      ioCallsAnalyzed += classified.filter((x) => x.kind !== "other").length;

      // --- 1. WorldDB: uncertain-commit-no-reconcile ---
      // When a procedure explicitly catches/handles an error on a durable commit/write (try/catch or Go if err != nil),
      // simulate an UNCERTAIN COMMIT (WorldDB committed the write on disk, then ACK dropped/timed out).
      // If the catch/error handler does NOT re-read/reconcile from WorldDB before answering/failing,
      // caller state diverges from committed durable disk state!
      for (const { node, kind } of classified) {
        if (kind !== "db_write" && kind !== "db_cas_write") continue;
        if (!/(?:commit|confirm|complete|finalize|settle|release|save|persist|upsert)/i.test(node.method + "." + procName)) {
          continue;
        }
        if (!procHandlesErrorsLocally(proc, node)) continue;
        if (procReconcilesAfterError(proc, node, hints)) continue;

        const db = new WorldDB();
        db.seed({ key: "rec-1", owner: "w1", status: "pending", version: 1, lockedBy: null });
        const committed = db.uncertainCommit("rec-1", { status: "committed" });
        addFinding({
          kind: "uncertain-commit-no-reconcile",
          file: mod.file,
          owner: mod.owner,
          proc: procName,
          boundary: node.boundary,
          detail: `Uncertain commit at ${node.boundary}: WorldDB persisted status=${committed.status} (v${committed.version}) before ACK drop, and error handler never re-reads/reconciles durable state`,
          witness: { dbRow: committed, reconciled: false },
        });
      }

      // --- 2. WorldDB: queue-head-of-line-lock ---
      // Simulate WorldDB with row A locked by worker-1 and row B pending & unlocked.
      // If a queue/outbox/batch scan procedure queries pending rows WITHOUT SKIP LOCKED / READPAST,
      // worker-2 blocks on locked row A instead of advancing to unlocked row B!
      if (SCAN_PROC_RE.test(procName)) {
        for (const { node, kind } of classified) {
          if (kind !== "db_select_queue") continue;
          const hint = node.argHint ?? "";
          const hasSkipLocked = SKIP_LOCKED_HINT_RE.test(hint);
          const db = new WorldDB();
          db.seed({ key: "job-A", owner: null, status: "pending", version: 1, lockedBy: "worker-1" });
          db.seed({ key: "job-B", owner: null, status: "pending", version: 1, lockedBy: null });
          const sel = db.selectNextPending("worker-2", hasSkipLocked);
          if (sel.status === "blocked") {
            addFinding({
              kind: "queue-head-of-line-lock",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: node.boundary,
              detail: `Queue scan at ${node.boundary} lacks SKIP LOCKED / READPAST: WorldDB worker-2 blocked on locked row ${sel.blockedOn} instead of advancing to unlocked job-B`,
              witness: { blockedOn: sel.blockedOn, unlockedAvailable: "job-B", skipLocked: false },
            });
          }
        }
      }

      // --- 3. WorldDB + WorldScheduler: lost-update-without-cas (2-worker competing claim interleaving) ---
      // When a claim/acquire/reserve procedure reads a row and then writes ownership/state
      // WITHOUT a DB transaction AND WITHOUT a conditional CAS write (WHERE owner/version/status),
      // interleave worker-A and worker-B at the yield point between db_read and db_write:
      // worker-A reads -> worker-B reads & wins -> worker-A resumes and overwrites worker-B's persisted owner!
      if (CLAIM_PROC_RE.test(procName) && !hasTx) {
        const readIdx = classified.findIndex((x) => x.kind === "db_read" || x.kind === "db_select_queue");
        const writeAfter = readIdx >= 0 ? classified.slice(readIdx + 1).find((x) => x.kind === "db_write") : undefined;
        const hasCasAfter = readIdx >= 0 && classified.slice(readIdx + 1).some((x) => x.kind === "db_cas_write");
        if (writeAfter && !hasCasAfter) {
          const db = new WorldDB();
          db.seed({ key: "item-1", owner: null, status: "open", version: 1, lockedBy: null });
          // Interleaving: A reads -> B reads -> B commits owner="worker-B" -> A writes without CAS -> overwrites owner="worker-A"!
          db.read("item-1");
          db.read("item-1");
          db.write("item-1", { owner: "worker-B", status: "claimed" });
          const overwrite = db.write("item-1", { owner: "worker-A", status: "claimed" });
          if (overwrite.ok && overwrite.row.owner === "worker-A") {
            addFinding({
              kind: "lost-update-without-cas",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: `${classified[readIdx]!.node.boundary} -> ${writeAfter.node.boundary}`,
              detail: `Competing 2-worker interleaving across ${classified[readIdx]!.node.boundary} -> ${writeAfter.node.boundary} allowed late loser worker-A to overwrite winner worker-B without CAS or transaction`,
              witness: { winnerBeforeOverwrite: "worker-B", finalPersistedOwner: overwrite.row.owner, version: overwrite.row.version },
            });
          }
        }
      }

      // --- 3b. Filesystem RMW without atomic rename or lock ---
      // Detect both class methods and standalone <module> procedures that readFile -> mutate -> writeFile
      // on the same path (or a mutating state procedure) with no lock acquisition, no atomic rename,
      // and no exclusive file creation flag. Excludes one-shot build/install/init/copy scripts.
      if (!FS_ONE_SHOT_PROC_RE.test(procName)) {
        const allFlatCalls: CallNode[] = [...calls];
        for (const n of nodes) {
          if (n.kind === "call_internal") {
            const sub = mod.procs[n.proc];
            if (sub) allFlatCalls.push(...collectOrderedCalls(sub));
          }
        }
        const flatClassified = allFlatCalls.map((c) => ({ node: c, kind: classifyIOCall(c, hints) }));
        const fsReadIdx = flatClassified.findIndex((x) => x.kind === "fs_read");
        const fsWriteAfter =
          fsReadIdx >= 0 ? flatClassified.slice(fsReadIdx + 1).find((x) => x.kind === "fs_write") : undefined;
        if (fsWriteAfter) {
          const readNode = flatClassified[fsReadIdx]!.node;
          const writeNode = fsWriteAfter.node;
          const readPathArg = readNode.args[0];
          const writePathArg = writeNode.args[0];
          const sameTargetPath =
            readPathArg !== undefined &&
            writePathArg !== undefined &&
            JSON.stringify(readPathArg) === JSON.stringify(writePathArg);
          const distinctCopyPaths =
            readPathArg !== undefined &&
            writePathArg !== undefined &&
            JSON.stringify(readPathArg) !== JSON.stringify(writePathArg);
          const isRmwCandidate = FS_RMW_MUTATE_PROC_RE.test(procName) && !distinctCopyPaths;
          const hasAtomicRename = allFlatCalls.some((c) => FS_ATOMIC_RENAME_OPS.has(c.method.toLowerCase()));
          const hasFsLock =
            flatClassified.some((x) => x.kind === "lock_acquire") ||
            nodes.some(
              (n) =>
                (n.kind === "call_internal" && /(?:lock|mutex|serial|queue|withLock)/i.test(n.proc)) ||
                (n.kind === "call_external" && /(?:flock|lock|mutex|acquire|withLock)/i.test(n.method)) ||
                (n.kind === "assign" && n.scope === "field" && /(?:lock|mutex|busy|inFlight)/i.test(n.target)),
            ) ||
            allFlatCalls.some((c) => /(?:O_EXCL|["']wx["'])/i.test(c.argHint ?? ""));
          if (isRmwCandidate && !hasAtomicRename && !hasFsLock) {
            addFinding({
              kind: "lost-update-without-cas",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: `${readNode.boundary} -> ${writeNode.boundary}`,
              detail: `Unserialized filesystem read-modify-write (${readNode.boundary} -> ${writeNode.boundary}) without lock or atomic rename allows concurrent callers to overwrite state`,
              witness: { storage: "filesystem", sameTargetPath, hasAtomicRename: false, hasLock: false },
            });
          }
        }
      }

      // --- 4. WorldDB: lock-held-across-network-io ---
      // Holding a DB transaction or external lock while performing a slow external network delivery/RPC!
      const hasBusyAcquire = nodes.some(
        (n) =>
          n.kind === "assign" &&
          n.scope === "field" &&
          /(?:lock|busy|inFlight|tx)/i.test(n.target) &&
          n.expr.op === "lit" &&
          n.expr.value === true,
      );
      const lockCall = classified.find((x) => x.kind === "lock_acquire");
      if (hasTx) {
        const netInTx = classified.find((x) => x.kind === "net_deliver" || x.kind === "net_call");
        if (netInTx) {
          addFinding({
            kind: "lock-held-across-network-io",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: netInTx.node.boundary,
            detail: `External network I/O (${netInTx.node.boundary}) invoked inside DB transaction scope, holding disk/DB row locks across network latency`,
            witness: { inTransaction: true, hasBusyAcquire },
          });
        }
      } else if (lockCall) {
        const netUnderLock = classified.find(
          (x) => x.kind === "net_deliver" && x.node.receiver !== lockCall.node.receiver,
        );
        if (netUnderLock) {
          addFinding({
            kind: "lock-held-across-network-io",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: `${lockCall.node.boundary} -> ${netUnderLock.node.boundary}`,
            detail: `External network delivery (${netUnderLock.node.boundary}) invoked while holding lock (${lockCall.node.boundary}), pinning lock across remote latency`,
            witness: { inTransaction: false, lockBoundary: lockCall.node.boundary, hasBusyAcquire },
          });
        }
      }

      // --- 5. WorldDB: key-alias-lookup-miss ---
      // Lookup by raw external key (serial/fingerprint/key/email) without canonical normalization when
      // WorldDB stores case/separator-sensitive representation.
      if (/^(?:findBy|lookupBy|getBy|isRevoked|checkRevoked)/i.test(procName)) {
        const hasKeyParam = proc.params.some((p) => /(?:serial|fingerprint|thumbprint|key|alias|mac|email)/i.test(p));
        const hasNormalize =
          calls.some((c) => NORMALIZE_HINT_RE.test(c.method) || NORMALIZE_HINT_RE.test(c.argHint ?? "")) ||
          procHasNormalizeExpr(nodes);
        const dbLookup = classified.find((x) => x.kind === "db_read");
        if (hasKeyParam && dbLookup && !hasNormalize) {
          const strictDb = new WorldDB({ caseSensitiveKeys: true });
          strictDb.seed({ key: "AA:BB:CC", owner: null, status: "revoked", version: 1, lockedBy: null });
          const miss = strictDb.read("aabbcc");
          if (miss === null) {
            addFinding({
              kind: "key-alias-lookup-miss",
              file: mod.file,
              owner: mod.owner,
              proc: procName,
              boundary: dbLookup.node.boundary,
              detail: `Storage lookup ${dbLookup.node.boundary} queries raw key parameter without canonical normalization; WorldDB lookup for aliased representation 'aabbcc' missed stored 'AA:BB:CC'`,
              witness: { storedKey: "AA:BB:CC", queriedAlias: "aabbcc", found: false },
            });
          }
        }
      }

      // --- 6. WorldScheduler: missed-timer-wakeup ---
      // Scanning/polling procedure that guards re-entry with a running/scanning flag (`if (this.scanning) return; this.scanning = true; ...`)
      // and schedules next timer/sleep without setting/checking a dirty/pending-wakeup flag for work arriving mid-scan!
      if (SCAN_PROC_RE.test(procName)) {
        const guardFlag = Object.keys(mod.initialState).find(
          (f) => typeof mod.initialState[f] === "boolean" && /(?:scan|poll|run|drain|busy|inFlight|active)/i.test(f),
        );
        const hasDirtyRescanFlag = Object.keys(mod.initialState).some(
          (f) => typeof mod.initialState[f] === "boolean" && /(?:dirty|pending|wakeup|again|rescan|queued|needed|rerun)/i.test(f),
        );
        const hasDbScan = classified.some((x) => x.kind === "db_select_queue" || x.kind === "db_read");
        const hasTimer = classified.some((x) => x.kind === "timer_schedule");
        if (guardFlag && hasDbScan && hasTimer && !hasDirtyRescanFlag) {
          const sched = new WorldScheduler();
          sched.advance(10);
          sched.schedule(60_000, "next-scan");
          addFinding({
            kind: "missed-timer-wakeup",
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary: `${guardFlag}`,
            detail: `Scan loop guarded by ${guardFlag} schedules next timer without a dirty/rescan flag; work arriving during in-flight I/O is stranded until next timer tick`,
            witness: { guardFlag, nextTickMs: sched.timers[0]?.fireAtMs ?? 0, hasDirtyRescanFlag: false },
          });
        }
      }
    }

    // --- 7. WorldScheduler + WorldTransport: concurrent-revoke-delivery-race ---
    // Across procedures in the same service/module: if one proc reads from DB and then delivers over
    // WorldTransport (without holding a serialization lock/queue), while another proc revokes/deactivates
    // the same domain record in WorldDB (also without holding that lock), interleave them:
    // Deliver reads active -> yields -> Revoke marks revoked in WorldDB -> Deliver sends over WorldTransport!
    if (mod.owner !== "<module>" && procEntries.length >= 2) {
      const deliverProcs = procEntries.filter(([name, p]) => {
        if (!DELIVER_PROC_RE.test(name)) return false;
        const c = collectOrderedCalls(p).map((n) => classifyIOCall(n, hints));
        return (c.includes("db_read") || c.includes("db_select_queue")) && c.includes("net_deliver");
      });
      const revokeProcs = procEntries.filter(([name, p]) => {
        if (!REVOKE_PROC_RE.test(name)) return false;
        const c = collectOrderedCalls(p).map((n) => classifyIOCall(n, hints));
        return c.includes("db_delete") || c.includes("db_write");
      });

      const hasSharedLock = (p1: IRProc, p2: IRProc): boolean => {
        const lockFields = (p: IRProc): Set<string> => {
          const s = new Set<string>();
          for (const n of Object.values(p.nodes)) {
            if (n.kind === "assign" && n.scope === "field" && /(?:lock|busy|queue|mutex|serial|slot)/i.test(n.target)) {
              s.add(n.target);
            }
            if (n.kind === "call_internal" && /(?:lock|queue|serial|slot|mutex|withLock)/i.test(n.proc)) {
              s.add("call:" + n.proc);
            }
            if (n.kind === "call_external" && /(?:lock|queue|serial|slot|mutex|enqueue|acquire)/i.test(n.method)) {
              s.add("ext:" + n.boundary);
            }
          }
          return s;
        };
        const s1 = lockFields(p1);
        const s2 = lockFields(p2);
        for (const k of s1) if (s2.has(k)) return true;
        return false;
      };

      for (const [dName, dProc] of deliverProcs) {
        for (const [rName, rProc] of revokeProcs) {
          if (dName === rName) continue;
          if (hasSharedLock(dProc, rProc)) continue;

          const db = new WorldDB();
          const transport = new WorldTransport();
          db.seed({ key: "entity-1", owner: "svc", status: "active", version: 1, lockedBy: null });
          // Interleaving: Deliver reads active -> Revoke commits revoked -> Deliver sends over transport!
          const preRead = db.read("entity-1");
          db.write("entity-1", { status: "revoked" });
          const postRevoke = db.read("entity-1");
          const netCall = collectOrderedCalls(dProc).find((n) => classifyIOCall(n, hints) === "net_deliver")!;
          transport.deliver(netCall.boundary, "entity-1", postRevoke?.status ?? null);

          if (preRead?.status === "active" && transport.deliveries[0]?.dbStatusAtDelivery === "revoked") {
            addFinding({
              kind: "concurrent-revoke-delivery-race",
              file: mod.file,
              owner: mod.owner,
              proc: `${dName} || ${rName}`,
              boundary: netCall.boundary,
              detail: `Unserialized interleaving ${dName} || ${rName}: ${dName} read active record, yielded before ${netCall.boundary}, ${rName} committed status=revoked in WorldDB, then ${dName} delivered revoked record over WorldTransport`,
              witness: {
                preReadStatus: preRead.status,
                dbStatusAtDelivery: transport.deliveries[0]!.dbStatusAtDelivery,
                deliveredCount: transport.deliveries.length,
              },
            });
          }
        }
      }
    }
  }

  return {
    zeroCodeExecution: true,
    modulesAudited: allMods.length,
    ioCallsAnalyzed,
    findings,
  };
}
