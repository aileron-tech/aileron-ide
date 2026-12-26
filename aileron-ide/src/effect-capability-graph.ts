// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Effect Capability Graph — Shared Structural I/O & Operation Semantics Resolver.
 *
 * Replaces hardcoded third-party library regex lists with a closed, finite basis:
 *   1. Closed OS / Runtime Root Sinks (node:fs, node:net, node:tls, node:http, node:child_process,
 *      bun:sqlite, native .node/FFI addons, global fetch / WebSocket / Bun.*).
 *   2. Closed Pure Stdlib Set (node:path, node:url, node:util, node:crypto, ...).
 *   3. Transitive Dependency Graph BFS through node_modules (cached by lockfile hash +
 *      optional .aileron/port-catalog.json) so ANY unknown or proprietary library
 *      (e.g. @bosch/plc-sdk, internal wrappers) is classified as proven_impure or proven_pure.
 *   4. Workspace Manifest & Env Dataflow (.aileron/port-catalog.json, docker-compose.yml,
 *      .env.example, prisma/schema.prisma) using standard IANA URI schemes.
 *   5. Workspace Local Module & Interface -> Concrete Implementation -> OS Root Graph.
 *   6. Canonical Operation Semantics (OpSemanticKind) shared by auto-port-binder,
 *      workspace-state-store, behavior-v1-to-v2-bridge, and behavior-ir-v2.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import ts from "typescript";
import type { EffectCategory } from "./behavior-ir-v3/effect-kinds.ts";

export type CapabilityPortKind = "db" | "http" | "fs" | "mq" | "cache" | "process" | "ext";

export type OpSemanticKind =
  | "db_read"
  | "db_write"
  | "db_delete"
  | "tx_begin"
  | "tx_end"
  | "mq_publish"
  | "mq_subscribe"
  | "http_call"
  | "fs_read"
  | "fs_write"
  | "fs_delete"
  | "cache_read"
  | "cache_write"
  | "cache_delete"
  | "process_spawn"
  | "sleep"
  | "clock"
  | "call";

export type PackagePurityStatus = "proven_impure" | "proven_pure" | "unresolved";

export interface OsRootDescriptor {
  readonly rootId: string;
  readonly kind: CapabilityPortKind;
  readonly category: EffectCategory;
}

export interface PackageCapabilityResult {
  readonly packageName: string;
  readonly status: PackagePurityStatus;
  readonly kind: CapabilityPortKind;
  readonly category: EffectCategory;
  readonly osRoots: readonly string[];
  readonly witnessPath: readonly string[];
  readonly catalogLabel?: string;
}

export interface PortCatalogEntry {
  readonly kind: CapabilityPortKind;
  readonly category?: EffectCategory;
  readonly label?: string;
  readonly pure?: boolean;
}

export interface PortCatalogFile {
  readonly version?: number;
  readonly packages?: Readonly<Record<string, PortCatalogEntry>>;
  readonly interfaces?: Readonly<Record<string, PortCatalogEntry>>;
  readonly env?: Readonly<Record<string, PortCatalogEntry>>;
}

export interface WorkspaceManifestSignals {
  readonly catalog: PortCatalogFile;
  readonly envKinds: ReadonlyMap<string, CapabilityPortKind>;
  readonly prismaModels: ReadonlySet<string>;
  readonly composeServiceKinds: ReadonlyMap<string, CapabilityPortKind>;
}

export interface WorkspaceCapabilityGraph {
  readonly rootDir: string;
  readonly lockfileHash: string;
  readonly manifests: WorkspaceManifestSignals;
  readonly packageCache: Map<string, PackageCapabilityResult>;
  /** Relative workspace path (posix) -> resolved capability if module reaches OS roots / impure pkgs. */
  readonly localModuleCapabilities: ReadonlyMap<string, PackageCapabilityResult>;
  /** Interface or abstract class name -> resolved capability from concrete implementations. */
  readonly interfaceCapabilities: ReadonlyMap<string, PackageCapabilityResult>;
  /** Interface / type alias name -> whether its AST members are nested capability containers. */
  readonly containerTypeNames: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// 1. Closed Finite Runtime / OS Root Sinks & Pure Stdlib
// ---------------------------------------------------------------------------

export const OS_RUNTIME_ROOTS: ReadonlyMap<string, OsRootDescriptor> = new Map<
  string,
  OsRootDescriptor
>([
  ["node:fs", { rootId: "node:fs", kind: "fs", category: "file_io" }],
  ["fs", { rootId: "node:fs", kind: "fs", category: "file_io" }],
  ["node:fs/promises", { rootId: "node:fs/promises", kind: "fs", category: "file_io" }],
  ["fs/promises", { rootId: "node:fs/promises", kind: "fs", category: "file_io" }],
  ["node:child_process", { rootId: "node:child_process", kind: "process", category: "ext:process" }],
  ["child_process", { rootId: "node:child_process", kind: "process", category: "ext:process" }],
  ["node:cluster", { rootId: "node:cluster", kind: "process", category: "ext:process" }],
  ["cluster", { rootId: "node:cluster", kind: "process", category: "ext:process" }],
  ["node:worker_threads", { rootId: "node:worker_threads", kind: "process", category: "ext:process" }],
  ["worker_threads", { rootId: "node:worker_threads", kind: "process", category: "ext:process" }],
  ["node:http", { rootId: "node:http", kind: "http", category: "call_twin" }],
  ["http", { rootId: "node:http", kind: "http", category: "call_twin" }],
  ["node:https", { rootId: "node:https", kind: "http", category: "call_twin" }],
  ["https", { rootId: "node:https", kind: "http", category: "call_twin" }],
  ["node:http2", { rootId: "node:http2", kind: "http", category: "call_twin" }],
  ["http2", { rootId: "node:http2", kind: "http", category: "call_twin" }],
  ["node:net", { rootId: "node:net", kind: "ext", category: "ext:net" }],
  ["net", { rootId: "node:net", kind: "ext", category: "ext:net" }],
  ["node:tls", { rootId: "node:tls", kind: "ext", category: "ext:net" }],
  ["tls", { rootId: "node:tls", kind: "ext", category: "ext:net" }],
  ["node:dgram", { rootId: "node:dgram", kind: "ext", category: "ext:net" }],
  ["dgram", { rootId: "node:dgram", kind: "ext", category: "ext:net" }],
  ["node:dns", { rootId: "node:dns", kind: "ext", category: "ext:net" }],
  ["dns", { rootId: "node:dns", kind: "ext", category: "ext:net" }],
  ["node:dns/promises", { rootId: "node:dns/promises", kind: "ext", category: "ext:net" }],
  ["dns/promises", { rootId: "node:dns/promises", kind: "ext", category: "ext:net" }],
  ["bun:sqlite", { rootId: "bun:sqlite", kind: "db", category: "db_write" }],
  ["node:sqlite", { rootId: "node:sqlite", kind: "db", category: "db_write" }],
  ["bun:ffi", { rootId: "bun:ffi", kind: "ext", category: "ext:native" }],
]);

export const PURE_STDLIB_MODULES: ReadonlySet<string> = new Set<string>([
  "node:path",
  "path",
  "node:path/posix",
  "path/posix",
  "node:path/win32",
  "path/win32",
  "node:url",
  "url",
  "node:util",
  "util",
  "node:assert",
  "assert",
  "node:assert/strict",
  "assert/strict",
  "node:events",
  "events",
  "node:stream",
  "stream",
  "node:stream/promises",
  "stream/promises",
  "node:stream/web",
  "stream/web",
  "node:buffer",
  "buffer",
  "node:querystring",
  "querystring",
  "node:string_decoder",
  "string_decoder",
  "node:crypto",
  "crypto",
  "node:zlib",
  "zlib",
  "node:os",
  "os",
  "node:timers",
  "timers",
  "node:timers/promises",
  "timers/promises",
  "node:perf_hooks",
  "perf_hooks",
  "node:async_hooks",
  "async_hooks",
  "node:diagnostics_channel",
  "diagnostics_channel",
  "node:vm",
  "vm",
  "node:test",
  "bun:test",
  "typescript",
]);

export const JS_BUILTIN_RECEIVERS: ReadonlySet<string> = new Set<string>([
  "Array",
  "Object",
  "Math",
  "JSON",
  "Promise",
  "console",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Buffer",
  "Symbol",
  "Reflect",
  "Intl",
  "URL",
  "URLSearchParams",
  "Headers",
  "Response",
  "Request",
  "AbortController",
  "AbortSignal",
  "TextEncoder",
  "TextDecoder",
  "Uint8Array",
  "Int32Array",
  "Float64Array",
  "ArrayBuffer",
  "DataView",
  "BigInt",
  "performance",
  "ts",
]);

export const PURE_VALUE_METHODS: ReadonlySet<string> = new Set<string>([
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "split",
  "join",
  "slice",
  "substring",
  "replace",
  "replaceAll",
  "map",
  "filter",
  "reduce",
  "findIndex",
  "some",
  "every",
  "forEach",
  "pop",
  "shift",
  "unshift",
  "splice",
  "concat",
  "flat",
  "flatMap",
  "sort",
  "reverse",
  "keys",
  "values",
  "entries",
  "has",
  "toString",
  "valueOf",
  "toFixed",
  "toISOString",
  "test",
  "match",
  "matchAll",
  "hasOwnProperty",
]);

// ---------------------------------------------------------------------------
// 2. Canonical Operation Semantics (Single Source of Truth)
// ---------------------------------------------------------------------------

const TX_BEGIN_OPS = new Set([
  "begin",
  "begintx",
  "starttransaction",
  "$transaction",
  "transaction",
  "withtransaction",
  "acquirelock",
  "withlock",
  "lock",
]);

const TX_END_OPS = new Set([
  "commit",
  "rollback",
  "abort",
  "releaselock",
  "unlock",
  "release",
]);

const FS_READ_OPS = new Set([
  "readfile",
  "readfilesync",
  "readdir",
  "readdirsync",
  "stat",
  "statsync",
  "lstat",
  "lstatsync",
  "access",
  "accesssync",
  "existssync",
  "open",
  "createreadstream",
  "readtext",
  "readjson",
  "readbytes",
]);

const FS_WRITE_OPS = new Set([
  "writefile",
  "writefilesync",
  "appendfile",
  "appendfilesync",
  "mkdir",
  "mkdirsync",
  "rename",
  "renamesync",
  "copyfile",
  "copyfilesync",
  "createwritestream",
  "writestream",
  "writejson",
  "chmod",
  "chown",
  "truncate",
]);

const FS_DELETE_OPS = new Set([
  "unlink",
  "unlinksync",
  "rm",
  "rmsync",
  "rmdir",
  "rmdirsync",
]);

const PROCESS_OPS = new Set([
  "spawn",
  "spawnsync",
  "execfile",
  "execfilesync",
  "fork",
]);

const MQ_PUBLISH_OPS = new Set([
  "publish",
  "enqueue",
  "broadcast",
  "emit",
  "dispatch",
  "produce",
  "sendmessage",
  "addjob",
]);

const MQ_SUBSCRIBE_OPS = new Set([
  "subscribe",
  "consume",
  "listen",
  "onmessage",
  "registerconsumer",
  "unsubscribe",
]);

const CACHE_EXCLUSIVE_OPS = new Set([
  "hget",
  "hset",
  "hdel",
  "hgetall",
  "mget",
  "mset",
  "lpush",
  "rpush",
  "lpop",
  "rpop",
  "sadd",
  "srem",
  "zadd",
  "zrange",
  "incr",
  "decr",
  "incrby",
  "expire",
  "pexpire",
  "ttl",
  "pttl",
  "setex",
  "psetex",
  "setnx",
  "getdel",
]);

const DB_EXPLICIT_READ_OPS = new Set([
  "findunique",
  "finduniqueorthrow",
  "findfirst",
  "findfirstorthrow",
  "findmany",
  "select",
  "query",
  "$queryraw",
  "$queryrawunsafe",
  "aggregate",
  "groupby",
  "count",
  "lookup",
  "exists",
  "scan",
  "list",
]);

const DB_EXPLICIT_WRITE_OPS = new Set([
  "insert",
  "insertone",
  "insertmany",
  "create",
  "createmany",
  "update",
  "updatemany",
  "upsert",
  "safeupsert",
  "save",
  "persist",
  "execute",
  "$executeraw",
  "$executerawunsafe",
  "decrement",
  "increment",
  "cas_update",
  "compareandswap",
]);

const DB_EXPLICIT_DELETE_OPS = new Set([
  "delete",
  "deletemany",
  "deleteone",
  "remove",
  "revoke",
  "deactivate",
  "retire",
  "drop",
  "purge",
  "cancel",
  "expire",
  "ban",
  "suspend",
]);

const HTTP_VERB_OPS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "request",
  "fetch",
]);

const SLEEP_OPS = new Set([
  "sleep",
  "delay",
  "wait",
  "backoff",
  "settimeout",
  "tick",
  "pause",
]);

const CLOCK_OPS = new Set([
  "now",
  "monotonic",
  "hrtime",
]);

const URL_ARG_RE = /^(?:https?:\/\/|wss?:\/\/|\/[A-Za-z0-9_.:/{}-]*)/i;

export function looksLikeUrlArg(argText: string): boolean {
  const cleaned = argText.trim().replace(/^["'`]|["'`]$/g, "");
  return URL_ARG_RE.test(cleaned) || /https?:\/\//i.test(cleaned);
}

/**
 * Pure canonical classification of a single operation name, optionally informed by
 * already-known port kind and first-argument shape (e.g. URL literal for HTTP).
 */
export function classifyOperationSemantics(
  opName: string,
  portKind?: CapabilityPortKind,
  firstArgText?: string,
): OpSemanticKind {
  const lower = opName.toLowerCase();

  if (TX_BEGIN_OPS.has(lower)) return "tx_begin";
  if (TX_END_OPS.has(lower)) return "tx_end";
  if (SLEEP_OPS.has(lower)) return "sleep";
  if (CLOCK_OPS.has(lower)) return "clock";

  if (portKind === "fs" || FS_READ_OPS.has(lower) || FS_WRITE_OPS.has(lower) || FS_DELETE_OPS.has(lower)) {
    if (FS_DELETE_OPS.has(lower) || lower === "remove" || lower === "delete") return "fs_delete";
    if (FS_WRITE_OPS.has(lower) || lower === "write" || lower === "append") return "fs_write";
    if (FS_READ_OPS.has(lower) || lower === "read" || lower === "text" || lower === "json" || lower === "bytes") {
      return "fs_read";
    }
  }

  if (portKind === "process" || PROCESS_OPS.has(lower)) {
    return "process_spawn";
  }

  if (portKind === "mq") {
    if (MQ_SUBSCRIBE_OPS.has(lower)) return "mq_subscribe";
    return "mq_publish";
  }

  if (portKind === "http") {
    return "http_call";
  }

  if (portKind === "cache") {
    if (lower === "del" || lower === "delete" || lower === "remove" || lower === "hdel" || lower === "clear") {
      return "cache_delete";
    }
    if (
      lower === "get" ||
      lower === "hget" ||
      lower === "hgetall" ||
      lower === "mget" ||
      lower === "exists" ||
      lower === "ttl" ||
      lower === "pttl"
    ) {
      return "cache_read";
    }
    return "cache_write";
  }

  if (portKind === "db") {
    if (DB_EXPLICIT_DELETE_OPS.has(lower)) return "db_delete";
    if (
      DB_EXPLICIT_READ_OPS.has(lower) ||
      lower.startsWith("find") ||
      lower.startsWith("get") ||
      lower.startsWith("load") ||
      lower.startsWith("read") ||
      lower.startsWith("select") ||
      lower.startsWith("query") ||
      lower.startsWith("list") ||
      lower.startsWith("fetch")
    ) {
      return "db_read";
    }
    return "db_write";
  }

  // Port-agnostic operation inference
  if (MQ_PUBLISH_OPS.has(lower)) return "mq_publish";
  if (MQ_SUBSCRIBE_OPS.has(lower)) return "mq_subscribe";
  if (CACHE_EXCLUSIVE_OPS.has(lower)) {
    return lower === "hget" || lower === "mget" || lower === "hgetall" || lower === "ttl" || lower === "pttl"
      ? "cache_read"
      : lower === "hdel"
        ? "cache_delete"
        : "cache_write";
  }
  if (HTTP_VERB_OPS.has(lower) && firstArgText !== undefined && looksLikeUrlArg(firstArgText)) {
    return "http_call";
  }
  if (lower === "fetch") return "http_call";
  if (DB_EXPLICIT_DELETE_OPS.has(lower)) return "db_delete";
  if (DB_EXPLICIT_WRITE_OPS.has(lower) || lower.startsWith("record") || lower.startsWith("insert") || lower.startsWith("upsert")) {
    return "db_write";
  }
  if (DB_EXPLICIT_READ_OPS.has(lower) || lower.startsWith("findby") || lower.startsWith("findunique") || lower.startsWith("findfirst") || lower.startsWith("findmany")) {
    return "db_read";
  }
  if (lower === "set") return "cache_write";
  if (lower === "del") return "cache_delete";
  if (lower === "get") return "cache_read";
  return "call";
}

export function categoryForCapabilityAndOp(kind: CapabilityPortKind, op: string): EffectCategory {
  const sem = classifyOperationSemantics(op, kind);
  switch (kind) {
    case "db":
      return sem === "db_read" ? "db_read" : "db_write";
    case "http":
      return "call_twin";
    case "fs":
      return "file_io";
    case "mq":
      return "emit";
    case "cache":
      return "ext:cache";
    case "process":
      return "ext:process";
    case "ext":
      return "ext:service";
  }
}

export function defaultCategoryForKind(kind: CapabilityPortKind): EffectCategory {
  switch (kind) {
    case "db":
      return "db_write";
    case "http":
      return "call_twin";
    case "fs":
      return "file_io";
    case "mq":
      return "emit";
    case "cache":
      return "ext:cache";
    case "process":
      return "ext:process";
    case "ext":
      return "ext:service";
  }
}

export interface ObservedCallSite {
  readonly operation: string;
  readonly firstArgText?: string;
  readonly isAwaited: boolean;
  readonly hasModelSegment?: boolean;
}

/**
 * Pure structural inference of port kind from the set of operations actually invoked
 * on a receiver/port (used when no OS root or catalog override pins a specific kind).
 */
export function inferPortKindFromCallSites(
  calls: readonly ObservedCallSite[],
  fallbackKind: CapabilityPortKind = "ext",
): CapabilityPortKind {
  let hasFs = false;
  let hasProcess = false;
  let hasMq = false;
  let hasHttp = false;
  let hasDb = false;
  let hasCacheExclusive = false;
  let hasKvGetSet = false;

  for (const c of calls) {
    const lower = c.operation.toLowerCase();
    const sem = classifyOperationSemantics(c.operation, undefined, c.firstArgText);
    if (sem === "fs_read" || sem === "fs_write" || sem === "fs_delete") hasFs = true;
    else if (sem === "process_spawn") hasProcess = true;
    else if (sem === "mq_publish" || sem === "mq_subscribe") hasMq = true;
    else if (sem === "http_call") hasHttp = true;
    else if (
      sem === "db_read" ||
      sem === "db_write" ||
      sem === "db_delete" ||
      sem === "tx_begin" ||
      sem === "tx_end"
    ) {
      hasDb = true;
    } else if (CACHE_EXCLUSIVE_OPS.has(lower)) {
      hasCacheExclusive = true;
    } else if (lower === "get" || lower === "set" || lower === "del") {
      hasKvGetSet = true;
    }
  }

  if (hasFs) return "fs";
  if (hasProcess) return "process";
  if (hasDb) return "db";
  if (hasMq) return "mq";
  if (hasHttp) return "http";
  if (hasCacheExclusive) return "cache";
  if (hasKvGetSet && fallbackKind === "ext") return "cache";
  return fallbackKind;
}

export const CLEANUP_ONLY_OPS: ReadonlySet<string> = new Set([
  "rollback",
  "abort",
  "release",
  "close",
  "end",
  "disconnect",
  "destroy",
  "unlock",
]);

export const NON_IDEMPOTENT_EFFECT_OPS: ReadonlySet<string> = new Set([
  "charge",
  "transfer",
  "withdraw",
  "debit",
  "refund",
  "mint",
  "issue",
  "send",
  "publish",
  "dispatch",
  "deliver",
  "broadcast",
  "create",
  "insert",
  "post",
  "book",
  "reserve",
  "append",
  "appendfile",
]);

export function isCleanupOnlyOp(opName: string): boolean {
  return CLEANUP_ONLY_OPS.has(opName.toLowerCase());
}

export function isNonIdempotentEffectOp(opName: string): boolean {
  return NON_IDEMPOTENT_EFFECT_OPS.has(opName.toLowerCase());
}

const SYNC_AMBIGUOUS_COLLECTION_OPS = new Set([
  "get",
  "set",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "find",
  "remove",
  "has",
  "entries",
  "keys",
  "values",
]);

export function isEffectfulOperation(opName: string, isAwaited: boolean, firstArgText?: string): boolean {
  if (isAwaited) return true;
  const lower = opName.toLowerCase();
  if (PURE_VALUE_METHODS.has(opName) || SYNC_AMBIGUOUS_COLLECTION_OPS.has(lower)) return false;
  const sem = classifyOperationSemantics(opName, undefined, firstArgText);
  return (
    sem === "mq_publish" ||
    sem === "mq_subscribe" ||
    sem === "fs_read" ||
    sem === "fs_write" ||
    sem === "fs_delete" ||
    sem === "process_spawn" ||
    sem === "http_call" ||
    sem === "tx_begin" ||
    sem === "tx_end"
  );
}

// ---------------------------------------------------------------------------
// 3. I/O Boundary Helpers (Safe Filesystem Reads — Never Throw to Domain)
// ---------------------------------------------------------------------------

function safeReadUtf8(filePath: string, maxBytes = 65536): string | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size <= maxBytes) return readFileSync(filePath, "utf8");
    const buf = readFileSync(filePath);
    return buf.subarray(0, maxBytes).toString("utf8");
  } catch {
    return null;
  }
}

function safeReadJson<T>(filePath: string): T | null {
  const raw = safeReadUtf8(filePath, 262144);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeReadDir(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath).sort();
  } catch {
    return [];
  }
}

function safeIsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeIsDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 4. Workspace Manifest & Env Dataflow (.aileron/port-catalog.json, .env, compose, prisma)
// ---------------------------------------------------------------------------

function classifyUriScheme(value: string): CapabilityPortKind | null {
  const v = value.trim().replace(/^["']|["']$/g, "");
  if (/^(?:postgres(?:ql)?|mysql2?|mariadb|mongodb(?:\+srv)?|mssql|sqlserver|sqlite|libsql|clickhouse):\/\//i.test(v)) {
    return "db";
  }
  if (/^file:.*\.(?:db|sqlite3?)$/i.test(v)) return "db";
  if (/^(?:rediss?|valkey|memcached):\/\//i.test(v)) return "cache";
  if (/^(?:amqps?|mqtts?|nats|kafka|stomp|pulsar):\/\//i.test(v)) return "mq";
  if (/^(?:s3|gs|azblob|file):\/\//i.test(v)) return "fs";
  if (/^https?:\/\//i.test(v)) return "http";
  return null;
}

function classifyDockerImage(image: string): CapabilityPortKind | null {
  const lower = image.toLowerCase();
  if (/(?:postgres|mysql|mariadb|mongo|sqlite|clickhouse|cockroach|timescale|surrealdb)/.test(lower)) return "db";
  if (/(?:redis|valkey|memcached|dragonfly|keydb)/.test(lower)) return "cache";
  if (/(?:rabbitmq|kafka|redpanda|nats|mosquitto|emqx|pulsar|activemq)/.test(lower)) return "mq";
  if (/(?:minio|localstack|azurite)/.test(lower)) return "fs";
  return null;
}

export function discoverWorkspaceManifestSignals(workspaceRoot: string): WorkspaceManifestSignals {
  const absRoot = resolve(workspaceRoot);
  const catalogPath = join(absRoot, ".aileron", "port-catalog.json");
  const catalog = safeReadJson<PortCatalogFile>(catalogPath) ?? {};

  const envKinds = new Map<string, CapabilityPortKind>();
  if (catalog.env) {
    for (const [k, entry] of Object.entries(catalog.env)) {
      envKinds.set(k, entry.kind);
    }
  }

  for (const envName of [".env.example", ".env.sample", ".env.template", ".env"]) {
    const raw = safeReadUtf8(join(absRoot, envName));
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (!envKinds.has(key)) {
        const kind = classifyUriScheme(val);
        if (kind) envKinds.set(key, kind);
      }
    }
  }

  const composeServiceKinds = new Map<string, CapabilityPortKind>();
  for (const composeName of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    const raw = safeReadUtf8(join(absRoot, composeName));
    if (!raw) continue;
    let currentService: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const svcMatch = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (svcMatch) {
        currentService = svcMatch[1] ?? null;
        continue;
      }
      if (currentService) {
        const imgMatch = /^\s+image:\s*["']?([^\s"'#]+)["']?/.exec(line);
        if (imgMatch && imgMatch[1]) {
          const kind = classifyDockerImage(imgMatch[1]);
          if (kind) composeServiceKinds.set(currentService, kind);
        }
        const envUriMatch = /^\s+-?\s*([A-Z0-9_]+)\s*[:=]\s*["']?([^\s"']+)["']?/.exec(line);
        if (envUriMatch && envUriMatch[1] && envUriMatch[2] && !envKinds.has(envUriMatch[1])) {
          const kind = classifyUriScheme(envUriMatch[2]);
          if (kind) envKinds.set(envUriMatch[1], kind);
        }
      }
    }
  }

  const prismaModels = new Set<string>();
  const prismaSchema = safeReadUtf8(join(absRoot, "prisma", "schema.prisma"));
  if (prismaSchema) {
    for (const match of prismaSchema.matchAll(/^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) {
      if (match[1]) prismaModels.add(match[1].toLowerCase());
    }
  }

  return {
    catalog,
    envKinds,
    prismaModels,
    composeServiceKinds,
  };
}

// ---------------------------------------------------------------------------
// 5. Transitive Dependency Graph BFS through node_modules
// ---------------------------------------------------------------------------

export function extractPackageRootName(specifier: string): string {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return specifier;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function computeLockfileHash(workspaceRoot: string): string {
  const hash = createHash("sha256");
  for (const name of [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    ".aileron/port-catalog.json",
  ]) {
    const full = join(workspaceRoot, name);
    try {
      const st = statSync(full);
      hash.update(`${name}:${st.size}:${Math.floor(st.mtimeMs)};`);
    } catch {
      // file absent
    }
  }
  return hash.digest("hex").slice(0, 16);
}

function findPackageDir(workspaceRoot: string, packageName: string): string | null {
  let cur = resolve(workspaceRoot);
  for (let up = 0; up < 5; up++) {
    const candidate = join(cur, "node_modules", packageName);
    if (safeIsDir(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

interface RawPkgJson {
  readonly main?: string;
  readonly module?: string;
  readonly exports?: unknown;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly gypfile?: boolean;
  readonly binary?: unknown;
}

function collectExportEntryPaths(exportsField: unknown, out: string[]): void {
  if (out.length >= 4) return;
  if (typeof exportsField === "string") {
    if (exportsField.startsWith(".")) out.push(exportsField);
    return;
  }
  if (exportsField && typeof exportsField === "object") {
    for (const val of Object.values(exportsField as Record<string, unknown>)) {
      collectExportEntryPaths(val, out);
      if (out.length >= 4) return;
    }
  }
}

function extractSpecifiersFromSourceText(sourceText: string): {
  readonly imports: readonly string[];
  readonly globals: readonly string[];
} {
  const imports = new Set<string>();
  const globals = new Set<string>();

  // Parse with TypeScript scanner/AST only when small & valid; fast regex-free token scan via TS Scanner
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, sourceText);
  let prevToken = ts.SyntaxKind.Unknown;
  let prevIdent = "";
  let prevPrevIdent = "";

  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    if (tok === ts.SyntaxKind.StringLiteral) {
      const lit = scanner.getTokenValue();
      if (
        prevToken === ts.SyntaxKind.FromKeyword ||
        prevToken === ts.SyntaxKind.ImportKeyword ||
        (prevToken === ts.SyntaxKind.OpenParenToken && (prevIdent === "require" || prevIdent === "import"))
      ) {
        if (lit) imports.add(lit);
      }
    } else if (tok === ts.SyntaxKind.OpenParenToken) {
      if (prevIdent === "fetch" && prevPrevIdent !== ".") {
        globals.add("global:fetch");
      } else if (
        prevPrevIdent === "Bun" &&
        (prevIdent === "file" || prevIdent === "write" || prevIdent === "spawn" || prevIdent === "spawnSync" || prevIdent === "connect")
      ) {
        globals.add(`global:Bun.${prevIdent}`);
      } else if (prevIdent === "WebSocket") {
        globals.add("global:WebSocket");
      }
    } else if (
      tok === ts.SyntaxKind.Identifier ||
      tok === ts.SyntaxKind.RequireKeyword ||
      tok === ts.SyntaxKind.ImportKeyword
    ) {
      const text = scanner.getTokenText();
      if (text === "WebSocket" && prevToken === ts.SyntaxKind.NewKeyword) {
        globals.add("global:WebSocket");
      }
      prevPrevIdent = prevToken === ts.SyntaxKind.DotToken ? prevIdent : "";
      prevIdent = text;
    } else if (tok !== ts.SyntaxKind.DotToken) {
      prevPrevIdent = "";
    }
    prevToken = tok;
    tok = scanner.scan();
  }

  return { imports: [...imports], globals: [...globals] };
}

function globalToOsRoot(globalId: string): OsRootDescriptor {
  if (globalId === "global:fetch") return { rootId: globalId, kind: "http", category: "call_twin" };
  if (globalId === "global:Bun.file" || globalId === "global:Bun.write") {
    return { rootId: globalId, kind: "fs", category: "file_io" };
  }
  if (globalId === "global:Bun.spawn" || globalId === "global:Bun.spawnSync") {
    return { rootId: globalId, kind: "process", category: "ext:process" };
  }
  return { rootId: globalId, kind: "ext", category: "ext:net" };
}

function pickPrimaryKindFromRoots(roots: readonly OsRootDescriptor[]): {
  readonly kind: CapabilityPortKind;
  readonly category: EffectCategory;
} {
  // Prefer concrete OS semantics over generic socket/native root
  for (const r of roots) {
    if (r.kind === "db") return { kind: "db", category: r.category };
  }
  for (const r of roots) {
    if (r.kind === "fs") return { kind: "fs", category: r.category };
  }
  for (const r of roots) {
    if (r.kind === "process") return { kind: "process", category: r.category };
  }
  for (const r of roots) {
    if (r.kind === "http") return { kind: "http", category: r.category };
  }
  const first = roots[0];
  return first ? { kind: first.kind, category: first.category } : { kind: "ext", category: "ext:service" };
}

/**
 * Resolves whether an external package specifier reaches any OS/Runtime root
 * via transitive BFS over node_modules. Cached per workspace graph.
 */
export function resolvePackageCapability(
  specifier: string,
  workspaceRoot: string | undefined,
  manifests?: WorkspaceManifestSignals,
  cache?: Map<string, PackageCapabilityResult>,
): PackageCapabilityResult {
  const pkgRoot = extractPackageRootName(specifier);
  if (cache?.has(specifier)) return cache.get(specifier)!;
  if (cache?.has(pkgRoot)) return cache.get(pkgRoot)!;

  // 1. Exact OS / Runtime Root
  const directRoot = OS_RUNTIME_ROOTS.get(specifier) ?? OS_RUNTIME_ROOTS.get(pkgRoot);
  if (directRoot) {
    const res: PackageCapabilityResult = {
      packageName: pkgRoot,
      status: "proven_impure",
      kind: directRoot.kind,
      category: directRoot.category,
      osRoots: [directRoot.rootId],
      witnessPath: [specifier],
    };
    cache?.set(specifier, res);
    return res;
  }

  // 2. Closed Pure Stdlib
  if (PURE_STDLIB_MODULES.has(specifier) || PURE_STDLIB_MODULES.has(pkgRoot)) {
    const res: PackageCapabilityResult = {
      packageName: pkgRoot,
      status: "proven_pure",
      kind: "ext",
      category: "ext:service",
      osRoots: [],
      witnessPath: [],
    };
    cache?.set(specifier, res);
    return res;
  }

  // 3. Explicit .aileron/port-catalog.json override
  const catalogEntry = manifests?.catalog.packages?.[specifier] ?? manifests?.catalog.packages?.[pkgRoot];
  if (catalogEntry) {
    const res: PackageCapabilityResult = {
      packageName: pkgRoot,
      status: catalogEntry.pure ? "proven_pure" : "proven_impure",
      kind: catalogEntry.kind,
      category: catalogEntry.category ?? defaultCategoryForKind(catalogEntry.kind),
      osRoots: catalogEntry.pure ? [] : ["catalog:override"],
      witnessPath: catalogEntry.pure ? [] : [specifier, "catalog:override"],
      catalogLabel: catalogEntry.label,
    };
    cache?.set(pkgRoot, res);
    return res;
  }

  // 4. Transitive BFS through node_modules when workspaceRoot is available
  if (workspaceRoot) {
    const rootDir = findPackageDir(workspaceRoot, pkgRoot);
    if (rootDir) {
      const visitedPkgs = new Set<string>([pkgRoot]);
      const queue: Array<{ readonly pkg: string; readonly dir: string; readonly path: readonly string[] }> = [
        { pkg: pkgRoot, dir: rootDir, path: [pkgRoot] },
      ];
      const foundRoots: OsRootDescriptor[] = [];
      let bestWitness: readonly string[] = [];
      const MAX_PACKAGES = 24;
      const MAX_DEPTH = 5;

      while (queue.length > 0 && visitedPkgs.size <= MAX_PACKAGES) {
        const cur = queue.shift()!;
        if (cur.path.length > MAX_DEPTH) continue;

        const pkgJson = safeReadJson<RawPkgJson>(join(cur.dir, "package.json"));
        if (pkgJson?.gypfile || pkgJson?.binary) {
          foundRoots.push({ rootId: "native:addon", kind: "ext", category: "ext:native" });
          if (bestWitness.length === 0) bestWitness = [...cur.path, "native:addon"];
        }

        // Check for .node native addon files in package root
        const topEntries = safeReadDir(cur.dir);
        if (topEntries.some((f) => f.endsWith(".node"))) {
          foundRoots.push({ rootId: "native:addon", kind: "ext", category: "ext:native" });
          if (bestWitness.length === 0) bestWitness = [...cur.path, "native:addon"];
        }

        // Collect entry files to scan statically (TS scanner, zero code execution)
        const entryCandidates: string[] = [];
        if (pkgJson?.module) entryCandidates.push(pkgJson.module);
        if (pkgJson?.main) entryCandidates.push(pkgJson.main);
        if (pkgJson?.exports) collectExportEntryPaths(pkgJson.exports, entryCandidates);
        if (entryCandidates.length === 0) {
          entryCandidates.push("index.js", "index.mjs", "index.cjs", "index.ts");
        }

        const scannedFiles = new Set<string>();
        const fileQueue: string[] = [];
        for (const relEntry of entryCandidates) {
          const full = resolve(cur.dir, relEntry);
          if (safeIsFile(full)) fileQueue.push(full);
          else {
            for (const ext of [".js", ".mjs", ".cjs", ".ts"]) {
              if (safeIsFile(full + ext)) {
                fileQueue.push(full + ext);
                break;
              }
            }
          }
        }

        const discoveredDepSpecs = new Set<string>();
        if (pkgJson?.dependencies) {
          for (const dep of Object.keys(pkgJson.dependencies)) {
            discoveredDepSpecs.add(dep);
          }
        }

        while (fileQueue.length > 0 && scannedFiles.size < 6) {
          const fPath = fileQueue.shift()!;
          if (scannedFiles.has(fPath)) continue;
          scannedFiles.add(fPath);
          const text = safeReadUtf8(fPath, 49152);
          if (!text) continue;
          const { imports, globals } = extractSpecifiersFromSourceText(text);
          for (const g of globals) {
            const desc = globalToOsRoot(g);
            foundRoots.push(desc);
            if (bestWitness.length === 0) bestWitness = [...cur.path, desc.rootId];
          }
          for (const imp of imports) {
            if (imp.endsWith(".node")) {
              foundRoots.push({ rootId: "native:addon", kind: "ext", category: "ext:native" });
              if (bestWitness.length === 0) bestWitness = [...cur.path, "native:addon"];
              continue;
            }
            if (imp.startsWith(".")) {
              const base = resolve(dirname(fPath), imp);
              for (const cand of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, join(base, "index.js")]) {
                if (safeIsFile(cand) && !scannedFiles.has(cand) && fileQueue.length < 10) {
                  fileQueue.push(cand);
                  break;
                }
              }
              continue;
            }
            discoveredDepSpecs.add(imp);
          }
        }

        for (const depSpec of discoveredDepSpecs) {
          const depRoot = extractPackageRootName(depSpec);
          const osRoot = OS_RUNTIME_ROOTS.get(depSpec) ?? OS_RUNTIME_ROOTS.get(depRoot);
          if (osRoot) {
            foundRoots.push(osRoot);
            if (bestWitness.length === 0) bestWitness = [...cur.path, osRoot.rootId];
            continue;
          }
          if (PURE_STDLIB_MODULES.has(depSpec) || PURE_STDLIB_MODULES.has(depRoot)) continue;
          if (visitedPkgs.has(depRoot)) continue;
          visitedPkgs.add(depRoot);

          const depDir =
            safeIsDir(join(cur.dir, "node_modules", depRoot))
              ? join(cur.dir, "node_modules", depRoot)
              : findPackageDir(workspaceRoot, depRoot);
          if (depDir) {
            queue.push({ pkg: depRoot, dir: depDir, path: [...cur.path, depRoot] });
          }
        }
      }

      if (foundRoots.length > 0) {
        const primary = pickPrimaryKindFromRoots(foundRoots);
        const res: PackageCapabilityResult = {
          packageName: pkgRoot,
          status: "proven_impure",
          kind: primary.kind,
          category: primary.category,
          osRoots: [...new Set(foundRoots.map((r) => r.rootId))].sort(),
          witnessPath: bestWitness,
        };
        cache?.set(pkgRoot, res);
        return res;
      }

      const pureRes: PackageCapabilityResult = {
        packageName: pkgRoot,
        status: "proven_pure",
        kind: "ext",
        category: "ext:service",
        osRoots: [],
        witnessPath: [],
      };
      cache?.set(pkgRoot, pureRes);
      return pureRes;
    }
  }

  // 5. Unresolved (node_modules not installed / isolated snippet)
  const unresolved: PackageCapabilityResult = {
    packageName: pkgRoot,
    status: "unresolved",
    kind: "ext",
    category: "ext:service",
    osRoots: [],
    witnessPath: [],
  };
  cache?.set(pkgRoot, unresolved);
  return unresolved;
}

// ---------------------------------------------------------------------------
// 6. Workspace Local Module & Interface -> Implementation -> OS Root Graph
// ---------------------------------------------------------------------------

function resolveLocalImportTarget(
  absFromFile: string,
  specifier: string,
  absRoot: string,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const baseDir = dirname(absFromFile);
  const rawTarget = resolve(baseDir, specifier);
  const stripped = rawTarget.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/i, "");
  const candidates = [
    rawTarget,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    join(stripped, "index.ts"),
    join(stripped, "index.tsx"),
  ];
  for (const cand of candidates) {
    if (safeIsFile(cand)) {
      return relative(absRoot, cand).replace(/\\/g, "/");
    }
  }
  return null;
}

function isNestedCapabilityContainerTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode || !ts.isTypeLiteralNode(typeNode)) return false;
  let subObjectMembers = 0;
  for (const m of typeNode.members) {
    if (ts.isPropertySignature(m) && m.type) {
      if (ts.isTypeLiteralNode(m.type)) {
        const hasMethod = m.type.members.some(
          (inner) =>
            ts.isMethodSignature(inner) ||
            (ts.isPropertySignature(inner) && inner.type !== undefined && ts.isFunctionTypeNode(inner.type)),
        );
        if (hasMethod) subObjectMembers++;
      } else if (ts.isTypeReferenceNode(m.type)) {
        subObjectMembers++;
      }
    }
  }
  return subObjectMembers >= 2;
}

const workspaceGraphCache = new Map<string, WorkspaceCapabilityGraph>();

/**
 * Builds (or returns lockfile-cached) WorkspaceCapabilityGraph:
 *   - Discovers manifests (.aileron/port-catalog.json, .env*, docker-compose, prisma)
 *   - Resolves external package imports via node_modules OS-root BFS
 *   - Propagates OS-root reachability through local workspace modules
 *   - Binds `interface IPort` <- `class Impl implements IPort` to Impl's OS-root capabilities
 */
export function buildWorkspaceCapabilityGraph(
  rootDir: string,
  parsedFiles: ReadonlyMap<string, ts.SourceFile>,
): WorkspaceCapabilityGraph {
  const absRoot = resolve(rootDir);
  const lockfileHash = computeLockfileHash(absRoot);
  const cacheKey = `${absRoot}|${lockfileHash}|${parsedFiles.size}`;
  const manifests = discoverWorkspaceManifestSignals(absRoot);

  // Reuse package BFS cache across builds if lockfile is unchanged
  const prev = workspaceGraphCache.get(absRoot);
  const packageCache =
    prev && prev.lockfileHash === lockfileHash
      ? prev.packageCache
      : new Map<string, PackageCapabilityResult>();

  const localImportsByFile = new Map<string, string[]>();
  const directFileCapability = new Map<string, PackageCapabilityResult>();
  const interfaceImplementors = new Map<string, Array<{ readonly file: string; readonly className: string }>>();
  const containerTypeNames = new Set<string>();

  for (const [relPath, sf] of parsedFiles) {
    const absFile = resolve(absRoot, relPath);
    const localDeps: string[] = [];
    const directRoots: OsRootDescriptor[] = [];
    let firstWitness: readonly string[] = [];
    let envKindFromFile: CapabilityPortKind | null = null;

    // 1. Scan imports, interface/type container definitions, class `implements`, global I/O, process.env
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          const target = resolveLocalImportTarget(absFile, spec, absRoot);
          if (target) localDeps.push(target);
        } else {
          const cap = resolvePackageCapability(spec, absRoot, manifests, packageCache);
          if (cap.status === "proven_impure") {
            directRoots.push({
              rootId: cap.osRoots[0] ?? spec,
              kind: cap.kind,
              category: cap.category,
            });
            if (firstWitness.length === 0) firstWitness = [relPath, ...cap.witnessPath];
          }
        }
      } else if (ts.isInterfaceDeclaration(stmt)) {
        let nestedCount = 0;
        for (const member of stmt.members) {
          if (ts.isPropertySignature(member) && member.type) {
            if (ts.isTypeLiteralNode(member.type) || ts.isTypeReferenceNode(member.type)) {
              nestedCount++;
            }
          }
        }
        if (nestedCount >= 2) {
          containerTypeNames.add(stmt.name.text);
        }
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        if (isNestedCapabilityContainerTypeNode(stmt.type)) {
          containerTypeNames.add(stmt.name.text);
        }
      } else if (ts.isClassDeclaration(stmt) && stmt.heritageClauses) {
        const className = stmt.name?.text ?? "<anonymous>";
        for (const hc of stmt.heritageClauses) {
          if (hc.token === ts.SyntaxKind.ImplementsKeyword) {
            for (const exprType of hc.types) {
              const ifaceName = exprType.expression.getText(sf);
              const list = interfaceImplementors.get(ifaceName) ?? [];
              list.push({ file: relPath, className });
              interfaceImplementors.set(ifaceName, list);
            }
          }
        }
      }
    }

    // Check global runtime I/O calls & process.env.* dataflow inside this file
    const scanFileEffects = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr) && expr.text === "fetch") {
          directRoots.push({ rootId: "global:fetch", kind: "http", category: "call_twin" });
          if (firstWitness.length === 0) firstWitness = [relPath, "global:fetch"];
        } else if (ts.isPropertyAccessExpression(expr)) {
          const left = expr.expression.getText(sf);
          const m = expr.name.text;
          if (left === "globalThis" && m === "fetch") {
            directRoots.push({ rootId: "global:fetch", kind: "http", category: "call_twin" });
          } else if (left === "Bun" && (m === "file" || m === "write")) {
            directRoots.push({ rootId: `global:Bun.${m}`, kind: "fs", category: "file_io" });
          } else if (left === "Bun" && (m === "spawn" || m === "spawnSync")) {
            directRoots.push({ rootId: `global:Bun.${m}`, kind: "process", category: "ext:process" });
          }
        }
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "process" &&
        node.expression.name.text === "env"
      ) {
        const envKey = node.name.text;
        const manifestKind = manifests.envKinds.get(envKey);
        if (manifestKind && !envKindFromFile) {
          envKindFromFile = manifestKind;
        }
      }
      ts.forEachChild(node, scanFileEffects);
    };
    scanFileEffects(sf);

    localImportsByFile.set(relPath, localDeps);
    if (directRoots.length > 0) {
      const primary = pickPrimaryKindFromRoots(directRoots);
      const refinedKind =
        primary.kind === "ext" && envKindFromFile !== null ? envKindFromFile : primary.kind;
      directFileCapability.set(relPath, {
        packageName: relPath,
        status: "proven_impure",
        kind: refinedKind,
        category: defaultCategoryForKind(refinedKind),
        osRoots: [...new Set(directRoots.map((r) => r.rootId))].sort(),
        witnessPath: firstWitness.length > 0 ? firstWitness : [relPath, directRoots[0]!.rootId],
      });
    } else if (envKindFromFile !== null) {
      directFileCapability.set(relPath, {
        packageName: relPath,
        status: "proven_impure",
        kind: envKindFromFile,
        category: defaultCategoryForKind(envKindFromFile),
        osRoots: ["manifest:env"],
        witnessPath: [relPath, "manifest:env"],
      });
    }
  }

  // 2. Fixed-point transitive propagation across local workspace modules
  const localModuleCapabilities = new Map<string, PackageCapabilityResult>(directFileCapability);
  let changed = true;
  let iterations = 0;
  while (changed && iterations < 12) {
    changed = false;
    iterations++;
    for (const [file, deps] of localImportsByFile) {
      if (localModuleCapabilities.has(file)) continue;
      for (const dep of deps) {
        const depCap = localModuleCapabilities.get(dep);
        if (depCap && depCap.status === "proven_impure") {
          localModuleCapabilities.set(file, {
            packageName: file,
            status: "proven_impure",
            kind: depCap.kind,
            category: depCap.category,
            osRoots: depCap.osRoots,
            witnessPath: [file, ...depCap.witnessPath],
          });
          changed = true;
          break;
        }
      }
    }
  }

  // 3. Interface -> Concrete Implementation -> OS Root capability map
  const interfaceCapabilities = new Map<string, PackageCapabilityResult>();
  if (manifests.catalog.interfaces) {
    for (const [ifaceName, entry] of Object.entries(manifests.catalog.interfaces)) {
      if (!entry.pure) {
        interfaceCapabilities.set(ifaceName, {
          packageName: ifaceName,
          status: "proven_impure",
          kind: entry.kind,
          category: entry.category ?? defaultCategoryForKind(entry.kind),
          osRoots: ["catalog:interface"],
          witnessPath: [ifaceName, "catalog:interface"],
          catalogLabel: entry.label,
        });
      }
    }
  }

  for (const [ifaceName, impls] of interfaceImplementors) {
    if (interfaceCapabilities.has(ifaceName)) continue;
    for (const impl of impls) {
      const cap = localModuleCapabilities.get(impl.file);
      if (cap && cap.status === "proven_impure") {
        interfaceCapabilities.set(ifaceName, {
          packageName: ifaceName,
          status: "proven_impure",
          kind: cap.kind,
          category: cap.category,
          osRoots: cap.osRoots,
          witnessPath: [`interface:${ifaceName}`, `impl:${impl.className}`, ...cap.witnessPath],
        });
        break;
      }
    }
  }

  const graph: WorkspaceCapabilityGraph = {
    rootDir: absRoot,
    lockfileHash,
    manifests,
    packageCache,
    localModuleCapabilities,
    interfaceCapabilities,
    containerTypeNames,
  };
  workspaceGraphCache.set(absRoot, graph);
  void cacheKey;
  return graph;
}

export function isNestedCapabilityType(
  typeNode: ts.TypeNode | undefined,
  graph?: WorkspaceCapabilityGraph,
): boolean {
  if (!typeNode) return false;
  if (isNestedCapabilityContainerTypeNode(typeNode)) return true;
  if (graph && ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    return graph.containerTypeNames.has(typeNode.typeName.text);
  }
  return false;
}

export function clearWorkspaceCapabilityCache(): void {
  workspaceGraphCache.clear();
  localFileProbeCache.clear();
}

export interface FileCapabilityContext {
  readonly pureExternalReceivers: ReadonlySet<string>;
  readonly fsReceivers: ReadonlySet<string>;
  readonly dbReceivers: ReadonlySet<string>;
  readonly httpReceivers: ReadonlySet<string>;
  readonly mqReceivers: ReadonlySet<string>;
  readonly transportReceivers: ReadonlySet<string>;
  readonly processReceivers: ReadonlySet<string>;
  readonly ioHints: {
    readonly dbReceivers: readonly string[];
    readonly transportReceivers: readonly string[];
  };
}

interface LocalFileProbeEntry {
  readonly mtimeMs: number;
  readonly cap: PackageCapabilityResult | null;
}

const localFileProbeCache = new Map<string, LocalFileProbeEntry>();

function findNearestPackageSrcRoot(absFile: string, absWorkspaceRoot: string): string | null {
  let cur = dirname(absFile);
  for (let i = 0; i < 8; i++) {
    const srcDir = join(cur, "src");
    if (safeIsDir(srcDir) && safeIsFile(join(cur, "package.json"))) {
      return srcDir;
    }
    if (cur === absWorkspaceRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rootSrc = join(absWorkspaceRoot, "src");
  return safeIsDir(rootSrc) ? rootSrc : null;
}

function resolveImportFileOnDisk(
  relFilePath: string,
  specifier: string,
  absWorkspaceRoot: string,
): string | null {
  const absFrom = resolve(absWorkspaceRoot, relFilePath);
  let rawTarget: string | null = null;

  if (specifier.startsWith(".")) {
    rawTarget = resolve(dirname(absFrom), specifier);
  } else if (specifier.startsWith("@/") || specifier.startsWith("~/")) {
    const srcRoot = findNearestPackageSrcRoot(absFrom, absWorkspaceRoot);
    if (srcRoot) {
      rawTarget = resolve(srcRoot, specifier.slice(2));
    }
  }
  if (!rawTarget) return null;

  const stripped = rawTarget.replace(/\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/i, "");
  for (const cand of [
    rawTarget,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    join(stripped, "index.ts"),
    join(stripped, "index.tsx"),
    join(stripped, "index.js"),
  ]) {
    if (safeIsFile(cand)) return cand;
  }
  return null;
}

function probeLocalFileCapability(
  absFile: string,
  absWorkspaceRoot: string,
  manifests: WorkspaceManifestSignals,
  packageCache: Map<string, PackageCapabilityResult>,
  depth = 0,
  visiting = new Set<string>(),
): PackageCapabilityResult | null {
  if (depth > 2 || visiting.has(absFile)) return null;
  let mtimeMs = 0;
  try {
    const st = statSync(absFile);
    if (!st.isFile()) return null;
    mtimeMs = Math.floor(st.mtimeMs);
  } catch {
    return null;
  }
  const cached = localFileProbeCache.get(absFile);
  if (cached && cached.mtimeMs === mtimeMs) return cached.cap;

  visiting.add(absFile);
  const text = safeReadUtf8(absFile, 49152);
  if (!text) {
    localFileProbeCache.set(absFile, { mtimeMs, cap: null });
    return null;
  }

  const { imports, globals } = extractSpecifiersFromSourceText(text);
  const foundRoots: OsRootDescriptor[] = [];
  let witness: readonly string[] = [];

  for (const g of globals) {
    const desc = globalToOsRoot(g);
    foundRoots.push(desc);
    if (witness.length === 0) witness = [relative(absWorkspaceRoot, absFile), desc.rootId];
  }

  for (const imp of imports) {
    if (imp.startsWith(".") || imp.startsWith("@/") || imp.startsWith("~/")) {
      const target = resolveImportFileOnDisk(
        relative(absWorkspaceRoot, absFile),
        imp,
        absWorkspaceRoot,
      );
      if (target) {
        const subCap = probeLocalFileCapability(
          target,
          absWorkspaceRoot,
          manifests,
          packageCache,
          depth + 1,
          visiting,
        );
        if (subCap && subCap.status === "proven_impure") {
          foundRoots.push({
            rootId: subCap.osRoots[0] ?? imp,
            kind: subCap.kind,
            category: subCap.category,
          });
          if (witness.length === 0) {
            witness = [relative(absWorkspaceRoot, absFile), ...subCap.witnessPath];
          }
        }
      }
      continue;
    }

    const pkgCap = resolvePackageCapability(imp, absWorkspaceRoot, manifests, packageCache);
    if (pkgCap.status === "proven_impure") {
      foundRoots.push({
        rootId: pkgCap.osRoots[0] ?? imp,
        kind: pkgCap.kind,
        category: pkgCap.category,
      });
      if (witness.length === 0) {
        witness = [relative(absWorkspaceRoot, absFile), ...pkgCap.witnessPath];
      }
    }
  }

  const result: PackageCapabilityResult | null =
    foundRoots.length > 0
      ? (() => {
          const primary = pickPrimaryKindFromRoots(foundRoots);
          return {
            packageName: relative(absWorkspaceRoot, absFile),
            status: "proven_impure" as const,
            kind: primary.kind,
            category: primary.category,
            osRoots: [...new Set(foundRoots.map((r) => r.rootId))].sort(),
            witnessPath: witness,
          };
        })()
      : null;

  localFileProbeCache.set(absFile, { mtimeMs, cap: result });
  return result;
}

const JS_TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

/**
 * Derives fast, lockfile-cached capability sets (pure external npm packages,
 * fs/db/http/mq/transport/process receivers, and IOContractHints) for an arbitrary
 * file map + optional workspaceRoot. Consumed by behavior-engine.ts and v1-to-v2-lower.ts.
 */
export function deriveFilesCapabilityContext(
  files: Readonly<Record<string, string>>,
  workspaceRoot?: string,
): FileCapabilityContext {
  const pureExternalReceivers = new Set<string>();
  const fsReceivers = new Set<string>();
  const dbReceivers = new Set<string>();
  const httpReceivers = new Set<string>();
  const mqReceivers = new Set<string>();
  const transportReceivers = new Set<string>();
  const processReceivers = new Set<string>();

  const absRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
  const lockfileHash = absRoot ? computeLockfileHash(absRoot) : "";
  const prevGraph = absRoot ? workspaceGraphCache.get(absRoot) : undefined;
  const manifests: WorkspaceManifestSignals =
    prevGraph && prevGraph.lockfileHash === lockfileHash
      ? prevGraph.manifests
      : absRoot
        ? discoverWorkspaceManifestSignals(absRoot)
        : {
            catalog: {},
            envKinds: new Map(),
            prismaModels: new Set(),
            composeServiceKinds: new Map(),
          };
  const packageCache =
    prevGraph && prevGraph.lockfileHash === lockfileHash
      ? prevGraph.packageCache
      : new Map<string, PackageCapabilityResult>();

  const registerCap = (
    ident: string,
    cap: PackageCapabilityResult,
    isExternalPackage: boolean,
  ): void => {
    if (!ident) return;
    if (cap.status === "proven_pure") {
      if (isExternalPackage) pureExternalReceivers.add(ident);
      return;
    }
    if (cap.status !== "proven_impure") return;
    switch (cap.kind) {
      case "fs":
        fsReceivers.add(ident);
        break;
      case "db":
        dbReceivers.add(ident);
        break;
      case "http":
        httpReceivers.add(ident);
        transportReceivers.add(ident);
        break;
      case "mq":
        mqReceivers.add(ident);
        transportReceivers.add(ident);
        break;
      case "process":
        processReceivers.add(ident);
        break;
      case "ext":
        transportReceivers.add(ident);
        break;
      case "cache":
        dbReceivers.add(ident);
        break;
    }
  };

  for (const [filePath, sourceText] of Object.entries(files)) {
    if (!JS_TS_EXT_RE.test(filePath)) continue;
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
    const symbolCaps = new Map<string, { readonly cap: PackageCapabilityResult; readonly isExt: boolean }>();

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text;
      const isLocal = spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("~/");

      let cap: PackageCapabilityResult | null = null;
      if (!isLocal) {
        cap = resolvePackageCapability(spec, absRoot, manifests, packageCache);
      } else if (absRoot) {
        const target = resolveImportFileOnDisk(filePath, spec, absRoot);
        if (target) {
          cap = probeLocalFileCapability(target, absRoot, manifests, packageCache);
        }
      }
      if (!cap) continue;

      const bindIdent = (name: string): void => {
        symbolCaps.set(name, { cap: cap!, isExt: !isLocal });
        registerCap(name, cap!, !isLocal);
      };

      if (clause.name) bindIdent(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindIdent(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) bindIdent(el.name.text);
          }
        }
      }
    }

    // Propagate through top-level instantiations (`const client = new Imported(...)`, `const api = Imported.create(...)`)
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        let init: ts.Expression = decl.initializer;
        while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isNonNullExpression(init)) {
          init = init.expression;
        }
        let rootIdent: string | null = null;
        if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
          rootIdent = init.expression.text;
        } else if (ts.isCallExpression(init)) {
          if (ts.isIdentifier(init.expression)) rootIdent = init.expression.text;
          else if (
            ts.isPropertyAccessExpression(init.expression) &&
            ts.isIdentifier(init.expression.expression)
          ) {
            rootIdent = init.expression.expression.text;
          }
        }
        if (rootIdent && symbolCaps.has(rootIdent)) {
          const base = symbolCaps.get(rootIdent)!;
          registerCap(decl.name.text, base.cap, base.isExt);
        }
      }
    }
  }

  return {
    pureExternalReceivers,
    fsReceivers,
    dbReceivers,
    httpReceivers,
    mqReceivers,
    transportReceivers,
    processReceivers,
    ioHints: {
      dbReceivers: [...dbReceivers].sort(),
      transportReceivers: [...transportReceivers].sort(),
    },
  };
}
