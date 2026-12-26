// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Dynamic WorldDB Fault-Harness Bridge (Zero-Adapter DB/ORM/Repository Witness).
 * Dynamically proves or refutes Stage 1 static WorldDB hotspots in <15 ms:
 *   1. uncertain-commit-no-reconcile  (commits row + throws ACK-drop ETIMEDOUT/ECONNRESET/P1001)
 *   2. key-alias-lookup-miss          (seeds canonical key + probes case/delimiter/whitespace aliases)
 *   3. error-path-pool-amplification  (throws P2024/PoolExhaustedError and counts catch-path DB queries)
 *
 * Strictly generic, zero proprietary names, ASCII-only, zero TypeScript `any`, 100% local. */
import { performance } from "node:perf_hooks";
import { classifyOperationSemantics } from "./effect-capability-graph.ts";

export type WorldDbFaultMode =
  | "uncertain-commit-no-reconcile"
  | "key-alias-lookup-miss"
  | "error-path-pool-amplification";

export type WorldDbOperationKind =
  | "read"
  | "write"
  | "delete"
  | "transaction"
  | "raw"
  | "other";

export type WorldDbVerdictStatus = "confirmed" | "refuted" | "inconclusive";

export interface WorldDbHotspotRef {
  readonly file: string;
  readonly method: string;
  readonly line?: number;
  readonly detail?: string;
}

export interface WorldDbTraceEvent {
  readonly seq: number;
  readonly model: string;
  readonly method: string;
  readonly kind: WorldDbOperationKind;
  readonly lookupKeys: readonly string[];
  readonly outcome: "ok" | "fault-injected" | "error";
  readonly faultCode?: string;
  readonly persistedBeforeFault?: boolean;
  readonly elapsedMs: number;
}

export interface WorldDbFaultError extends Error {
  readonly code: string;
  readonly retryable: boolean;
}

export interface WorldDbFaultProxyOptions {
  readonly mode: WorldDbFaultMode;
  readonly seedRecords?: Readonly<
    Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
  >;
  readonly ackDropErrorCode?: "ETIMEDOUT" | "ECONNRESET" | "P1001";
  readonly poolErrorCode?: "P2024" | "PoolExhaustedError";
  readonly faultOnWriteOrdinal?: number;
  readonly exactKeyMatching?: boolean;
  readonly keyFields?: readonly string[];
}

export interface WorldDbFaultProxyHandle {
  readonly proxy: Record<string, unknown>;
  readonly trace: readonly WorldDbTraceEvent[];
  getStoreSnapshot(): Readonly<
    Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
  >;
  seed(model: string, key: string, record: Readonly<Record<string, unknown>>): void;
  getCommittedWriteCount(): number;
  getPostFaultReadCount(): number;
  getPostFaultWriteCount(): number;
  getPostFaultOpCount(): number;
  wasFaultInjected(): boolean;
  reset(clearStore?: boolean): void;
}

export interface WorldDbAliasProbe {
  readonly canonicalKey: string;
  readonly aliases: readonly string[];
  readonly model?: string;
  readonly keyField?: string;
  readonly seedRecord?: Readonly<Record<string, unknown>>;
}

export interface WorldDbInvokeContext {
  readonly mode: WorldDbFaultMode;
  readonly probeKey?: string;
  readonly handle: WorldDbFaultProxyHandle;
}

export interface WorldDbReconciliationCheckContext {
  readonly returned: unknown;
  readonly threw: boolean;
  readonly errorMessage?: string;
  readonly handle: WorldDbFaultProxyHandle;
}

export interface WorldDbWitnessRequest {
  readonly mode: WorldDbFaultMode;
  readonly hotspot?: WorldDbHotspotRef;
  readonly invoke: (
    dbProxy: Record<string, unknown>,
    context: WorldDbInvokeContext,
  ) => Promise<unknown> | unknown;
  readonly proxyOptions?: Omit<WorldDbFaultProxyOptions, "mode">;
  readonly aliasProbe?: WorldDbAliasProbe;
  readonly isReconciledResult?: (context: WorldDbReconciliationCheckContext) => boolean;
  readonly maxAllowedPostFaultOpsOnPoolError?: number;
}

export interface WorldDbWitnessMetrics {
  readonly totalDbOps: number;
  readonly committedWrites: number;
  readonly faultInjected: boolean;
  readonly postFaultReads: number;
  readonly postFaultWrites: number;
  readonly postFaultTotalOps: number;
  readonly canonicalHit?: boolean;
  readonly aliasHits?: number;
  readonly aliasMisses?: number;
  readonly missedAliases?: readonly string[];
}

export interface WorldDbWitnessVerdict {
  readonly mode: WorldDbFaultMode;
  readonly status: WorldDbVerdictStatus;
  readonly confirmedDefect: boolean;
  readonly refutedStaticFp: boolean;
  readonly reason: string;
  readonly elapsedMs: number;
  readonly hotspot?: WorldDbHotspotRef;
  readonly metrics: WorldDbWitnessMetrics;
  readonly trace: readonly WorldDbTraceEvent[];
}

export interface WorldDbAutoTargetRequest {
  readonly mode: WorldDbFaultMode;
  readonly moduleExports: Readonly<Record<string, unknown>>;
  readonly methodName: string;
  readonly className?: string;
  readonly sampleArgs?: readonly unknown[];
  readonly hotspot?: WorldDbHotspotRef;
  readonly proxyOptions?: Omit<WorldDbFaultProxyOptions, "mode">;
  readonly aliasProbe?: WorldDbAliasProbe;
}

const DEFAULT_KEY_FIELDS: readonly string[] = [
  "id",
  "key",
  "fingerprint",
  "serialNumber",
  "deviceSerialNumber",
  "code",
  "token",
  "email",
  "slug",
  "name",
];

const EXTRA_WRITE_OPS = new Set(["store", "add", "replace", "merge", "put", "set", "commit"]);
const EXTRA_READ_OPS = new Set(["has", "find"]);
const EXTRA_DELETE_OPS = new Set(["del", "clear", "destroy"]);

const DIRECT_ROOT_METHODS = new Set<string>([
  "save",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "safeUpsert",
  "insert",
  "put",
  "set",
  "write",
  "persist",
  "find",
  "findUnique",
  "findFirst",
  "findMany",
  "findById",
  "findByKey",
  "findByFingerprint",
  "findBySerialNumber",
  "findByCode",
  "get",
  "has",
  "exists",
  "count",
  "list",
  "delete",
  "deleteMany",
  "remove",
  "clear",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyMethod(method: string): WorldDbOperationKind {
  const lower = method.toLowerCase();
  const sem = classifyOperationSemantics(method, "db");
  if (sem === "tx_begin") return "transaction";
  if (sem === "db_delete" || EXTRA_DELETE_OPS.has(lower)) return "delete";
  if (EXTRA_WRITE_OPS.has(lower) || /^add[A-Z]/.test(method)) return "write";
  if (EXTRA_READ_OPS.has(lower) || sem === "db_read") return "read";
  if (sem === "db_write") return "write";
  return "other";
}

function isDirectRootMethod(prop: string): boolean {
  if (DIRECT_ROOT_METHODS.has(prop)) return true;
  if (/^(?:findBy|getBy|add|save|upsert|update|delete|remove)[A-Z]/.test(prop)) {
    return true;
  }
  return false;
}

function createFaultError(code: string, message: string, retryable: boolean): WorldDbFaultError {
  const err = new Error(message);
  Object.defineProperty(err, "code", { value: code, enumerable: true });
  Object.defineProperty(err, "retryable", { value: retryable, enumerable: true });
  err.name = code === "PoolExhaustedError" ? "PoolExhaustedError" : "WorldDbFaultError";
  return err as WorldDbFaultError;
}

function clonePlain(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => clonePlain(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = clonePlain(v);
  }
  return out;
}

function extractKeyFromRecord(
  record: Readonly<Record<string, unknown>>,
  keyFields: readonly string[],
): string | null {
  for (const field of keyFields) {
    const val = record[field];
    if (typeof val === "string" && val.length > 0) return val;
    if (typeof val === "number") return String(val);
  }
  for (const val of Object.values(record)) {
    if (typeof val === "string" && val.length > 0) return val;
    if (typeof val === "number") return String(val);
    if (isRecord(val)) {
      const nested = extractKeyFromRecord(val, keyFields);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function extractKeysFromValue(
  val: unknown,
  keyFields: readonly string[],
  out: string[],
): void {
  if (typeof val === "string" && val.length > 0) {
    out.push(val);
    return;
  }
  if (typeof val === "number") {
    out.push(String(val));
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      extractKeysFromValue(item, keyFields, out);
    }
    return;
  }
  if (isRecord(val)) {
    if ("equals" in val) {
      extractKeysFromValue(val.equals, keyFields, out);
      return;
    }
    if ("in" in val && Array.isArray(val.in)) {
      extractKeysFromValue(val.in, keyFields, out);
      return;
    }
    if (Array.isArray(val.OR)) {
      extractKeysFromValue(val.OR, keyFields, out);
      return;
    }
    if (Array.isArray(val.AND)) {
      extractKeysFromValue(val.AND, keyFields, out);
      return;
    }
    for (const field of keyFields) {
      if (field in val) {
        extractKeysFromValue(val[field], keyFields, out);
      }
    }
    if (out.length === 0) {
      for (const [k, nestedVal] of Object.entries(val)) {
        if (k === "mode") continue;
        extractKeysFromValue(nestedVal, keyFields, out);
      }
    }
  }
}

function extractLookupQuery(
  args: readonly unknown[],
  keyFields: readonly string[],
): {
  readonly keys: readonly string[];
  readonly whereClause: Readonly<Record<string, unknown>> | null;
} {
  if (args.length === 0) {
    return { keys: [], whereClause: null };
  }
  const first = args[0];
  if (typeof first === "string" || typeof first === "number") {
    const keys = [String(first)];
    if (typeof args[1] === "string" || typeof args[1] === "number") {
      keys.push(String(args[1]));
    }
    return { keys, whereClause: null };
  }
  if (isRecord(first)) {
    const where = isRecord(first.where) ? first.where : first;
    const keys: string[] = [];
    for (const field of keyFields) {
      if (field in where) {
        extractKeysFromValue(where[field], keyFields, keys);
      }
    }
    if (keys.length === 0) {
      extractKeysFromValue(where, keyFields, keys);
    }
    return { keys: [...new Set(keys)], whereClause: where };
  }
  return { keys: [], whereClause: null };
}

function normalizeForLooseMatch(raw: string): string {
  return raw.trim().toLowerCase().replace(/[:\-\s]/g, "");
}

function matchesValue(stored: unknown, query: unknown, exactKeyMatching: boolean): boolean {
  if (stored === query) return true;
  if (!exactKeyMatching && typeof stored === "string" && typeof query === "string") {
    return normalizeForLooseMatch(stored) === normalizeForLooseMatch(query);
  }
  return false;
}

function matchesWhereClause(
  row: Readonly<Record<string, unknown>>,
  where: Readonly<Record<string, unknown>>,
  exactKeyMatching: boolean,
): boolean {
  const entries = Object.entries(where);
  if (entries.length === 0) return true;
  for (const [field, expected] of entries) {
    if (expected === undefined) continue;
    if (field === "OR" && Array.isArray(expected)) {
      const anyBranch = expected.some(
        (branch) => isRecord(branch) && matchesWhereClause(row, branch, exactKeyMatching),
      );
      if (!anyBranch) return false;
      continue;
    }
    if (field === "AND" && Array.isArray(expected)) {
      const allBranches = expected.every(
        (branch) => isRecord(branch) && matchesWhereClause(row, branch, exactKeyMatching),
      );
      if (!allBranches) return false;
      continue;
    }
    if (isRecord(expected)) {
      const insensitive = expected.mode === "insensitive";
      if ("equals" in expected) {
        if (insensitive && typeof row[field] === "string" && typeof expected.equals === "string") {
          if (row[field].toLowerCase() !== expected.equals.toLowerCase()) return false;
        } else if (!matchesValue(row[field], expected.equals, exactKeyMatching)) {
          return false;
        }
        continue;
      }
      if ("in" in expected && Array.isArray(expected.in)) {
        const hit = expected.in.some((candidate) => {
          if (insensitive && typeof row[field] === "string" && typeof candidate === "string") {
            return row[field].toLowerCase() === candidate.toLowerCase();
          }
          return matchesValue(row[field], candidate, exactKeyMatching);
        });
        if (!hit) return false;
        continue;
      }
      // Composite unique key (e.g. Prisma `where: { tenantId_code: { tenantId, code } }`)
      if (!matchesWhereClause(row, expected, exactKeyMatching)) return false;
      continue;
    }
    if (!matchesValue(row[field], expected, exactKeyMatching)) return false;
  }
  return true;
}

function extractWritePayload(
  method: string,
  args: readonly unknown[],
  keyFields: readonly string[],
  seq: number,
): { readonly key: string; readonly record: Record<string, unknown>; readonly lookupKeys: readonly string[] } {
  const first = args[0];
  const second = args[1];

  if ((typeof first === "string" || typeof first === "number") && second !== undefined) {
    const key = String(first);
    const rec: Record<string, unknown> = isRecord(second)
      ? (clonePlain(second) as Record<string, unknown>)
      : { value: clonePlain(second) };
    if (rec.id === undefined && rec.key === undefined) {
      rec.key = key;
    }
    const lookupKeys = [key];
    const recId = typeof rec.id === "string" ? rec.id : null;
    if (recId !== null && recId !== key) lookupKeys.push(recId);
    return { key, record: rec, lookupKeys };
  }

  if (isRecord(first)) {
    const where = isRecord(first.where) ? first.where : null;
    const data = isRecord(first.data) ? first.data : null;
    const create = isRecord(first.create) ? first.create : null;
    const update = isRecord(first.update) ? first.update : null;

    if (where !== null || data !== null || create !== null || update !== null) {
      const merged: Record<string, unknown> = {
        ...(where ? (clonePlain(where) as Record<string, unknown>) : {}),
        ...(create ? (clonePlain(create) as Record<string, unknown>) : {}),
        ...(update ? (clonePlain(update) as Record<string, unknown>) : {}),
        ...(data ? (clonePlain(data) as Record<string, unknown>) : {}),
      };
      const key =
        (where ? extractKeyFromRecord(where, keyFields) : null) ??
        extractKeyFromRecord(merged, keyFields) ??
        `row-${seq}`;
      if (merged.id === undefined) merged.id = key;
      return { key, record: merged, lookupKeys: [key] };
    }

    const cloned = clonePlain(first) as Record<string, unknown>;
    const key = extractKeyFromRecord(cloned, keyFields) ?? `row-${seq}`;
    if (cloned.id === undefined) cloned.id = key;
    return { key, record: cloned, lookupKeys: [key] };
  }

  const fallbackKey = `${method}-row-${seq}`;
  return { key: fallbackKey, record: { id: fallbackKey, rawArgs: args.map(clonePlain) }, lookupKeys: [fallbackKey] };
}

/**
 * Builds a zero-adapter in-memory DB/ORM/Repository/KV Auto-Proxy that tracks
 * every operation and deterministically injects WorldDB faults.
 */
export function createWorldDbFaultProxy(
  options: WorldDbFaultProxyOptions,
): WorldDbFaultProxyHandle {
  const exactKeyMatching = options.exactKeyMatching ?? true;
  const keyFields = options.keyFields ?? DEFAULT_KEY_FIELDS;
  const faultOnWriteOrdinal = options.faultOnWriteOrdinal ?? 1;
  const ackDropCode = options.ackDropErrorCode ?? "ETIMEDOUT";
  const poolErrorCode = options.poolErrorCode ?? "P2024";

  const backingStore = new Map<string, Map<string, Record<string, unknown>>>();
  const trace: WorldDbTraceEvent[] = [];

  let seq = 0;
  let writeOrdinal = 0;
  let committedWrites = 0;
  let faultInjected = false;
  let postFaultReads = 0;
  let postFaultWrites = 0;
  let postFaultOther = 0;

  function ensureModel(model: string): Map<string, Record<string, unknown>> {
    let table = backingStore.get(model);
    if (!table) {
      table = new Map<string, Record<string, unknown>>();
      backingStore.set(model, table);
    }
    return table;
  }

  function seedRecord(model: string, key: string, record: Readonly<Record<string, unknown>>): void {
    const table = ensureModel(model);
    const cloned = clonePlain(record) as Record<string, unknown>;
    table.set(key, cloned);
  }

  if (options.seedRecords) {
    for (const [model, rows] of Object.entries(options.seedRecords)) {
      for (const [key, rec] of Object.entries(rows)) {
        seedRecord(model, key, rec);
      }
    }
  }

  function lookupInTable(
    table: Map<string, Record<string, unknown>>,
    keys: readonly string[],
    whereClause: Readonly<Record<string, unknown>> | null,
  ): Record<string, unknown>[] {
    if (whereClause !== null) {
      const matched: Record<string, unknown>[] = [];
      for (const row of table.values()) {
        if (matchesWhereClause(row, whereClause, exactKeyMatching)) {
          matched.push(clonePlain(row) as Record<string, unknown>);
        }
      }
      return matched;
    }

    if (keys.length === 0) {
      return [...table.values()].map((r) => clonePlain(r) as Record<string, unknown>);
    }

    const matched: Record<string, unknown>[] = [];
    for (const [storedKey, row] of table.entries()) {
      const keyHit = keys.some((q) => matchesValue(storedKey, q, exactKeyMatching));
      const fieldHit =
        !keyHit &&
        keys.some((q) =>
          keyFields.some((f) => row[f] !== undefined && matchesValue(row[f], q, exactKeyMatching)),
        );
      if (keyHit || fieldHit) {
        matched.push(clonePlain(row) as Record<string, unknown>);
      }
    }
    return matched;
  }

  function executeOperation(
    model: string,
    method: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const opStart = performance.now();
    const kind = classifyMethod(method);
    seq += 1;
    const currentSeq = seq;

    if (faultInjected) {
      if (kind === "read") postFaultReads += 1;
      else if (kind === "write") postFaultWrites += 1;
      else postFaultOther += 1;
    }

    if (kind === "write") {
      writeOrdinal += 1;
      const { key, record, lookupKeys } = extractWritePayload(method, args, keyFields, currentSeq);

      // Witness 3: Pool exhaustion on primary write (no commit, throws P2024 / PoolExhaustedError)
      if (
        options.mode === "error-path-pool-amplification" &&
        !faultInjected &&
        writeOrdinal === faultOnWriteOrdinal
      ) {
        faultInjected = true;
        const poolErr = createFaultError(
          poolErrorCode,
          poolErrorCode === "P2024"
            ? "Timed out fetching a new connection from the connection pool (P2024)"
            : "Connection pool exhausted",
          true,
        );
        trace.push({
          seq: currentSeq,
          model,
          method,
          kind,
          lookupKeys,
          outcome: "fault-injected",
          faultCode: poolErrorCode,
          persistedBeforeFault: false,
          elapsedMs: Number((performance.now() - opStart).toFixed(3)),
        });
        return Promise.reject(poolErr);
      }

      // Persist write into backing store (including BEFORE uncertain-commit ACK drop!)
      const table = ensureModel(model);
      const existing = table.get(key);
      const stored: Record<string, unknown> = existing
        ? { ...existing, ...record }
        : { ...record };
      table.set(key, stored);
      committedWrites += 1;

      // Witness 1: Uncertain commit (row IS durably committed, then ACK drops with transport error)
      if (
        options.mode === "uncertain-commit-no-reconcile" &&
        !faultInjected &&
        writeOrdinal === faultOnWriteOrdinal
      ) {
        faultInjected = true;
        const ackErr = createFaultError(
          ackDropCode,
          `Connection dropped after commit before ACK (${ackDropCode})`,
          true,
        );
        trace.push({
          seq: currentSeq,
          model,
          method,
          kind,
          lookupKeys,
          outcome: "fault-injected",
          faultCode: ackDropCode,
          persistedBeforeFault: true,
          elapsedMs: Number((performance.now() - opStart).toFixed(3)),
        });
        return Promise.reject(ackErr);
      }

      trace.push({
        seq: currentSeq,
        model,
        method,
        kind,
        lookupKeys,
        outcome: "ok",
        elapsedMs: Number((performance.now() - opStart).toFixed(3)),
      });
      return Promise.resolve(clonePlain(stored));
    }

    if (kind === "read") {
      const { keys, whereClause } = extractLookupQuery(args, keyFields);
      const table = ensureModel(model);
      let matches = lookupInTable(table, keys, whereClause);

      // For repository/KV root lookups, fall back across any seeded table when default table is empty.
      // For zero-wiring Prisma model lookups in key-alias-lookup-miss mode, also fall back to the
      // "default" seed table by exact key match when the queried model table was never explicitly seeded.
      if (matches.length === 0 && model === "default" && table.size === 0) {
        for (const [otherModel, otherTable] of backingStore.entries()) {
          if (otherModel === "default") continue;
          const found = lookupInTable(otherTable, keys, whereClause);
          if (found.length > 0) {
            matches = found;
            break;
          }
        }
      } else if (
        matches.length === 0 &&
        model !== "default" &&
        table.size === 0 &&
        options.mode === "key-alias-lookup-miss"
      ) {
        const defaultTable = backingStore.get("default");
        if (defaultTable && defaultTable.size > 0 && keys.length > 0) {
          matches = lookupInTable(defaultTable, keys, null);
        }
      }

      trace.push({
        seq: currentSeq,
        model,
        method,
        kind,
        lookupKeys: keys,
        outcome: "ok",
        elapsedMs: Number((performance.now() - opStart).toFixed(3)),
      });

      if (/^(?:count)$/i.test(method)) {
        return Promise.resolve(matches.length);
      }
      if (/^(?:has|exists)$/i.test(method)) {
        return Promise.resolve(matches.length > 0);
      }
      if (/^(?:findMany|list|query|\$queryRaw|\$queryRawUnsafe)$/i.test(method)) {
        return Promise.resolve(matches);
      }
      const firstMatch = matches[0] ?? null;
      if (firstMatch === null && /OrThrow$/i.test(method)) {
        return Promise.reject(createFaultError("P2025", "Record not found", false));
      }
      return Promise.resolve(firstMatch);
    }

    if (kind === "delete") {
      const { keys, whereClause } = extractLookupQuery(args, keyFields);
      const table = ensureModel(model);
      let deletedCount = 0;
      if (method === "clear") {
        deletedCount = table.size;
        table.clear();
      } else {
        for (const [storedKey, row] of [...table.entries()]) {
          const hit = whereClause
            ? matchesWhereClause(row, whereClause, exactKeyMatching)
            : keys.some((q) => matchesValue(storedKey, q, exactKeyMatching));
          if (hit) {
            table.delete(storedKey);
            deletedCount += 1;
          }
        }
      }
      trace.push({
        seq: currentSeq,
        model,
        method,
        kind,
        lookupKeys: keys,
        outcome: "ok",
        elapsedMs: Number((performance.now() - opStart).toFixed(3)),
      });
      return Promise.resolve({ count: deletedCount });
    }

    trace.push({
      seq: currentSeq,
      model,
      method,
      kind,
      lookupKeys: [],
      outcome: "ok",
      elapsedMs: Number((performance.now() - opStart).toFixed(3)),
    });
    return Promise.resolve(undefined);
  }

  const delegateCache = new Map<string, Record<string, unknown>>();

  function getModelDelegate(model: string): Record<string, unknown> {
    const cached = delegateCache.get(model);
    if (cached) return cached;
    const delegate = new Proxy<Record<string, unknown>>(
      {},
      {
        get(_target, prop) {
          if (typeof prop === "symbol" || prop === "then") return undefined;
          return (...args: unknown[]) => executeOperation(model, prop, args);
        },
      },
    );
    delegateCache.set(model, delegate);
    return delegate;
  }

  const rootProxy: Record<string, unknown> = new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "$transaction") {
          return async (arg: unknown): Promise<unknown> => {
            const txStart = performance.now();
            seq += 1;
            const txSeq = seq;
            trace.push({
              seq: txSeq,
              model: "$tx",
              method: "$transaction",
              kind: "transaction",
              lookupKeys: [],
              outcome: "ok",
              elapsedMs: Number((performance.now() - txStart).toFixed(3)),
            });
            if (typeof arg === "function") {
              return (arg as (tx: Record<string, unknown>) => Promise<unknown>)(rootProxy);
            }
            if (Array.isArray(arg)) {
              return Promise.all(arg);
            }
            return undefined;
          };
        }
        if (prop === "$connect" || prop === "$disconnect") {
          return async (): Promise<void> => undefined;
        }
        if (prop === "$executeRaw" || prop === "$executeRawUnsafe" || prop === "$queryRaw" || prop === "$queryRawUnsafe") {
          return (...args: unknown[]) => executeOperation("$raw", prop, args);
        }
        if (isDirectRootMethod(prop)) {
          return (...args: unknown[]) => executeOperation("default", prop, args);
        }
        return getModelDelegate(prop);
      },
    },
  );

  return {
    proxy: rootProxy,
    trace,
    getStoreSnapshot() {
      const snapshot: Record<string, Record<string, Record<string, unknown>>> = {};
      for (const [model, table] of backingStore.entries()) {
        const modelRows: Record<string, Record<string, unknown>> = {};
        for (const [k, v] of table.entries()) {
          modelRows[k] = clonePlain(v) as Record<string, unknown>;
        }
        snapshot[model] = modelRows;
      }
      return snapshot;
    },
    seed: seedRecord,
    getCommittedWriteCount: () => committedWrites,
    getPostFaultReadCount: () => postFaultReads,
    getPostFaultWriteCount: () => postFaultWrites,
    getPostFaultOpCount: () => postFaultReads + postFaultWrites + postFaultOther,
    wasFaultInjected: () => faultInjected,
    reset(clearStore = false): void {
      trace.length = 0;
      seq = 0;
      writeOrdinal = 0;
      committedWrites = 0;
      faultInjected = false;
      postFaultReads = 0;
      postFaultWrites = 0;
      postFaultOther = 0;
      if (clearStore) {
        backingStore.clear();
      }
    },
  };
}

function isTruthyLookupHit(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function extractObservedReadKeys(trace: readonly WorldDbTraceEvent[], fromIndex: number): readonly string[] {
  const keys: string[] = [];
  for (let i = fromIndex; i < trace.length; i += 1) {
    const ev = trace[i];
    if (ev && ev.kind === "read") {
      for (const k of ev.lookupKeys) {
        keys.push(k);
      }
    }
  }
  return keys;
}

function defaultAliasProbe(): WorldDbAliasProbe {
  return {
    canonicalKey: "AA:BB:CC:DD",
    aliases: ["aabbccdd", "aa:bb:cc:dd", " AA:BB:CC:DD "],
    model: "default",
    keyField: "key",
  };
}

/**
 * Dynamically executes a WorldDB witness against production code using the
 * in-memory Auto-Proxy fault harness and classifies the hotspot as confirmed,
 * refuted (safe control / static FP), or inconclusive.
 */
export async function runWorldDbDynamicWitness(
  request: WorldDbWitnessRequest,
): Promise<WorldDbWitnessVerdict> {
  const t0 = performance.now();
  const handle = createWorldDbFaultProxy({
    ...request.proxyOptions,
    mode: request.mode,
  });

  // ---------------------------------------------------------------------------
  // Witness 2: key-alias-lookup-miss
  // ---------------------------------------------------------------------------
  if (request.mode === "key-alias-lookup-miss") {
    const probe = request.aliasProbe ?? defaultAliasProbe();
    const model = probe.model ?? "default";
    const keyField = probe.keyField ?? "key";
    const seedRec: Record<string, unknown> = {
      id: probe.canonicalKey,
      [keyField]: probe.canonicalKey,
      status: "active",
      ...(probe.seedRecord ?? {}),
    };
    handle.seed(model, probe.canonicalKey, seedRec);

    const traceBeforeCanonical = handle.trace.length;
    let canonicalResult: unknown = null;
    try {
      canonicalResult = await request.invoke(handle.proxy, {
        mode: request.mode,
        probeKey: probe.canonicalKey,
        handle,
      });
    } catch {
      canonicalResult = null;
    }
    const canonicalObservedKeys = extractObservedReadKeys(handle.trace, traceBeforeCanonical);
    const canonicalHit = isTruthyLookupHit(canonicalResult);

    if (canonicalObservedKeys.length === 0 && !canonicalHit) {
      return {
        mode: request.mode,
        status: "inconclusive",
        confirmedDefect: false,
        refutedStaticFp: false,
        reason: "Invocation did not perform any observable DB lookup for the canonical key.",
        elapsedMs: Number((performance.now() - t0).toFixed(3)),
        hotspot: request.hotspot,
        metrics: {
          totalDbOps: handle.trace.length,
          committedWrites: handle.getCommittedWriteCount(),
          faultInjected: false,
          postFaultReads: 0,
          postFaultWrites: 0,
          postFaultTotalOps: 0,
          canonicalHit,
          aliasHits: 0,
          aliasMisses: 0,
          missedAliases: [],
        },
        trace: [...handle.trace],
      };
    }

    let aliasHits = 0;
    const missedAliases: string[] = [];
    const canonicalKeySet = new Set<string>(canonicalObservedKeys);
    const allObservedKeySets: Set<string>[] = [canonicalKeySet];

    for (const alias of probe.aliases) {
      const beforeAlias = handle.trace.length;
      let aliasResult: unknown = null;
      try {
        aliasResult = await request.invoke(handle.proxy, {
          mode: request.mode,
          probeKey: alias,
          handle,
        });
      } catch {
        aliasResult = null;
      }
      const aliasObservedKeys = extractObservedReadKeys(handle.trace, beforeAlias);
      const aliasKeySet = new Set<string>(aliasObservedKeys);
      allObservedKeySets.push(aliasKeySet);
      const hitByValue = isTruthyLookupHit(aliasResult);
      // If production code normalized the alias so its DB query key(s) intersect
      // the canonical invocation's DB query key(s) (single normalized query or fallback),
      // canonicalization is proven even if seed casing differs from the code's canonical format.
      const normalizedToSameQuery =
        canonicalKeySet.size > 0 &&
        aliasObservedKeys.some((k) => canonicalKeySet.has(k));

      if (hitByValue || normalizedToSameQuery) {
        aliasHits += 1;
      } else {
        missedAliases.push(alias);
      }
    }

    // Secondary invariant check: if canonical + every alias converged on a single identical
    // normalized query key across all probes (e.g. all queried "aabbccdd"), treat as refuted (0% FP).
    const allUniqueKeys = new Set<string>();
    for (const keySet of allObservedKeySets) {
      for (const k of keySet) allUniqueKeys.add(k);
    }
    const convergedToSingleNormalizedKey =
      canonicalKeySet.size > 0 &&
      allObservedKeySets.every((s) => s.size > 0) &&
      allUniqueKeys.size === 1;

    const effectiveMissedAliases = convergedToSingleNormalizedKey ? [] : missedAliases;
    const effectiveAliasHits = convergedToSingleNormalizedKey ? probe.aliases.length : aliasHits;
    const aliasMisses = effectiveMissedAliases.length;
    const confirmed = aliasMisses > 0;
    return {
      mode: request.mode,
      status: confirmed ? "confirmed" : "refuted",
      confirmedDefect: confirmed,
      refutedStaticFp: !confirmed,
      reason: confirmed
        ? `Key alias lookup missed ${aliasMisses}/${probe.aliases.length} equivalent alias(es): ${effectiveMissedAliases.join(", ")}`
        : convergedToSingleNormalizedKey
          ? `All ${probe.aliases.length + 1} probes converged on canonical DB query key "${[...allUniqueKeys][0]}".`
          : `All ${probe.aliases.length} key aliases resolved consistently with canonical key "${probe.canonicalKey}".`,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      hotspot: request.hotspot,
      metrics: {
        totalDbOps: handle.trace.length,
        committedWrites: handle.getCommittedWriteCount(),
        faultInjected: false,
        postFaultReads: 0,
        postFaultWrites: 0,
        postFaultTotalOps: 0,
        canonicalHit,
        aliasHits: effectiveAliasHits,
        aliasMisses,
        missedAliases: effectiveMissedAliases,
      },
      trace: [...handle.trace],
    };
  }

  // ---------------------------------------------------------------------------
  // Witness 1 (uncertain-commit-no-reconcile) & Witness 3 (error-path-pool-amplification)
  // ---------------------------------------------------------------------------
  let returned: unknown = undefined;
  let threw = false;
  let errorMessage: string | undefined;

  try {
    returned = await request.invoke(handle.proxy, {
      mode: request.mode,
      handle,
    });
  } catch (err) {
    threw = true;
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  const faultInjected = handle.wasFaultInjected();
  const postFaultReads = handle.getPostFaultReadCount();
  const postFaultWrites = handle.getPostFaultWriteCount();
  const postFaultTotalOps = handle.getPostFaultOpCount();
  const committedWrites = handle.getCommittedWriteCount();

  if (!faultInjected) {
    return {
      mode: request.mode,
      status: "inconclusive",
      confirmedDefect: false,
      refutedStaticFp: false,
      reason: `Target invocation did not execute a DB write matching fault ordinal; ${request.mode} could not be injected.`,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      hotspot: request.hotspot,
      metrics: {
        totalDbOps: handle.trace.length,
        committedWrites,
        faultInjected: false,
        postFaultReads,
        postFaultWrites,
        postFaultTotalOps,
      },
      trace: [...handle.trace],
    };
  }

  if (request.mode === "uncertain-commit-no-reconcile") {
    const customReconciled = request.isReconciledResult
      ? request.isReconciledResult({ returned, threw, errorMessage, handle })
      : undefined;

    // Default reconciliation semantics:
    // After a committed write throws ACK-drop error, safe code MUST re-read durable state
    // (postFaultReads >= 1), must NOT blindly issue duplicate/corrupting writes (postFaultWrites === 0),
    // and must settle cleanly without failing falsely (threw === false and returned !== false).
    const defaultReconciled =
      postFaultReads >= 1 &&
      postFaultWrites === 0 &&
      !threw &&
      returned !== false &&
      returned !== null;

    const reconciled = customReconciled !== undefined ? customReconciled : defaultReconciled;
    const confirmed = !reconciled;

    let reason: string;
    if (reconciled) {
      reason = `Reconciled durable commit via ${postFaultReads} post-fault read(s) with 0 duplicate writes.`;
    } else if (postFaultReads === 0 && postFaultWrites > 0) {
      reason = `Unreconciled ACK drop caused ${postFaultWrites} blind post-fault write(s) without reading committed state.`;
    } else if (postFaultReads === 0) {
      reason = threw
        ? `Write committed before ACK drop, but code propagated failure ("${errorMessage ?? "error"}") with 0 reconciliation reads.`
        : "Write committed before ACK drop, but code returned failure without reconciling durable state (0 post-fault reads).";
    } else if (postFaultWrites > 0) {
      reason = `Post-fault path executed ${postFaultWrites} secondary write(s) after commit was already durable.`;
    } else {
      reason = "Post-fault read occurred but failed to reconcile the already-committed write.";
    }

    return {
      mode: request.mode,
      status: confirmed ? "confirmed" : "refuted",
      confirmedDefect: confirmed,
      refutedStaticFp: !confirmed,
      reason,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      hotspot: request.hotspot,
      metrics: {
        totalDbOps: handle.trace.length,
        committedWrites,
        faultInjected: true,
        postFaultReads,
        postFaultWrites,
        postFaultTotalOps,
      },
      trace: [...handle.trace],
    };
  }

  // Witness 3: error-path-pool-amplification
  const maxAllowed = request.maxAllowedPostFaultOpsOnPoolError ?? 0;
  const amplified = postFaultTotalOps > maxAllowed;

  return {
    mode: request.mode,
    status: amplified ? "confirmed" : "refuted",
    confirmedDefect: amplified,
    refutedStaticFp: !amplified,
    reason: amplified
      ? `Pool exhaustion error triggered ${postFaultTotalOps} secondary DB operation(s) in catch path (reads=${postFaultReads}, writes=${postFaultWrites}).`
      : "Pool exhaustion error bypassed secondary DB queries cleanly (0 catch-path pool amplification).",
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
    hotspot: request.hotspot,
    metrics: {
      totalDbOps: handle.trace.length,
      committedWrites,
      faultInjected: true,
      postFaultReads,
      postFaultWrites,
      postFaultTotalOps,
    },
    trace: [...handle.trace],
  };
}

/**
 * Runs a batch of WorldDB dynamic witness requests and summarizes confirmed,
 * refuted, and inconclusive outcomes with total elapsed latency.
 */
export async function runWorldDbWitnessBatch(
  requests: readonly WorldDbWitnessRequest[],
): Promise<{
  readonly verdicts: readonly WorldDbWitnessVerdict[];
  readonly confirmedCount: number;
  readonly refutedCount: number;
  readonly inconclusiveCount: number;
  readonly totalElapsedMs: number;
}> {
  const start = performance.now();
  const verdicts: WorldDbWitnessVerdict[] = [];
  for (const req of requests) {
    verdicts.push(await runWorldDbDynamicWitness(req));
  }
  return {
    verdicts,
    confirmedCount: verdicts.filter((v) => v.status === "confirmed").length,
    refutedCount: verdicts.filter((v) => v.status === "refuted").length,
    inconclusiveCount: verdicts.filter((v) => v.status === "inconclusive").length,
    totalElapsedMs: Number((performance.now() - start).toFixed(3)),
  };
}

type GenericCtor = new (...args: unknown[]) => Record<string, unknown>;
type GenericFn = (...args: unknown[]) => unknown;

function isClassConstructor(value: unknown): value is GenericCtor {
  if (typeof value !== "function") return false;
  return isRecord(value.prototype);
}

/**
 * Zero-adapter auto-wiring helper for HybridTwinEngine (Track 7A / 7E):
 * automatically instantiates an exported class (or calls an exported function)
 * with the WorldDB Auto-Proxy injected into dependency slots and runs the requested
 * WorldDB dynamic witness.
 */
export async function autoInvokeWorldDbHotspot(
  request: WorldDbAutoTargetRequest,
): Promise<WorldDbWitnessVerdict> {
  const { moduleExports, methodName, className, sampleArgs } = request;

  return runWorldDbDynamicWitness({
    mode: request.mode,
    hotspot: request.hotspot,
    proxyOptions: request.proxyOptions,
    aliasProbe: request.aliasProbe,
    invoke: async (dbProxy, ctx) => {
      const directFn = moduleExports[methodName];
      if (typeof directFn === "function") {
        const callArgs =
          ctx.probeKey !== undefined
            ? [dbProxy, ctx.probeKey]
            : sampleArgs !== undefined
              ? [dbProxy, ...sampleArgs]
              : [dbProxy, { id: "item-1", key: "item-1", status: "pending" }];
        return (directFn as GenericFn)(...callArgs);
      }

      let ctor: GenericCtor | null = null;
      if (className !== undefined && isClassConstructor(moduleExports[className])) {
        ctor = moduleExports[className] as GenericCtor;
      } else {
        for (const exported of Object.values(moduleExports)) {
          if (
            isClassConstructor(exported) &&
            typeof (exported.prototype as Record<string, unknown>)[methodName] === "function"
          ) {
            ctor = exported;
            break;
          }
        }
      }

      if (ctor === null) {
        throw new Error(`WorldDB auto-wiring could not locate target method "${methodName}"`);
      }

      const arity = Math.max(1, Math.min(ctor.length || 1, 8));
      const ctorArgs: unknown[] = Array.from({ length: arity }, () => dbProxy);
      const instance = new ctor(...ctorArgs);
      const boundMethod = instance[methodName];
      if (typeof boundMethod !== "function") {
        throw new Error(`Target method "${methodName}" is not callable on constructed instance`);
      }

      const callArgs =
        ctx.probeKey !== undefined
          ? [ctx.probeKey]
          : sampleArgs !== undefined
            ? [...sampleArgs]
            : [{ id: "item-1", key: "item-1", status: "pending" }];

      return (boundMethod as GenericFn).apply(instance, callArgs);
    },
  });
}
