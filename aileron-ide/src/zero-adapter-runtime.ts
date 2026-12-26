// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Unified Zero-Adapter Dynamic Runtime for TypeScript modules and test suites.
 * Features:
 *   1) Deterministic virtual clock (fixedNowMs) + virtualized timers (setTimeout/setInterval
 *      fast-forward) for 0.00% clock false positives and <100ms backoff execution.
 *   2) Generic module loader with lazy barrel resolution (`loadBarrelLazy` + `export { ... }`),
 *      standard Web globals (`Response`, `Request`, `Headers`, `DOMException`), shared VM
 *      context, configurable path aliases, and `Reflect` metadata preservation.
 *   3) 5-channel behavioral fingerprint (`exportReturns`, `thrown`, `boundaryCalls`,
 *      `inputMutations`, `postStates`) plus auxiliary `signals` channel and 2-run volatility mask.
 *   4) Automatic mock-only spec detector flagging unit specs with 0% real production module
 *      imports or 0% production branch reachability.
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local. */
import assert from "node:assert";
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as realHttp from "node:http";
import { createRequire } from "node:module";
import * as realNet from "node:net";
import os from "node:os";
import path, { dirname, extname, resolve } from "node:path";
import stream from "node:stream";
import urlMod from "node:url";
import util from "node:util";
import vm from "node:vm";
import { expect as bunExpect, mock as bunMock } from "bun:test";
import ts from "typescript";
import { instrumentTypeScriptSource } from "./ast-merkle-cache.ts";

export class SandboxAirGapError extends Error {
  readonly moduleName: string;
  readonly operation: string;

  constructor(moduleName: string, operation: string) {
    super(`Sandbox air-gap blocked ${moduleName}.${operation}`);
    this.name = "SandboxAirGapError";
    this.moduleName = moduleName;
    this.operation = operation;
  }
}

export interface AirGapBlockedAttempt {
  readonly moduleName: string;
  readonly operation: string;
}

export const AIR_GAP_BLOCKED_MODULES: ReadonlySet<string> = new Set([
  "net",
  "node:net",
  "tls",
  "node:tls",
  "dgram",
  "node:dgram",
  "dns",
  "node:dns",
  "http",
  "node:http",
  "https",
  "node:https",
  "http2",
  "node:http2",
  "child_process",
  "node:child_process",
]);

const AIR_GAP_SAFE_ENV_KEYS: readonly string[] = [
  "NODE_ENV",
  "TZ",
  "LANG",
  "LC_ALL",
  "TMPDIR",
];

/**
 * Derives an air-gapped process object for VM sandboxes:
 * - `exit`, `abort`, and `kill` throw catchable sandbox errors instead of terminating the host.
 * - `env` is scrubbed to a minimal safe allowlist (NODE_ENV, TZ, LANG, LC_ALL, TMPDIR) plus
 *   explicit `envOverrides`, stripping all database URLs, credentials, tokens, and cloud keys.
 */
export function createAirGappedProcess(
  envOverrides?: Readonly<Record<string, string>>,
): NodeJS.Process {
  const scrubbedEnv: Record<string, string> = {};
  for (const key of AIR_GAP_SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") {
      scrubbedEnv[key] = val;
    }
  }
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      scrubbedEnv[k] = v;
    }
  }
  return Object.create(process, {
    env: {
      value: scrubbedEnv,
      enumerable: true,
      configurable: true,
      writable: true,
    },
    exit: {
      value: (code?: number): never => {
        throw new Error(`sandbox process.exit(${String(code ?? 0)})`);
      },
      enumerable: true,
      configurable: true,
    },
    abort: {
      value: (): never => {
        throw new Error("sandbox process.abort()");
      },
      enumerable: true,
      configurable: true,
    },
    kill: {
      value: (): never => {
        throw new Error("sandbox process.kill()");
      },
      enumerable: true,
      configurable: true,
    },
  }) as NodeJS.Process;
}

/**
 * Creates a strict air-gap stub for Node network and child-process modules inside a VM.
 * Blocks outbound sockets, DNS lookups, HTTP/TLS requests, and subprocess spawns with a typed
 * `SandboxAirGapError` while preserving pure in-memory helpers (`net.isIP`, `net.BlockList`,
 * `http.STATUS_CODES`, `http.METHODS`).
 */
export function createAirGappedNetworkStub(
  moduleName: string,
  onBlocked?: (attempt: AirGapBlockedAttempt) => void,
): Record<string, unknown> {
  const bare = moduleName.startsWith("node:") ? moduleName.slice(5) : moduleName;

  const blockSync = (operation: string): ((..._args: unknown[]) => never) => {
    return (..._args: unknown[]): never => {
      onBlocked?.({ moduleName, operation });
      throw new SandboxAirGapError(moduleName, operation);
    };
  };

  const blockCtor = (operation: string): UnknownCtor => {
    return class AirGapBlockedCtor {
      constructor() {
        onBlocked?.({ moduleName, operation });
        throw new SandboxAirGapError(moduleName, operation);
      }
    } as unknown as UnknownCtor;
  };

  const blockAsync = (operation: string): ((..._args: unknown[]) => Promise<never>) => {
    return async (..._args: unknown[]): Promise<never> => {
      onBlocked?.({ moduleName, operation });
      throw new SandboxAirGapError(moduleName, operation);
    };
  };

  const base: Record<string, unknown> = { __esModule: true };

  if (bare === "net") {
    base.isIP = realNet.isIP;
    base.isIPv4 = realNet.isIPv4;
    base.isIPv6 = realNet.isIPv6;
    base.BlockList = realNet.BlockList;
    base.connect = blockSync("connect");
    base.createConnection = blockSync("createConnection");
    base.createServer = blockSync("createServer");
    base.Socket = blockCtor("Socket");
    base.Server = blockCtor("Server");
  } else if (bare === "tls") {
    base.connect = blockSync("connect");
    base.createServer = blockSync("createServer");
    base.TLSSocket = blockCtor("TLSSocket");
    base.Server = blockCtor("Server");
    base.createSecureContext = blockSync("createSecureContext");
  } else if (bare === "dgram") {
    base.createSocket = blockSync("createSocket");
    base.Socket = blockCtor("Socket");
  } else if (bare === "dns") {
    base.lookup = blockSync("lookup");
    base.lookupService = blockSync("lookupService");
    base.resolve = blockSync("resolve");
    base.resolve4 = blockSync("resolve4");
    base.resolve6 = blockSync("resolve6");
    base.resolveTxt = blockSync("resolveTxt");
    base.resolveSrv = blockSync("resolveSrv");
    base.reverse = blockSync("reverse");
    base.Resolver = blockCtor("Resolver");
    base.promises = {
      lookup: blockAsync("promises.lookup"),
      resolve: blockAsync("promises.resolve"),
      resolve4: blockAsync("promises.resolve4"),
      resolve6: blockAsync("promises.resolve6"),
      resolveTxt: blockAsync("promises.resolveTxt"),
      resolveSrv: blockAsync("promises.resolveSrv"),
      reverse: blockAsync("promises.reverse"),
    };
  } else if (bare === "http") {
    base.STATUS_CODES = realHttp.STATUS_CODES;
    base.METHODS = realHttp.METHODS;
    base.request = blockSync("request");
    base.get = blockSync("get");
    base.createServer = blockSync("createServer");
    base.Agent = blockCtor("Agent");
    base.Server = blockCtor("Server");
    base.ClientRequest = blockCtor("ClientRequest");
    base.globalAgent = {};
  } else if (bare === "https") {
    base.request = blockSync("request");
    base.get = blockSync("get");
    base.createServer = blockSync("createServer");
    base.Agent = blockCtor("Agent");
    base.Server = blockCtor("Server");
    base.globalAgent = {};
  } else if (bare === "http2") {
    base.connect = blockSync("connect");
    base.createServer = blockSync("createServer");
    base.createSecureServer = blockSync("createSecureServer");
  } else if (bare === "child_process") {
    base.spawn = blockSync("spawn");
    base.spawnSync = blockSync("spawnSync");
    base.exec = blockSync("exec");
    base.execSync = blockSync("execSync");
    base.execFile = blockSync("execFile");
    base.execFileSync = blockSync("execFileSync");
    base.fork = blockSync("fork");
  }

  const stubProxy: Record<string, unknown> = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "default") return stubProxy;
      if (prop === "then") return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (typeof prop === "symbol") return undefined;
      return blockSync(String(prop));
    },
  });

  return stubProxy;
}

export type UnknownFn = (...args: unknown[]) => unknown;
type UnknownCtor = new (...args: unknown[]) => Record<string, unknown>;

export interface VirtualTimerHandle {
  readonly id: number;
  unref(): VirtualTimerHandle;
  ref(): VirtualTimerHandle;
  [Symbol.toPrimitive](): number;
}

export interface VirtualClockOptions {
  readonly fixedNowMs?: number;
  readonly autoFastForwardTimeouts?: boolean;
  readonly maxAutoFastForwardSteps?: number;
}

interface ScheduledVirtualTimer {
  readonly id: number;
  readonly cb: UnknownFn;
  readonly args: readonly unknown[];
  nextAt: number;
  readonly intervalMs: number | null;
  cleared: boolean;
}

export interface VirtualClock {
  readonly DateCtor: DateConstructor;
  now(): number;
  setNow(epochMs: number): void;
  setTimeout(cb: UnknownFn, ms?: number, ...args: unknown[]): VirtualTimerHandle;
  clearTimeout(handle: number | VirtualTimerHandle | undefined): void;
  setInterval(cb: UnknownFn, ms?: number, ...args: unknown[]): VirtualTimerHandle;
  clearInterval(handle: number | VirtualTimerHandle | undefined): void;
  advanceBy(ms: number): number;
  advanceByAsync(ms: number): Promise<number>;
  flushPendingTimeouts(maxSteps?: number, maxVirtualMs?: number): Promise<number>;
  clearAll(): void;
  pendingCount(): number;
  getVirtualElapsedMs(): number;
}

export const DEFAULT_FIXED_NOW_MS = 1_700_000_000_000;

/**
 * Deterministic virtual clock and timer scheduler.
 * Supports both manual time advancement and automatic microtask fast-forward
 * of one-shot setTimeout backoff delays so long sleeps finish in milliseconds.
 */
export function createVirtualClock(
  options: VirtualClockOptions = {},
): VirtualClock {
  const startMs = options.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const autoFastForward = options.autoFastForwardTimeouts ?? false;
  const maxAutoSteps = options.maxAutoFastForwardSteps ?? 256;
  let currentNowMs = startMs;
  let nextTimerId = 1;
  let autoStepsExecuted = 0;
  let drainScheduled = false;
  const timers = new Map<number, ScheduledVirtualTimer>();
  const RealDate = Date;

  class VirtualDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(currentNowMs);
      } else if (args.length === 1) {
        super(args[0] as string | number | Date);
      } else {
        super(
          args[0] as number,
          args[1] as number,
          (args[2] as number | undefined) ?? 1,
          (args[3] as number | undefined) ?? 0,
          (args[4] as number | undefined) ?? 0,
          (args[5] as number | undefined) ?? 0,
          (args[6] as number | undefined) ?? 0,
        );
      }
    }
    static override now(): number {
      return currentNowMs;
    }
    static [Symbol.hasInstance](instance: unknown): boolean {
      return instance instanceof RealDate;
    }
  }

  const makeHandle = (id: number): VirtualTimerHandle => {
    const handle: VirtualTimerHandle = {
      id,
      unref: () => handle,
      ref: () => handle,
      [Symbol.toPrimitive]: () => id,
    };
    return handle;
  };

  const scheduleAutoDrain = (): void => {
    if (!autoFastForward || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      while (autoStepsExecuted < maxAutoSteps) {
        let earliest: ScheduledVirtualTimer | undefined;
        for (const entry of timers.values()) {
          if (!entry.cleared && entry.intervalMs === null) {
            if (!earliest || entry.nextAt < earliest.nextAt) {
              earliest = entry;
            }
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        if (earliest.nextAt > currentNowMs) {
          currentNowMs = earliest.nextAt;
        }
        autoStepsExecuted++;
        earliest.cb(...earliest.args);
      }
    });
  };

  const advanceBy = (ms: number): number => {
    const delta = Math.max(0, ms);
    const target = currentNowMs + delta;
    let fired = 0;
    const maxLoop = 1000;
    while (fired < maxLoop) {
      let earliest: ScheduledVirtualTimer | undefined;
      for (const entry of timers.values()) {
        if (!entry.cleared && entry.nextAt <= target) {
          if (!earliest || entry.nextAt < earliest.nextAt) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      currentNowMs = earliest.nextAt;
      if (earliest.intervalMs !== null) {
        earliest.nextAt += earliest.intervalMs;
      } else {
        timers.delete(earliest.id);
      }
      fired++;
      earliest.cb(...earliest.args);
    }
    currentNowMs = target;
    return fired;
  };

  const flushPendingTimeouts = async (
    maxSteps = 256,
    maxVirtualMs = 600_000,
  ): Promise<number> => {
    let fired = 0;
    const limitAt = currentNowMs + maxVirtualMs;
    while (fired < maxSteps) {
      await Promise.resolve();
      await Promise.resolve();
      let earliest: ScheduledVirtualTimer | undefined;
      for (const entry of timers.values()) {
        if (!entry.cleared && entry.intervalMs === null && entry.nextAt <= limitAt) {
          if (!earliest || entry.nextAt < earliest.nextAt) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      if (earliest.nextAt > currentNowMs) {
        currentNowMs = earliest.nextAt;
      }
      fired++;
      earliest.cb(...earliest.args);
    }
    await Promise.resolve();
    return fired;
  };

  return {
    DateCtor: VirtualDate as unknown as DateConstructor,
    now: () => currentNowMs,
    setNow: (epochMs: number) => {
      currentNowMs = epochMs;
    },
    setTimeout: (cb: UnknownFn, ms = 0, ...args: unknown[]): VirtualTimerHandle => {
      const id = nextTimerId++;
      const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
      timers.set(id, {
        id,
        cb,
        args,
        nextAt: currentNowMs + delay,
        intervalMs: null,
        cleared: false,
      });
      scheduleAutoDrain();
      return makeHandle(id);
    },
    clearTimeout: (handle: number | VirtualTimerHandle | undefined): void => {
      const id = typeof handle === "number" ? handle : handle?.id;
      if (id === undefined) return;
      const entry = timers.get(id);
      if (entry) entry.cleared = true;
      timers.delete(id);
    },
    setInterval: (cb: UnknownFn, ms = 0, ...args: unknown[]): VirtualTimerHandle => {
      const id = nextTimerId++;
      const step = Number.isFinite(ms) ? Math.max(1, ms) : 1;
      timers.set(id, {
        id,
        cb,
        args,
        nextAt: currentNowMs + step,
        intervalMs: step,
        cleared: false,
      });
      return makeHandle(id);
    },
    clearInterval: (handle: number | VirtualTimerHandle | undefined): void => {
      const id = typeof handle === "number" ? handle : handle?.id;
      if (id === undefined) return;
      const entry = timers.get(id);
      if (entry) entry.cleared = true;
      timers.delete(id);
    },
    advanceBy,
    advanceByAsync: async (ms: number): Promise<number> => {
      const fired = advanceBy(ms);
      await Promise.resolve();
      await Promise.resolve();
      return fired;
    },
    flushPendingTimeouts,
    clearAll: (): void => {
      for (const entry of timers.values()) entry.cleared = true;
      timers.clear();
      autoStepsExecuted = 0;
    },
    pendingCount: (): number => timers.size,
    getVirtualElapsedMs: (): number => currentNowMs - startMs,
  };
}

export interface ExportReturnRecord {
  readonly fn: string;
  readonly hash: string;
  readonly value: unknown;
  readonly summary: string;
}

export interface ThrownRecord {
  readonly fn: string;
  readonly errorName: string;
  readonly message: string;
}

export interface BoundaryCallRecord {
  readonly boundary: string;
  readonly args: unknown;
  readonly outcomeKind: "value" | "response" | "error";
  readonly errorMessage?: string;
}

export interface InputMutationRecord {
  readonly fn: string;
  readonly argIndex: number;
  readonly beforeHash: string;
  readonly afterHash: string;
}

export interface PostStateRecord {
  readonly cls: string;
  readonly method: string;
  readonly stateHash: string;
  readonly state: unknown;
}

export interface SignalRecord {
  readonly level: "info" | "warn" | "error";
  readonly msg: string;
}

export interface FiveChannelTrace {
  readonly exportReturns: readonly ExportReturnRecord[];
  readonly thrown: readonly ThrownRecord[];
  readonly boundaryCalls: readonly BoundaryCallRecord[];
  readonly inputMutations: readonly InputMutationRecord[];
  readonly postStates: readonly PostStateRecord[];
  readonly signals: readonly SignalRecord[];
}

export interface BehavioralFingerprint {
  readonly overallHash: string;
  readonly perChannelHashes: {
    readonly exportReturns: string;
    readonly thrown: string;
    readonly boundaryCalls: string;
    readonly inputMutations: string;
    readonly postStates: string;
  };
}

export interface ZeroAdapterTestTrace {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
  readonly channels: FiveChannelTrace;
  readonly fingerprint: BehavioralFingerprint;
  readonly executedFunctions: readonly string[];
  readonly branchDecisions: readonly [number, boolean][];
  readonly discoveredBoundaries: readonly string[];
  readonly virtualElapsedMs: number;
}

export interface ZeroAdapterSuiteRun {
  readonly ok: boolean;
  readonly compileError?: string;
  readonly tests: readonly ZeroAdapterTestTrace[];
  readonly allPassed: boolean;
  readonly totalModuleBranches: number;
  readonly airGapBlockedCount?: number;
}

export interface BoundaryFaultInterceptor {
  (ctx: {
    readonly boundary: string;
    readonly callIndex: number;
    readonly args: readonly unknown[];
    readonly invoke: () => unknown;
  }): { readonly handled: true; readonly result: unknown } | { readonly handled: false };
}

export interface ZeroAdapterTargetSpec {
  readonly id: string;
  readonly modulePath: string;
  readonly testPath: string;
  readonly moduleImportSpecifiers?: readonly string[];
  readonly workspaceRoot?: string;
  readonly pathAliases?: Readonly<Record<string, string>>;
  readonly extraRelativeRoots?: readonly string[];
}

export interface ZeroAdapterRunOptions {
  readonly instrument?: boolean;
  readonly testFilter?: ReadonlySet<string>;
  readonly maxTests?: number;
  readonly overrideModuleSource?: string;
  readonly overrideTestSource?: string;
  readonly fixedNowMs?: number;
  readonly autoFastForwardTimeouts?: boolean;
  readonly boundaryInterceptor?: BoundaryFaultInterceptor;
  readonly testTimeoutMs?: number;
  readonly envOverrides?: Readonly<Record<string, string>>;
}

const hash16 = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);

function isErrorLike(val: unknown): val is { readonly name: string; readonly message: string } {
  if (val instanceof Error) return true;
  if (val === null || typeof val !== "object") return false;
  const rec = val as Record<string, unknown>;
  return (
    typeof rec.name === "string" &&
    typeof rec.message === "string" &&
    (typeof rec.stack === "string" || rec.name.endsWith("Error"))
  );
}

function isErrorSubclassProto(proto: Record<string, unknown> | undefined): boolean {
  if (proto === undefined) return false;
  if (proto instanceof Error) return true;
  let cur: object | null = proto;
  let depth = 0;
  while (cur !== null && depth++ < 16) {
    const ctor = (cur as Record<string, unknown>).constructor;
    if (
      cur === Error.prototype ||
      (typeof ctor === "function" &&
        (ctor.name === "Error" || ctor.name.endsWith("Error")))
    ) {
      return true;
    }
    cur = Object.getPrototypeOf(cur) as object | null;
  }
  return false;
}

export function safeSerialize(
  val: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") {
    return val.length > 400
      ? `${val.slice(0, 180)}...[len:${val.length}:${hash16(val)}]`
      : val;
  }
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "bigint") return `${val.toString()}n`;
  if (typeof val === "symbol") return String(val);
  if (typeof val === "function") return "[Function]";
  if (val instanceof Date) {
    return Number.isNaN(val.getTime())
      ? "Date(Invalid)"
      : `Date(${val.toISOString()})`;
  }
  if (val instanceof RegExp) return val.toString();
  if (isErrorLike(val)) return { __error: val.name, message: val.message };
  if (Buffer.isBuffer(val)) {
    return `Buffer(${val.length}:${hash16(val.toString("hex"))})`;
  }
  if (val instanceof Uint8Array) {
    return `Uint8Array(${val.length}:${hash16(Buffer.from(val).toString("hex"))})`;
  }
  if (depth > 4) return "[MaxDepth]";
  if (typeof val === "object") {
    const obj = val as object;
    if (seen.has(obj)) return "[Circular]";
    seen.add(obj);
    if (val instanceof Map) {
      return {
        __map: [...val.entries()].slice(0, 30).map(([k, v]) => [
          safeSerialize(k, depth + 1, seen),
          safeSerialize(v, depth + 1, seen),
        ]),
      };
    }
    if (val instanceof Set) {
      return {
        __set: [...val.values()].slice(0, 30).map((v) => safeSerialize(v, depth + 1, seen)),
      };
    }
    if (Array.isArray(val)) {
      return val.slice(0, 50).map((item) => safeSerialize(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort().slice(0, 40)) {
      let v: unknown;
      try {
        v = (val as Record<string, unknown>)[k];
      } catch {
        v = "[GetterError]";
      }
      if (typeof v === "function") continue;
      out[k] = safeSerialize(v, depth + 1, seen);
    }
    return out;
  }
  return String(val);
}

export function computeBehavioralFingerprint(
  channels: FiveChannelTrace,
): BehavioralFingerprint {
  const perChannelHashes = {
    exportReturns: hash16(JSON.stringify(channels.exportReturns)),
    thrown: hash16(JSON.stringify(channels.thrown)),
    boundaryCalls: hash16(JSON.stringify(channels.boundaryCalls)),
    inputMutations: hash16(JSON.stringify(channels.inputMutations)),
    postStates: hash16(JSON.stringify(channels.postStates)),
  };
  const overallHash = hash16(JSON.stringify(perChannelHashes));
  return { overallHash, perChannelHashes };
}

interface ReflectWithMetadata {
  getMetadataKeys?: (target: object) => readonly unknown[];
  getMetadata?: (key: unknown, target: object) => unknown;
  defineMetadata?: (key: unknown, value: unknown, target: object) => void;
}

export function copyReflectMetadata(fromObj: object, toObj: object): void {
  const r = Reflect as unknown as ReflectWithMetadata;
  if (
    typeof r.getMetadataKeys !== "function" ||
    typeof r.getMetadata !== "function" ||
    typeof r.defineMetadata !== "function"
  ) {
    return;
  }
  for (const key of r.getMetadataKeys(fromObj)) {
    const val = r.getMetadata(key, fromObj);
    r.defineMetadata(key, val, toObj);
  }
}

export function rewriteImportMetaForCjs(source: string, fileName = "module.ts"): string {
  if (!source.includes("import.meta")) return source;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];

  const isImportMeta = (node: ts.Node): boolean =>
    ts.isMetaProperty(node) &&
    node.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.name.text === "meta";

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && isImportMeta(node.expression)) {
      const prop = node.name.text;
      if (prop === "url") {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: '("file://" + __filename)',
        });
        return;
      }
      if (prop === "dirname" || prop === "dir") {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: "__dirname",
        });
        return;
      }
      if (prop === "filename" || prop === "path") {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: "__filename",
        });
        return;
      }
      if (prop === "env") {
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: "process.env",
        });
        return;
      }
    }
    if (isImportMeta(node)) {
      edits.push({
        start: node.getStart(sf),
        end: node.getEnd(),
        text: '({ url: "file://" + __filename, dirname: __dirname, dir: __dirname, filename: __filename, path: __filename, env: process.env })',
      });
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

const transpileCache = new Map<string, string>();
function transpileCjs(
  source: string,
  cacheable: boolean,
  fileName?: string,
): { readonly ok: true; readonly js: string } | { readonly ok: false; readonly error: string } {
  const extTag = fileName ? extname(fileName).toLowerCase() : ".ts";
  const key = `${extTag}:${hash16(source)}:${source.length}`;
  if (cacheable) {
    const cached = transpileCache.get(key);
    if (cached !== undefined) return { ok: true, js: cached };
  }
  const preprocessed = rewriteImportMetaForCjs(source, fileName ?? "module.ts");
  const out = ts.transpileModule(preprocessed, {
    fileName: fileName ?? "module.ts",
    reportDiagnostics: true,
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  });
  const errors = out.diagnostics?.filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (errors && errors.length > 0) {
    return {
      ok: false,
      error: errors
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
        .join("; ")
        .slice(0, 260),
    };
  }
  const js = out.outputText;
  if (cacheable) {
    if (transpileCache.size > 1024) transpileCache.clear();
    transpileCache.set(key, js);
  }
  return { ok: true, js };
}

function resolveTsFile(baseDir: string, spec: string): string | null {
  const candidates: string[] = [
    resolve(baseDir, spec),
    resolve(baseDir, `${spec}.ts`),
    resolve(baseDir, `${spec}.tsx`),
    resolve(baseDir, `${spec}.mts`),
    resolve(baseDir, `${spec}.cts`),
    resolve(baseDir, `${spec}.js`),
    resolve(baseDir, `${spec}.jsx`),
    resolve(baseDir, `${spec}.mjs`),
    resolve(baseDir, `${spec}.cjs`),
    resolve(baseDir, `${spec}.json`),
    resolve(baseDir, spec, "index.ts"),
    resolve(baseDir, spec, "index.tsx"),
    resolve(baseDir, spec, "index.js"),
  ];
  // ESM/NodeNext TypeScript imports often use .js/.mjs/.cjs extension for .ts source files
  if (/\.(?:js|jsx|mjs|cjs)$/i.test(spec)) {
    const stem = spec.replace(/\.(?:js|jsx|mjs|cjs)$/i, "");
    candidates.push(
      resolve(baseDir, `${stem}.ts`),
      resolve(baseDir, `${stem}.tsx`),
      resolve(baseDir, `${stem}.mts`),
      resolve(baseDir, `${stem}.cts`),
      resolve(baseDir, stem, "index.ts"),
    );
  }
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

const workspaceAliasCache = new Map<string, Readonly<Record<string, string>>>();

/**
 * Discovers workspace package aliases from `packages/*` package.json manifests
 * and `tsconfig.json` `compilerOptions.paths` (strictly read-only, cached per root).
 */
export function discoverWorkspaceAliases(
  workspaceRoot: string,
): Readonly<Record<string, string>> {
  const rootAbs = resolve(workspaceRoot);
  const cached = workspaceAliasCache.get(rootAbs);
  if (cached) return cached;

  const aliases: Record<string, string> = {};
  const packagesDir = resolve(rootAbs, "packages");
  if (existsSync(packagesDir) && statSync(packagesDir).isDirectory()) {
    try {
      for (const entry of readdirSync(packagesDir)) {
        const pkgDir = resolve(packagesDir, entry);
        const pkgJsonPath = resolve(pkgDir, "package.json");
        if (!existsSync(pkgJsonPath) || !statSync(pkgJsonPath).isFile()) continue;
        try {
          const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
            readonly name?: unknown;
          };
          if (typeof parsed.name === "string" && parsed.name.length > 0) {
            const srcDir = resolve(pkgDir, "src");
            const baseDir =
              existsSync(srcDir) && statSync(srcDir).isDirectory() ? srcDir : pkgDir;
            aliases[`${parsed.name}/`] = `${baseDir}/`;
            aliases[parsed.name] = resolve(baseDir, "index.ts");
          }
        } catch {
          // skip malformed package.json
        }
      }
    } catch {
      // ignore unreadable packages dir
    }
  }

  const tsconfigPath = resolve(rootAbs, "tsconfig.json");
  if (existsSync(tsconfigPath) && statSync(tsconfigPath).isFile()) {
    try {
      const cfg = ts.readConfigFile(tsconfigPath, (p) => readFileSync(p, "utf8"));
      const co = cfg.config?.compilerOptions as
        | { readonly baseUrl?: string; readonly paths?: Record<string, string[]> }
        | undefined;
      if (co?.paths) {
        const baseDir = co.baseUrl ? resolve(rootAbs, co.baseUrl) : rootAbs;
        for (const [pattern, targets] of Object.entries(co.paths)) {
          const first = targets?.[0];
          if (!first) continue;
          if (pattern.endsWith("/*") && first.endsWith("/*")) {
            aliases[pattern.slice(0, -1)] = `${resolve(baseDir, first.slice(0, -2))}/`;
          } else if (!pattern.includes("*")) {
            aliases[pattern] = resolve(baseDir, first);
          }
        }
      }
    } catch {
      // ignore unreadable tsconfig
    }
  }

  workspaceAliasCache.set(rootAbs, aliases);
  return aliases;
}

type MockFactoryFn = (
  importOriginal?: (overrideSpec?: string) => Promise<Record<string, unknown>>,
) => unknown;

function makeMockController(
  clock: VirtualClock,
  importActualImpl?: (spec: string) => Promise<Record<string, unknown>>,
) {
  const spies: Array<{ obj: Record<string, unknown>; key: string; orig: unknown }> = [];
  const mockedModules = new Map<string, MockFactoryFn>();
  const resolvedMockExports = new Map<string, Record<string, unknown>>();
  const pendingAsyncMocks: Array<{ readonly spec: string; readonly factory: MockFactoryFn }> = [];
  const allMocks: Array<{ mockClear: () => unknown; mockReset: () => unknown }> = [];
  const hoistedValues: unknown[] = [];
  let replayHoisted = false;
  let hoistedCursor = 0;

  const fn = (impl?: UnknownFn) => {
    const wrapped = bunMock(impl ?? ((..._args: unknown[]) => undefined));
    allMocks.push({
      mockClear: () => wrapped.mockClear(),
      mockReset: () => wrapped.mockReset(),
    });
    return wrapped as unknown as UnknownFn;
  };

  const controller = {
    fn,
    spyOn(obj: Record<string, unknown>, key: string) {
      const orig = obj[key];
      spies.push({ obj, key, orig });
      const spy = fn(
        typeof orig === "function"
          ? (...a: unknown[]) => (orig as UnknownFn).apply(obj, a)
          : undefined,
      );
      obj[key] = spy;
      return spy;
    },
    hoisted<T>(factory: () => T): T {
      if (replayHoisted && hoistedCursor < hoistedValues.length) {
        return hoistedValues[hoistedCursor++] as T;
      }
      const val = factory();
      hoistedValues.push(val);
      return val;
    },
    restoreAllMocks() {
      while (spies.length > 0) {
        const s = spies.pop();
        if (s) s.obj[s.key] = s.orig;
      }
      for (const m of allMocks) m.mockReset();
    },
    clearAllMocks() {
      for (const m of allMocks) m.mockClear();
    },
    resetAllMocks() {
      for (const m of allMocks) m.mockReset();
    },
    mocked<T>(item: T): T {
      return item;
    },
    mock(spec: string, factory?: MockFactoryFn) {
      if (factory) {
        if (!resolvedMockExports.has(spec)) {
          mockedModules.set(spec, factory);
          pendingAsyncMocks.push({ spec, factory });
        }
      } else if (!resolvedMockExports.has(spec)) {
        const autoFactory: MockFactoryFn = () => makeAutoStub();
        mockedModules.set(spec, autoFactory);
        pendingAsyncMocks.push({ spec, factory: autoFactory });
      }
      return controller;
    },
    importActual(spec: string): Promise<Record<string, unknown>> {
      if (importActualImpl) return importActualImpl(spec);
      return Promise.resolve({});
    },
    requireActual(spec: string): Record<string, unknown> {
      return resolvedMockExports.get(`__ACTUAL__:${spec}`) ?? {};
    },
    useFakeTimers() {
      return controller;
    },
    useRealTimers() {
      return controller;
    },
    setSystemTime(now?: number | Date) {
      if (now !== undefined) {
        clock.setNow(typeof now === "number" ? now : now.getTime());
      }
      return controller;
    },
    clearAllTimers() {
      clock.clearAll();
      return controller;
    },
    advanceTimersByTime(ms: number) {
      clock.advanceBy(ms);
      return controller;
    },
    advanceTimersByTimeAsync(ms: number) {
      return clock.advanceByAsync(ms);
    },
    getMockedModule(spec: string): MockFactoryFn | undefined {
      return mockedModules.get(spec);
    },
    getResolvedMock(key: string): Record<string, unknown> | undefined {
      return resolvedMockExports.get(key);
    },
    setResolvedMock(key: string, exportsObj: Record<string, unknown>): void {
      resolvedMockExports.set(key, exportsObj);
    },
    drainPendingMocks(): readonly { readonly spec: string; readonly factory: MockFactoryFn }[] {
      return pendingAsyncMocks.splice(0, pendingAsyncMocks.length);
    },
    beginHoistedReplay(): void {
      replayHoisted = true;
      hoistedCursor = 0;
    },
  };

  return controller;
}

function formatEachTemplate(
  template: string,
  row: unknown,
  rowIndex: number,
): string {
  let out = template.replace(/%#/g, String(rowIndex));
  if (row !== null && typeof row === "object" && !Array.isArray(row)) {
    const obj = row as Record<string, unknown>;
    out = out.replace(/\$([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)/g, (m, keyPath: string) => {
      const parts = keyPath.split(".");
      let cur: unknown = obj;
      for (const p of parts) {
        if (cur === null || cur === undefined || typeof cur !== "object") return m;
        cur = (cur as Record<string, unknown>)[p];
      }
      if (cur === undefined) return m;
      return typeof cur === "object" && cur !== null ? JSON.stringify(cur) : String(cur);
    });
  }
  const args = Array.isArray(row) ? row : [row];
  let idx = 0;
  return out.replace(/%[sdifjoO%]/g, (m) => {
    if (m === "%%") return "%";
    if (idx >= args.length) return m;
    const val = args[idx++];
    if (m === "%j" || m === "%o" || m === "%O") {
      try {
        return JSON.stringify(val);
      } catch {
        return String(val);
      }
    }
    return typeof val === "object" && val !== null ? JSON.stringify(val) : String(val);
  });
}

function parseTaggedEachTable(
  strings: TemplateStringsArray,
  exprs: readonly unknown[],
): readonly Record<string, unknown>[] {
  const tokens: Array<string | { readonly val: unknown }> = [];
  for (let i = 0; i < strings.length; i++) {
    tokens.push(strings[i] ?? "");
    if (i < exprs.length) tokens.push({ val: exprs[i] });
  }
  const rawJoined = strings
    .map((s, i) => (i < exprs.length ? `${s}__EXPR_${i}__` : s))
    .join("");
  const lines = rawJoined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];
  const headers = lines[0]!.split("|").map((h) => h.trim()).filter(Boolean);
  const rows: Record<string, unknown>[] = [];
  for (let r = 1; r < lines.length; r++) {
    const cells = lines[r]!.split("|").map((c) => c.trim());
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c++) {
      const cell = cells[c] ?? "";
      const exprMatch = /^__EXPR_(\d+)__$/.exec(cell);
      if (exprMatch?.[1]) {
        obj[headers[c]!] = exprs[Number(exprMatch[1])];
      } else if (cell === "true") {
        obj[headers[c]!] = true;
      } else if (cell === "false") {
        obj[headers[c]!] = false;
      } else if (cell === "null") {
        obj[headers[c]!] = null;
      } else if (cell !== "" && !Number.isNaN(Number(cell))) {
        obj[headers[c]!] = Number(cell);
      } else {
        obj[headers[c]!] = cell.replace(/^["']|["']$/g, "");
      }
    }
    rows.push(obj);
  }
  return rows;
}

function extractHoistedTestPrelude(source: string): string | null {
  if (!/\b(?:vi|jest)\.(?:mock|hoisted)\s*\(/.test(source)) return null;
  const sf = ts.createSourceFile("test-hoist.ts", source, ts.ScriptTarget.Latest, true);
  const chunks: string[] = [];

  for (const stmt of sf.statements) {
    const txt = stmt.getText(sf);
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isCallExpression(stmt.expression) &&
      ts.isPropertyAccessExpression(stmt.expression.expression) &&
      ts.isIdentifier(stmt.expression.expression.expression) &&
      (stmt.expression.expression.expression.text === "vi" ||
        stmt.expression.expression.expression.text === "jest") &&
      stmt.expression.expression.name.text === "mock"
    ) {
      chunks.push(txt);
    } else if (
      ts.isVariableStatement(stmt) &&
      /\b(?:vi|jest)\.hoisted\s*\(/.test(txt)
    ) {
      chunks.push(txt);
    }
  }
  return chunks.length > 0 ? chunks.join("\n") : null;
}

function makeAutoStub(): unknown {
  function stubTarget(this: unknown): unknown {
    return makeAutoStub();
  }
  const proxy: unknown = new Proxy(stubTarget, {
    apply() {
      return makeAutoStub();
    },
    construct(_target, _args, newTarget) {
      const proto =
        typeof newTarget === "function" &&
        newTarget.prototype !== null &&
        typeof newTarget.prototype === "object"
          ? (newTarget.prototype as object)
          : Object.prototype;
      const instance = Object.create(proto) as Record<string, unknown>;
      return new Proxy(instance, {
        get(instTarget, prop, receiver) {
          if (prop in instTarget) return Reflect.get(instTarget, prop, receiver);
          if (prop === "then") return undefined;
          if (prop === Symbol.toPrimitive) return () => "";
          return makeAutoStub();
        },
      });
    },
    get(target, prop) {
      if (prop === "__esModule") return true;
      if (prop === "prototype") return target.prototype;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "default") return proxy;
      if (prop === "then") return undefined;
      return makeAutoStub();
    },
  });
  return proxy;
}

function extractErrorInfo(err: unknown): { readonly name: string; readonly message: string } {
  if (isErrorLike(err)) {
    return { name: err.name || "Error", message: err.message.slice(0, 220) };
  }
  return { name: "ThrownValue", message: String(err).slice(0, 220) };
}

/**
 * Runs a target module + test suite inside an isolated shared VM context with
 * deterministic virtual clock/timers, lazy barrel resolution, Web globals, Reflect
 * metadata preservation, and automatic 5-channel behavioral fingerprinting.
 */
export async function runZeroAdapterSuite(
  target: ZeroAdapterTargetSpec,
  options: ZeroAdapterRunOptions = {},
): Promise<ZeroAdapterSuiteRun> {
  const targetAbs = resolve(target.modulePath);
  const testAbs = resolve(target.testPath);
  const rawModuleSource =
    options.overrideModuleSource ?? readFileSync(targetAbs, "utf8");
  const testSource =
    options.overrideTestSource ?? readFileSync(testAbs, "utf8");

  let totalModuleBranches = 0;
  let codeToCompile = rawModuleSource;
  if (options.instrument) {
    const instrumented = instrumentTypeScriptSource(rawModuleSource);
    codeToCompile = instrumented.code;
    totalModuleBranches = instrumented.sites.length;
  }

  const compiledMod = transpileCjs(
    codeToCompile,
    options.overrideModuleSource === undefined,
    targetAbs,
  );
  if (!compiledMod.ok) {
    return {
      ok: false,
      compileError: compiledMod.error,
      tests: [],
      allPassed: false,
      totalModuleBranches,
    };
  }
  const compiledTest = transpileCjs(
    testSource,
    options.overrideTestSource === undefined,
    testAbs,
  );
  if (!compiledTest.ok) {
    return {
      ok: false,
      compileError: compiledTest.error,
      tests: [],
      allPassed: false,
      totalModuleBranches,
    };
  }

  const baseNowMs = options.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const clock = createVirtualClock({
    fixedNowMs: baseNowMs,
    autoFastForwardTimeouts: options.autoFastForwardTimeouts ?? true,
  });

  const MAX_CHANNEL_ITEMS = 400;
  const MAX_BRANCH_DECISIONS = 4000;

  let activeRecorder = {
    exportReturns: [] as ExportReturnRecord[],
    thrown: [] as ThrownRecord[],
    boundaryCalls: [] as BoundaryCallRecord[],
    inputMutations: [] as InputMutationRecord[],
    postStates: [] as PostStateRecord[],
    signals: [] as SignalRecord[],
    executedFunctions: new Set<string>(),
    branchDecisions: [] as [number, boolean][],
    discoveredBoundaries: new Set<string>(),
    boundaryCallCounts: new Map<string, number>(),
  };

  const resetRecorder = (): void => {
    activeRecorder = {
      exportReturns: [],
      thrown: [],
      boundaryCalls: [],
      inputMutations: [],
      postStates: [],
      signals: [],
      executedFunctions: new Set<string>(),
      branchDecisions: [],
      discoveredBoundaries: new Set<string>(),
      boundaryCallCounts: new Map<string, number>(),
    };
  };

  const recordThrown = (fn: string, err: unknown): void => {
    if (activeRecorder.thrown.length >= MAX_CHANNEL_ITEMS) return;
    const info = extractErrorInfo(err);
    activeRecorder.thrown.push({
      fn,
      errorName: info.name,
      message: info.message,
    });
  };

  const recordBoundaryCall = (
    boundary: string,
    args: unknown[],
    invoke: () => unknown,
  ): unknown => {
    activeRecorder.discoveredBoundaries.add(boundary);
    const callIndex = activeRecorder.boundaryCallCounts.get(boundary) ?? 0;
    activeRecorder.boundaryCallCounts.set(boundary, callIndex + 1);
    const canRecord = activeRecorder.boundaryCalls.length < MAX_CHANNEL_ITEMS;
    const serializedArgs = canRecord ? safeSerialize(args) : null;

    const finalize = (res: unknown): unknown => {
      if (canRecord && activeRecorder.boundaryCalls.length < MAX_CHANNEL_ITEMS) {
        const isResp =
          res !== null &&
          typeof res === "object" &&
          typeof (res as Record<string, unknown>).json === "function";
        activeRecorder.boundaryCalls.push({
          boundary,
          args: serializedArgs,
          outcomeKind: isResp ? "response" : "value",
        });
      }
      return res;
    };

    const recordErr = (err: unknown): void => {
      if (canRecord && activeRecorder.boundaryCalls.length < MAX_CHANNEL_ITEMS) {
        const info = extractErrorInfo(err);
        activeRecorder.boundaryCalls.push({
          boundary,
          args: serializedArgs,
          outcomeKind: "error",
          errorMessage: info.message,
        });
      }
    };

    try {
      let res: unknown;
      if (options.boundaryInterceptor) {
        const intercepted = options.boundaryInterceptor({
          boundary,
          callIndex,
          args,
          invoke,
        });
        res = intercepted.handled ? intercepted.result : invoke();
      } else {
        res = invoke();
      }

      if (
        res !== null &&
        typeof res === "object" &&
        typeof (res as Promise<unknown>).then === "function"
      ) {
        return (res as Promise<unknown>).then(
          (val) => finalize(val),
          (err: unknown) => {
            recordErr(err);
            throw err;
          },
        );
      }
      return finalize(res);
    } catch (err: unknown) {
      recordErr(err);
      throw err;
    }
  };

  const wrapBoundaryArg = (arg: unknown, label: string, depth = 0): unknown => {
    if (depth > 1 || arg === null || arg === undefined) return arg;
    if (typeof arg === "function") {
      return function (this: unknown, ...a: unknown[]): unknown {
        return recordBoundaryCall(label, a, () =>
          (arg as UnknownFn).apply(this, a),
        );
      };
    }
    if (
      typeof arg === "object" &&
      !Array.isArray(arg) &&
      !(arg instanceof Date) &&
      !(arg instanceof RegExp) &&
      !(arg instanceof Map) &&
      !(arg instanceof Set) &&
      !Buffer.isBuffer(arg) &&
      !(arg instanceof Uint8Array)
    ) {
      const proto = Object.getPrototypeOf(arg) as Record<string, unknown> | null;
      const hasOwnFn = Object.values(arg as Record<string, unknown>).some(
        (v) => typeof v === "function",
      );
      const hasProtoFn =
        proto !== null &&
        proto !== Object.prototype &&
        Object.getOwnPropertyNames(proto).some(
          (k) => k !== "constructor" && typeof proto[k] === "function",
        );
      if (!hasOwnFn && !hasProtoFn) return arg;

      return new Proxy(arg as Record<string, unknown>, {
        get(t, prop, recv) {
          const v = Reflect.get(t, prop, recv);
          if (typeof v === "function" && typeof prop === "string") {
            return (...a: unknown[]) =>
              recordBoundaryCall(`${label}.${prop}`, a, () =>
                (v as UnknownFn).apply(t, a),
              );
          }
          return v;
        },
      });
    }
    return arg;
  };

  const wrapExportValue = (name: string, val: unknown): unknown => {
    if (typeof val !== "function") return val;
    const proto = (val as UnknownCtor).prototype as
      | Record<string, unknown>
      | undefined;
    if (isErrorSubclassProto(proto)) return val;
    const isClass =
      proto !== undefined &&
      (Object.getOwnPropertyNames(proto).some((k) => k !== "constructor") ||
        Function.prototype.toString.call(val).trimStart().startsWith("class "));

    if (isClass) {
      const clsProxy = new Proxy(val as UnknownCtor, {
        construct(targetCls, argArray, newTarget) {
          const wrappedCtorArgs = argArray.map((a, i) =>
            wrapBoundaryArg(a, `${name}.dep${i}`),
          );
          const inst = Reflect.construct(
            targetCls,
            wrappedCtorArgs,
            newTarget === clsProxy ? targetCls : newTarget,
          ) as Record<string, unknown>;

          return new Proxy(inst, {
            get(t, prop, recv) {
              const v = Reflect.get(t, prop, recv);
              if (typeof v === "function" && typeof prop === "string") {
                const methodName = `${name}.${prop}`;
                return (...args: unknown[]) => {
                  if (Object.prototype.hasOwnProperty.call(t, prop)) {
                    return recordBoundaryCall(methodName, args, () =>
                      (v as UnknownFn).apply(recv, args),
                    );
                  }
                  const beforeSnaps = args.map((a) =>
                    a !== null && typeof a === "object"
                      ? JSON.stringify(safeSerialize(a))
                      : null,
                  );
                  const recordDone = (outVal: unknown): void => {
                    for (let i = 0; i < args.length; i++) {
                      const before = beforeSnaps[i];
                      if (before !== null && before !== undefined) {
                        const after = JSON.stringify(safeSerialize(args[i]));
                        if (after !== before) {
                          activeRecorder.inputMutations.push({
                            fn: methodName,
                            argIndex: i,
                            beforeHash: hash16(before),
                            afterHash: hash16(after),
                          });
                        }
                      }
                    }
                    if (activeRecorder.exportReturns.length < MAX_CHANNEL_ITEMS) {
                      const serialized = safeSerialize(outVal);
                      const s = JSON.stringify(serialized) ?? "undefined";
                      activeRecorder.exportReturns.push({
                        fn: methodName,
                        hash: hash16(s),
                        value: serialized,
                        summary: s.slice(0, 120),
                      });
                    }
                    if (activeRecorder.postStates.length < MAX_CHANNEL_ITEMS) {
                      const ownState: Record<string, unknown> = {};
                      for (const k of Object.keys(t).sort()) {
                        const fv = t[k];
                        if (typeof fv === "function" || k === "log" || k === "logger") {
                          continue;
                        }
                        ownState[k] = safeSerialize(fv);
                      }
                      const stateJson = JSON.stringify(ownState);
                      activeRecorder.postStates.push({
                        cls: name,
                        method: prop,
                        stateHash: hash16(stateJson),
                        state: ownState,
                      });
                    }
                  };

                  try {
                    const res = (v as UnknownFn).apply(recv, args);
                    if (
                      res !== null &&
                      typeof res === "object" &&
                      typeof (res as AsyncIterable<unknown>)[Symbol.asyncIterator] ===
                        "function"
                    ) {
                      const origIter = (res as AsyncIterable<unknown>)[
                        Symbol.asyncIterator
                      ]();
                      const yielded: unknown[] = [];
                      return {
                        async next() {
                          try {
                            const step = await origIter.next();
                            if (!step.done) yielded.push(safeSerialize(step.value));
                            else recordDone(yielded);
                            return step;
                          } catch (err: unknown) {
                            recordThrown(methodName, err);
                            throw err;
                          }
                        },
                        async return(v2?: unknown) {
                          recordDone(yielded);
                          return origIter.return
                            ? origIter.return(v2)
                            : { done: true, value: v2 };
                        },
                        async throw(e?: unknown) {
                          recordThrown(methodName, e);
                          return origIter.throw
                            ? origIter.throw(e)
                            : Promise.reject(e);
                        },
                        [Symbol.asyncIterator]() {
                          return this;
                        },
                      };
                    }
                    if (
                      res !== null &&
                      typeof res === "object" &&
                      typeof (res as Promise<unknown>).then === "function"
                    ) {
                      return (res as Promise<unknown>).then(
                        (v2) => {
                          recordDone(v2);
                          return v2;
                        },
                        (err: unknown) => {
                          recordThrown(methodName, err);
                          throw err;
                        },
                      );
                    }
                    recordDone(res);
                    return res;
                  } catch (err: unknown) {
                    recordThrown(methodName, err);
                    throw err;
                  }
                };
              }
              return v;
            },
          });
        },
      });
      copyReflectMetadata(val as object, clsProxy as object);
      return clsProxy;
    }

    // Exported standalone function
    return function (this: unknown, ...args: unknown[]): unknown {
      const beforeSnaps = args.map((a) =>
        a !== null && typeof a === "object"
          ? JSON.stringify(safeSerialize(a))
          : null,
      );
      const wrappedArgs = args.map((a, i) => wrapBoundaryArg(a, `${name}.arg${i}`));
      const recordOutput = (outVal: unknown): void => {
        for (let i = 0; i < args.length; i++) {
          const before = beforeSnaps[i];
          if (before !== null && before !== undefined) {
            const after = JSON.stringify(safeSerialize(args[i]));
            if (after !== before) {
              activeRecorder.inputMutations.push({
                fn: name,
                argIndex: i,
                beforeHash: hash16(before),
                afterHash: hash16(after),
              });
            }
          }
        }
        if (activeRecorder.exportReturns.length < MAX_CHANNEL_ITEMS) {
          const serialized = safeSerialize(outVal);
          const s = JSON.stringify(serialized) ?? "undefined";
          activeRecorder.exportReturns.push({
            fn: name,
            hash: hash16(s),
            value: serialized,
            summary: s.slice(0, 120),
          });
        }
      };

      try {
        const res = (val as UnknownFn).apply(this, wrappedArgs);
        if (
          res !== null &&
          typeof res === "object" &&
          typeof (res as Promise<unknown>).then === "function"
        ) {
          return (res as Promise<unknown>).then(
            (v2) => {
              recordOutput(v2);
              return v2;
            },
            (err: unknown) => {
              recordThrown(name, err);
              throw err;
            },
          );
        }
        recordOutput(res);
        return res;
      } catch (err: unknown) {
        recordThrown(name, err);
        throw err;
      }
    };
  };

  const collectedTests: Array<{
    readonly name: string;
    readonly fn: () => unknown;
    readonly beforeAllFns: readonly (() => unknown)[];
    readonly afterAllFns: readonly (() => unknown)[];
    readonly beforeEachFns: readonly (() => unknown)[];
    readonly afterEachFns: readonly (() => unknown)[];
  }> = [];
  const describeStack: string[] = [];
  const beforeAllStack: (() => unknown)[][] = [[]];
  const afterAllStack: (() => unknown)[][] = [[]];
  const beforeEachStack: (() => unknown)[][] = [[]];
  const afterEachStack: (() => unknown)[][] = [[]];

  const usedTestNames = new Map<string, number>();
  const registerTest = (label: string, fn: () => unknown): void => {
    const baseName = [...describeStack, label].join(" > ");
    const seen = usedTestNames.get(baseName) ?? 0;
    usedTestNames.set(baseName, seen + 1);
    const fullName = seen === 0 ? baseName : `${baseName} [#${seen + 1}]`;
    collectedTests.push({
      name: fullName,
      fn,
      beforeAllFns: beforeAllStack.flat(),
      afterAllFns: afterAllStack.flat(),
      beforeEachFns: beforeEachStack.flat(),
      afterEachFns: afterEachStack.flat(),
    });
  };

  const makeEachHelper = (
    registerOne: (label: string, fn: () => unknown) => void,
  ) => {
    return (
      tableOrStrings: readonly unknown[] | TemplateStringsArray,
      ...exprs: unknown[]
    ) => {
      const rows: readonly unknown[] =
        Array.isArray(tableOrStrings) && "raw" in tableOrStrings
          ? parseTaggedEachTable(tableOrStrings as TemplateStringsArray, exprs)
          : (tableOrStrings as readonly unknown[]);
      return (label: string, fn: (...args: unknown[]) => unknown): void => {
        for (let idx = 0; idx < rows.length; idx++) {
          const row = rows[idx];
          const formatted = formatEachTemplate(label, row, idx);
          const args = Array.isArray(row) ? row : [row];
          registerOne(formatted, () => fn(...args));
        }
      };
    };
  };

  const describeFn = Object.assign(
    (label: string, body: () => void): void => {
      describeStack.push(label);
      beforeAllStack.push([]);
      afterAllStack.push([]);
      beforeEachStack.push([]);
      afterEachStack.push([]);
      body();
      describeStack.pop();
      beforeAllStack.pop();
      afterAllStack.pop();
      beforeEachStack.pop();
      afterEachStack.pop();
    },
    {
      skip: (_label: string, _body?: () => void): void => {},
      only: (label: string, body: () => void): void => describeFn(label, body),
      each: makeEachHelper((label, body) => describeFn(label, () => { body(); })),
    },
  );

  const itFn = Object.assign(
    (label: string, fn: () => unknown, _timeout?: number): void => registerTest(label, fn),
    {
      skip: (_label: string, _fn?: () => unknown): void => {},
      only: (label: string, fn: () => unknown): void => registerTest(label, fn),
      each: makeEachHelper((label, fn) => registerTest(label, fn)),
    },
  );

  let importActualResolver: ((spec: string) => Promise<Record<string, unknown>>) | null = null;
  const mockCtrl = makeMockController(clock, async (spec: string) => {
    if (importActualResolver) return importActualResolver(spec);
    return {};
  });
  const testFramework = {
    describe: describeFn,
    beforeAll: (fn: () => unknown): void => {
      beforeAllStack[beforeAllStack.length - 1]?.push(fn);
    },
    afterAll: (fn: () => unknown): void => {
      afterAllStack[afterAllStack.length - 1]?.push(fn);
    },
    beforeEach: (fn: () => unknown): void => {
      beforeEachStack[beforeEachStack.length - 1]?.push(fn);
    },
    afterEach: (fn: () => unknown): void => {
      afterEachStack[afterEachStack.length - 1]?.push(fn);
    },
    test: itFn,
    it: itFn,
    expect: bunExpect,
    assert,
    vi: mockCtrl,
    jest: mockCtrl,
  };

  let currentGlobalFetch: UnknownFn = async () => {
    throw new Error("unmocked global fetch");
  };

  const capturedConsole = {
    log: (..._a: unknown[]) => {},
    debug: (..._a: unknown[]) => {},
    info: (...a: unknown[]) => {
      activeRecorder.signals.push({
        level: "info",
        msg: JSON.stringify(safeSerialize(a)).slice(0, 160),
      });
    },
    warn: (...a: unknown[]) => {
      activeRecorder.signals.push({
        level: "warn",
        msg: JSON.stringify(safeSerialize(a)).slice(0, 160),
      });
    },
    error: (...a: unknown[]) => {
      activeRecorder.signals.push({
        level: "error",
        msg: JSON.stringify(safeSerialize(a)).slice(0, 160),
      });
    },
  };

  const sandboxProcess = createAirGappedProcess(options.envOverrides);
  let airGapBlockedCount = 0;
  const airGapStubCache = new Map<string, Record<string, unknown>>();
  const getAirGapStub = (spec: string): Record<string, unknown> => {
    const cached = airGapStubCache.get(spec);
    if (cached) return cached;
    const stub = createAirGappedNetworkStub(spec, () => {
      airGapBlockedCount++;
    });
    airGapStubCache.set(spec, stub);
    return stub;
  };

  const sandboxGlobals: Record<string, unknown> = {
    Buffer,
    Date: clock.DateCtor,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Function,
    Symbol,
    BigInt,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Uint8Array,
    ArrayBuffer,
    Reflect,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Response,
    Request,
    Headers,
    DOMException,
    AbortSignal,
    AbortController,
    EventTarget,
    Event,
    CustomEvent,
    MessageEvent: typeof MessageEvent !== "undefined" ? MessageEvent : Event,
    CloseEvent: typeof CloseEvent !== "undefined" ? CloseEvent : Event,
    ReadableStream,
    WritableStream,
    TransformStream,
    Blob,
    File: typeof File !== "undefined" ? File : Blob,
    FormData,
    structuredClone,
    atob,
    btoa,
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    queueMicrotask,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    console: capturedConsole,
    process: sandboxProcess,
    describe: testFramework.describe,
    it: testFramework.it,
    test: testFramework.test,
    expect: testFramework.expect,
    beforeAll: testFramework.beforeAll,
    afterAll: testFramework.afterAll,
    beforeEach: testFramework.beforeEach,
    afterEach: testFramework.afterEach,
    vi: mockCtrl,
    jest: mockCtrl,
    __capture: (k: number, x: unknown): unknown => {
      if (activeRecorder.branchDecisions.length < MAX_BRANCH_DECISIONS) {
        activeRecorder.branchDecisions.push([k, Boolean(x)]);
      }
      return x;
    },
    __enter: (name: string): void => {
      activeRecorder.executedFunctions.add(name);
    },
  };

  const sharedCtx = vm.createContext({ ...sandboxGlobals });
  Object.defineProperty(sharedCtx, "fetch", {
    configurable: true,
    enumerable: true,
    get() {
      return (...args: unknown[]) =>
        recordBoundaryCall("global.fetch", args, () => currentGlobalFetch(...args));
    },
    set(fn: UnknownFn) {
      currentGlobalFetch = fn;
    },
  });
  sharedCtx.globalThis = sharedCtx;
  sharedCtx.global = sharedCtx;

  const workspaceRequire = (() => {
    const anchor = options.overrideModuleSource
      ? target.workspaceRoot
      : target.workspaceRoot ?? dirname(targetAbs);
    if (anchor && existsSync(joinPackageAnchor(anchor))) {
      try {
        return createRequire(joinPackageAnchor(anchor));
      } catch {
        return null;
      }
    }
    return null;
  })();

  const moduleCache = new Map<string, Record<string, unknown>>();
  const targetImportSet = new Set(target.moduleImportSpecifiers ?? []);

  const safeCryptoModule = {
    createHash,
    createHmac,
    pbkdf2Sync,
    randomBytes,
    randomUUID,
    scryptSync,
    timingSafeEqual,
  };

  const mergedAliases: Record<string, string> = {
    ...(target.workspaceRoot ? discoverWorkspaceAliases(target.workspaceRoot) : {}),
    ...(target.pathAliases ?? {}),
  };

  const resolveEffectRunner = (): ((val: unknown) => unknown) => {
    if (workspaceRequire) {
      try {
        const effMod = workspaceRequire("effect") as {
          readonly Effect?: {
            readonly isEffect?: (v: unknown) => boolean;
            readonly runPromise?: (v: unknown) => Promise<unknown>;
          };
        };
        if (
          effMod?.Effect &&
          typeof effMod.Effect.isEffect === "function" &&
          typeof effMod.Effect.runPromise === "function"
        ) {
          const isEff = effMod.Effect.isEffect;
          const runP = effMod.Effect.runPromise;
          return (val: unknown): unknown => (isEff(val) ? runP(val) : val);
        }
      } catch {
        // effect package not installed
      }
    }
    return (val: unknown): unknown => val;
  };

  let cachedEffectRunner: ((val: unknown) => unknown) | null = null;
  const runMaybeEffect = (fn: () => unknown): (() => unknown) => {
    return () => {
      const out = fn();
      if (cachedEffectRunner === null) cachedEffectRunner = resolveEffectRunner();
      return cachedEffectRunner(out);
    };
  };

  const effectItFn = Object.assign(
    (label: string, fn: () => unknown, timeout?: number): void =>
      itFn(label, runMaybeEffect(fn), timeout),
    {
      skip: (_label: string, _fn?: () => unknown): void => {},
      only: (label: string, fn: () => unknown): void => itFn(label, runMaybeEffect(fn)),
      each: makeEachHelper((label, fn) => registerTest(label, runMaybeEffect(fn))),
      effect: (label: string, fn: () => unknown, timeout?: number): void =>
        itFn(label, runMaybeEffect(fn), timeout),
      scoped: (label: string, fn: () => unknown, timeout?: number): void =>
        itFn(label, runMaybeEffect(fn), timeout),
      live: (label: string, fn: () => unknown, timeout?: number): void =>
        itFn(label, runMaybeEffect(fn), timeout),
      scopedLive: (label: string, fn: () => unknown, timeout?: number): void =>
        itFn(label, runMaybeEffect(fn), timeout),
      layer: () => (label: string, body: () => void): void => describeFn(label, body),
    },
  );

  const effectTestFramework = {
    ...testFramework,
    it: effectItFn,
    test: effectItFn,
  };

  const SAFE_NODE_BUILTINS = new Set([
    "fs",
    "node:fs",
    "fs/promises",
    "node:fs/promises",
    "zlib",
    "node:zlib",
    "buffer",
    "node:buffer",
    "querystring",
    "node:querystring",
    "string_decoder",
    "node:string_decoder",
  ]);

  const resolveModuleNoMock = (spec: string, currentDir: string): unknown => {
    if (AIR_GAP_BLOCKED_MODULES.has(spec)) {
      return getAirGapStub(spec);
    }
    if (
      spec === "vitest" ||
      spec === "bun:test" ||
      spec === "@jest/globals" ||
      spec === "vite-plus/test"
    ) {
      return testFramework;
    }
    if (spec === "@effect/vitest") {
      return effectTestFramework;
    }
    if (spec === "node:crypto" || spec === "crypto") return safeCryptoModule;
    if (spec === "node:path" || spec === "path") return path;
    if (spec === "node:events" || spec === "events") return { EventEmitter, default: EventEmitter };
    if (spec === "node:url" || spec === "url") return urlMod;
    if (spec === "node:util" || spec === "util") return util;
    if (spec === "node:stream" || spec === "stream") return stream;
    if (spec === "node:os" || spec === "os") return os;
    if (spec === "node:assert" || spec === "assert") return assert;
    if (SAFE_NODE_BUILTINS.has(spec)) {
      try {
        return require(spec);
      } catch {
        return makeAutoStub();
      }
    }
    if (spec === "typescript") return ts;

    if (targetImportSet.has(spec)) {
      return loadTargetModule();
    }

    // Configured + auto-discovered workspace path aliases (longest prefix first)
    for (const [prefix, mappedRoot] of Object.entries(mergedAliases).sort(
      (a, b) => b[0].length - a[0].length,
    )) {
      if (spec === prefix || (prefix.endsWith("/") && spec.startsWith(prefix))) {
        const rel = spec.slice(prefix.length);
        const found =
          rel.length === 0
            ? resolveTsFile(dirname(mappedRoot), mappedRoot)
            : resolveTsFile(mappedRoot, rel);
        if (found) return loadFileModule(found);
      }
    }

    if (spec.startsWith(".")) {
      const roots = [
        currentDir,
        dirname(targetAbs),
        ...(target.extraRelativeRoots ?? []),
      ];
      for (const baseDir of roots) {
        const found = resolveTsFile(baseDir, spec);
        if (found) {
          if (resolve(found) === targetAbs) return loadTargetModule();
          return loadFileModule(found);
        }
      }
    }

    if (workspaceRequire) {
      try {
        return workspaceRequire(spec);
      } catch {
        // fall through to generic auto-stub
      }
    }

    if (!spec.startsWith(".")) {
      return makeAutoStub();
    }
    throw new Error(
      `Zero-Adapter runtime: unresolved import "${spec}" from ${currentDir}`,
    );
  };

  const evalJsInVm = (
    js: string,
    filePath: string,
    preallocatedExports?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const currentDir = dirname(filePath);
    const exportsObj: Record<string, unknown> = preallocatedExports ?? {};
    const modObj: { exports: Record<string, unknown> } = { exports: exportsObj };

    const localRequire = (spec: string): unknown => {
      // 1. Pre-resolved hoisted vi.mock / jest.mock (by raw specifier OR resolved abs path)
      const resolvedBySpec = mockCtrl.getResolvedMock(spec);
      if (resolvedBySpec) return resolvedBySpec;
      if (spec.startsWith(".")) {
        const roots = [currentDir, dirname(targetAbs), ...(target.extraRelativeRoots ?? [])];
        for (const baseDir of roots) {
          const found = resolveTsFile(baseDir, spec);
          if (found) {
            const resolvedByAbs = mockCtrl.getResolvedMock(`__ABS__:${resolve(found)}`);
            if (resolvedByAbs) return resolvedByAbs;
            break;
          }
        }
      }

      // 2. Sync vi.mock fallback if registered dynamically
      const mockedFactory = mockCtrl.getMockedModule(spec);
      if (mockedFactory) {
        const key = `__MOCK__:${spec}`;
        if (!moduleCache.has(key)) {
          const out = mockedFactory(async (overrideSpec?: string) =>
            resolveModuleNoMock(overrideSpec ?? spec, currentDir) as Record<string, unknown>,
          );
          if (out && typeof (out as Promise<unknown>).then !== "function") {
            moduleCache.set(key, out as Record<string, unknown>);
          }
        }
        if (moduleCache.has(key)) return moduleCache.get(key);
      }

      // 3. Normal air-gapped module resolution
      return resolveModuleNoMock(spec, currentDir);
    };

    const fn = vm.runInContext(
      `(function(exports, require, module, __filename, __dirname) {\n${js}\n})`,
      sharedCtx,
      { timeout: 3000 },
    ) as (
      e: Record<string, unknown>,
      r: (s: string) => unknown,
      m: { exports: Record<string, unknown> },
      f: string,
      d: string,
    ) => void;

    fn(exportsObj, localRequire, modObj, filePath, currentDir);
    return modObj.exports;
  };

  const loadTargetModule = (): Record<string, unknown> => {
    if (!moduleCache.has("__TARGET__")) {
      const rawExports = evalJsInVm(compiledMod.js, targetAbs);
      const proxied: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawExports)) {
        proxied[k] = wrapExportValue(k, v);
      }
      moduleCache.set("__TARGET__", proxied);
    }
    return moduleCache.get("__TARGET__")!;
  };

  const loadBarrelLazy = (indexPath: string): Record<string, unknown> => {
    const abs = resolve(indexPath);
    if (moduleCache.has(abs)) return moduleCache.get(abs)!;
    const dir = dirname(abs);
    const indexSrc = readFileSync(abs, "utf8");
    const resolvedCache = new Map<string, unknown>();

    // Collect explicit relative re-export files from index.ts (`export * from "./sub"` or `export { A } from "./sub"`)
    const reExportFiles = new Set<string>();
    const fromRe = /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g;
    let match: RegExpExecArray | null = fromRe.exec(indexSrc);
    while (match !== null) {
      const relSpec = match[1];
      if (relSpec) {
        const found = resolveTsFile(dir, relSpec);
        if (found) reExportFiles.add(found);
      }
      match = fromRe.exec(indexSrc);
    }
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".ts") && entry !== "index.ts") {
        reExportFiles.add(resolve(dir, entry));
      }
    }

    const proxy = new Proxy<Record<string, unknown>>(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string" || prop === "__esModule") {
            return prop === "__esModule" ? true : undefined;
          }
          if (resolvedCache.has(prop)) return resolvedCache.get(prop);
          const declRe = new RegExp(
            `\\bexport\\s+(?:declare\\s+)?(?:const|function|class|let|var|enum)\\s+${prop}\\b`,
          );
          const reExportRe = new RegExp(`\\bexport\\s*\\{[^}]*\\b${prop}\\b[^}]*\\}`);
          for (const full of reExportFiles) {
            if (!existsSync(full) || !statSync(full).isFile()) continue;
            const content = readFileSync(full, "utf8");
            if (declRe.test(content) || reExportRe.test(content)) {
              const mod =
                resolve(full) === targetAbs ? loadTargetModule() : loadFileModule(full);
              if (prop in mod) {
                resolvedCache.set(prop, mod[prop]);
                return mod[prop];
              }
            }
          }
          resolvedCache.set(prop, undefined);
          return undefined;
        },
      },
    );
    moduleCache.set(abs, proxy);
    return proxy;
  };

  const loadFileModule = (filePath: string): Record<string, unknown> => {
    const abs = resolve(filePath);
    if (abs === targetAbs) return loadTargetModule();
    if (moduleCache.has(abs)) return moduleCache.get(abs)!;
    if (extname(abs) === ".json") {
      const data = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
      moduleCache.set(abs, data);
      return data;
    }
    const src = readFileSync(abs, "utf8");
    const starExports = src.match(/^export\s+\*\s+from\b/gm)?.length ?? 0;
    const namedReExports = src.match(/^export\s+\{[^}]*\}\s+from\b/gm)?.length ?? 0;
    if (abs.endsWith("/index.ts") && starExports + namedReExports >= 2) {
      return loadBarrelLazy(abs);
    }
    const tr = transpileCjs(src, true, abs);
    if (!tr.ok) throw new Error(`Compile failed for ${abs}: ${tr.error}`);
    const exportsBox: Record<string, unknown> = {};
    moduleCache.set(abs, exportsBox);
    const loaded = evalJsInVm(tr.js, abs, exportsBox);
    if (loaded !== exportsBox) moduleCache.set(abs, loaded);
    return loaded;
  };

  const testDir = dirname(testAbs);
  importActualResolver = async (spec: string): Promise<Record<string, unknown>> =>
    resolveModuleNoMock(spec, testDir) as Record<string, unknown>;

  try {
    // Hoisted pre-pass: evaluate top-level vi.hoisted() and await async vi.mock(spec, async (importOriginal) => ...)
    const hoistedPrelude = extractHoistedTestPrelude(testSource);
    if (hoistedPrelude) {
      const compiledPrelude = transpileCjs(hoistedPrelude, false);
      if (compiledPrelude.ok) {
        evalJsInVm(compiledPrelude.js, testAbs);
        for (const pending of mockCtrl.drainPendingMocks()) {
          const importOriginal = async (
            overrideSpec?: string,
          ): Promise<Record<string, unknown>> =>
            resolveModuleNoMock(overrideSpec ?? pending.spec, testDir) as Record<
              string,
              unknown
            >;
          const factoryResult = await Promise.resolve(pending.factory(importOriginal));
          const resolvedObj = (
            factoryResult !== null && typeof factoryResult === "object"
              ? factoryResult
              : {}
          ) as Record<string, unknown>;
          mockCtrl.setResolvedMock(pending.spec, resolvedObj);
          if (pending.spec.startsWith(".")) {
            const found = resolveTsFile(testDir, pending.spec);
            if (found) {
              mockCtrl.setResolvedMock(`__ABS__:${resolve(found)}`, resolvedObj);
            }
          }
        }
        mockCtrl.beginHoistedReplay();
      }
    }

    evalJsInVm(compiledTest.js, testAbs);
  } catch (err: unknown) {
    return {
      ok: false,
      compileError: `Test load error: ${String(err).slice(0, 260)}`,
      tests: [],
      allPassed: false,
      totalModuleBranches,
      airGapBlockedCount,
    };
  }

  const toRun = collectedTests
    .filter((t) => !options.testFilter || options.testFilter.has(t.name))
    .slice(0, options.maxTests ?? collectedTests.length);

  const ranBeforeAll = new Set<() => unknown>();
  const allAfterAll = new Set<() => unknown>();
  const traces: ZeroAdapterTestTrace[] = [];

  for (const t of toRun) {
    resetRecorder();
    clock.clearAll();
    clock.setNow(baseNowMs);
    const startVirtualMs = clock.now();
    let passed = true;
    let errMsg: string | undefined;

    try {
      for (const baf of t.beforeAllFns) {
        if (!ranBeforeAll.has(baf)) {
          ranBeforeAll.add(baf);
          await baf();
        }
      }
      for (const aaf of t.afterAllFns) allAfterAll.add(aaf);
      for (const bf of t.beforeEachFns) await bf();
      if (options.testTimeoutMs !== undefined) {
        await runWithRealTimeout(Promise.resolve(t.fn()), options.testTimeoutMs);
      } else {
        await t.fn();
      }
    } catch (e: unknown) {
      passed = false;
      errMsg = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 220) : String(e).slice(0, 220);
    } finally {
      for (const af of t.afterEachFns) {
        try {
          await af();
        } catch {
          // ignore cleanup failures
        }
      }
    }

    const channels: FiveChannelTrace = {
      exportReturns: activeRecorder.exportReturns,
      thrown: activeRecorder.thrown,
      boundaryCalls: activeRecorder.boundaryCalls,
      inputMutations: activeRecorder.inputMutations,
      postStates: activeRecorder.postStates,
      signals: activeRecorder.signals,
    };
    const fingerprint = computeBehavioralFingerprint(channels);

    traces.push({
      name: t.name,
      passed,
      ...(errMsg ? { error: errMsg } : {}),
      channels,
      fingerprint,
      executedFunctions: [...activeRecorder.executedFunctions].sort(),
      branchDecisions: activeRecorder.branchDecisions,
      discoveredBoundaries: [...activeRecorder.discoveredBoundaries].sort(),
      virtualElapsedMs: clock.now() - startVirtualMs,
    });
  }

  for (const aaf of allAfterAll) {
    try {
      await aaf();
    } catch {
      // ignore teardown failures
    }
  }
  clock.clearAll();

  return {
    ok: true,
    tests: traces,
    allPassed: traces.length > 0 && traces.every((t) => t.passed),
    totalModuleBranches,
    airGapBlockedCount,
  };
}

function joinPackageAnchor(dir: string): string {
  return path.join(dir, "package.json");
}

async function runWithRealTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        handle = setTimeout(
          () => reject(new Error(`ZERO_ADAPTER_TEST_TIMEOUT(${timeoutMs}ms)`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

/* 2-Run Structural Volatility Mask & 5-Channel Trace Diffing */

export type VolatilityMask = ReadonlySet<string>;

function collectVolatilePaths(
  a: unknown,
  b: unknown,
  curPath: string,
  out: Set<string>,
): void {
  if (a === b) return;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    out.add(curPath);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      out.add(curPath);
      return;
    }
    for (let i = 0; i < a.length; i++) {
      collectVolatilePaths(a[i], b[i], `${curPath}[${i}]`, out);
    }
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    out.add(curPath);
    return;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(objA), ...Object.keys(objB)])) {
    if (!(k in objA) || !(k in objB)) {
      out.add(`${curPath}.${k}`);
    } else {
      collectVolatilePaths(objA[k], objB[k], `${curPath}.${k}`, out);
    }
  }
}

function applyVolatilityMask(
  val: unknown,
  curPath: string,
  mask: VolatilityMask,
): unknown {
  if (mask.has(curPath)) {
    return val === null ? "[VOLATILE:null]" : `[VOLATILE:${typeof val}]`;
  }
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val.map((item, i) => applyVolatilityMask(item, `${curPath}[${i}]`, mask));
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(val as Record<string, unknown>).sort()) {
    out[k] = applyVolatilityMask(
      (val as Record<string, unknown>)[k],
      `${curPath}.${k}`,
      mask,
    );
  }
  return out;
}

export function inferTestVolatilityMask(
  runA: ZeroAdapterTestTrace,
  runB: ZeroAdapterTestTrace,
): VolatilityMask {
  const volatile = new Set<string>();
  collectVolatilePaths(runA.channels, runB.channels, "$", volatile);
  return volatile;
}

export function diffZeroAdapterTraces(
  before: ZeroAdapterTestTrace,
  after: ZeroAdapterTestTrace,
  mask: VolatilityMask = new Set<string>(),
): readonly string[] {
  const diffs: string[] = [];
  if (before.passed !== after.passed) diffs.push("test-status");
  const bCh = applyVolatilityMask(before.channels, "$", mask) as FiveChannelTrace;
  const aCh = applyVolatilityMask(after.channels, "$", mask) as FiveChannelTrace;

  if (JSON.stringify(bCh.exportReturns) !== JSON.stringify(aCh.exportReturns)) {
    diffs.push("exportReturns");
  }
  if (JSON.stringify(bCh.thrown) !== JSON.stringify(aCh.thrown)) {
    diffs.push("thrown");
  }
  if (JSON.stringify(bCh.boundaryCalls) !== JSON.stringify(aCh.boundaryCalls)) {
    diffs.push("boundaryCalls");
  }
  if (JSON.stringify(bCh.inputMutations) !== JSON.stringify(aCh.inputMutations)) {
    diffs.push("inputMutations");
  }
  if (JSON.stringify(bCh.postStates) !== JSON.stringify(aCh.postStates)) {
    diffs.push("postStates");
  }
  return diffs;
}

/* =========================================================================
 * Automatic Mock-Only Spec Detector
 * Flags unit test specs with 0% real production module imports or 0%
 * production branch reachability during instrumented execution.
 * ========================================================================= */

export interface MockOnlySpecOptions {
  readonly localAliasPrefixes?: readonly string[];
  readonly suiteRun?: ZeroAdapterSuiteRun;
  readonly totalModuleBranches?: number;
}

export interface MockOnlySpecReport {
  readonly specPath: string;
  readonly isMockOnly: boolean;
  readonly reasons: readonly string[];
  readonly totalImports: number;
  readonly localImports: readonly string[];
  readonly unmockedProductionImports: readonly string[];
  readonly mockedSpecifiers: readonly string[];
  readonly realProductionImportRatio: number;
  readonly runtimeReferencedProductionSymbols: readonly string[];
  readonly typeOnlyProductionSymbols: readonly string[];
  readonly dynamicChecked: boolean;
  readonly executedProductionFunctions: number;
  readonly productionBranchesHit: number;
  readonly productionBranchReachability: number | null;
}

const TEST_FRAMEWORK_IMPORTS = new Set([
  "vitest",
  "vite-plus/test",
  "@effect/vitest",
  "bun:test",
  "@jest/globals",
  "jest",
  "node:test",
  "mocha",
  "chai",
  "expect",
  "sinon",
  "assert",
  "node:assert",
]);

const MOCK_PATH_RE = /(?:^|[/_.-])(mock|mocks|stub|stubs|fake|fakes|fixture|fixtures|__mocks__|test-utils|test-helper)(?:[/_.-]|$)/i;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function normalizeImportSpecifierForMockMatch(spec: string): string {
  return spec
    .replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "")
    .replace(/\/index$/i, "");
}

function isNodeBuiltinSpecifier(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  return new Set([
    "fs",
    "path",
    "crypto",
    "events",
    "http",
    "https",
    "net",
    "os",
    "stream",
    "url",
    "util",
    "vm",
    "child_process",
    "buffer",
    "timers",
    "perf_hooks",
  ]).has(spec);
}

function isLocalImportSpecifier(
  spec: string,
  localAliasPrefixes: readonly string[],
): boolean {
  if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
    return true;
  }
  if (spec.startsWith("@/")) return true;
  return localAliasPrefixes.some((p) => spec.startsWith(p));
}

function isInsideTypeOnlyPosition(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isTypeNode(cur)) return true;
    if (
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isTypeParameterDeclaration(cur)
    ) {
      return true;
    }
    if (
      ts.isHeritageClause(cur) &&
      cur.token === ts.SyntaxKind.ImplementsKeyword
    ) {
      return true;
    }
    if (
      ts.isImportDeclaration(cur) ||
      ts.isImportClause(cur) ||
      ts.isImportSpecifier(cur) ||
      ts.isNamespaceImport(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isNonValueIdentifierPosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (
    ts.isBindingElement(parent) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return true;
  }
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isParameter(parent) && parent.name === node) return true;
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (
    (ts.isLabeledStatement(parent) ||
      ts.isBreakStatement(parent) ||
      ts.isContinueStatement(parent)) &&
    parent.label === node
  ) {
    return true;
  }
  if (ts.isVoidExpression(parent) && parent.expression === node) return true;
  return false;
}

function collectBindingNames(binding: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(binding)) {
    out.push(binding.text);
    return;
  }
  for (const elem of binding.elements) {
    if (ts.isBindingElement(elem)) {
      collectBindingNames(elem.name, out);
    }
  }
}

export function detectMockOnlySpec(
  specPath: string,
  specSource: string,
  options: MockOnlySpecOptions = {},
): MockOnlySpecReport {
  const sf = ts.createSourceFile(
    specPath,
    specSource,
    ts.ScriptTarget.Latest,
    true,
  );
  const aliases = options.localAliasPrefixes ?? [];
  const allImports: string[] = [];
  const mockedSpecifiers = new Set<string>();
  const normalizedMockedSpecifiers = new Set<string>();
  const runtimeBindings = new Map<string, string>();
  const explicitTypeOnlyBindings = new Map<string, string>();
  const directRuntimeSpecs = new Set<string>();

  const recordMockSpecifier = (spec: string): void => {
    mockedSpecifiers.add(spec);
    normalizedMockedSpecifiers.add(normalizeImportSpecifierForMockMatch(spec));
  };

  const visitImports = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (!clause) {
        // Bare side-effect import: `import "../src/register";`
        allImports.push(spec);
        directRuntimeSpecs.add(spec);
      } else if (clause.isTypeOnly) {
        if (clause.name) explicitTypeOnlyBindings.set(clause.name.text, spec);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            explicitTypeOnlyBindings.set(clause.namedBindings.name.text, spec);
          } else {
            for (const elem of clause.namedBindings.elements) {
              explicitTypeOnlyBindings.set(elem.name.text, spec);
            }
          }
        }
      } else {
        let hasRuntimeBinding = false;
        if (clause.name) {
          runtimeBindings.set(clause.name.text, spec);
          hasRuntimeBinding = true;
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            runtimeBindings.set(clause.namedBindings.name.text, spec);
            hasRuntimeBinding = true;
          } else {
            for (const elem of clause.namedBindings.elements) {
              if (elem.isTypeOnly) {
                explicitTypeOnlyBindings.set(elem.name.text, spec);
              } else {
                runtimeBindings.set(elem.name.text, spec);
                hasRuntimeBinding = true;
              }
            }
          }
        }
        if (hasRuntimeBinding) {
          allImports.push(spec);
        }
      }
    } else if (ts.isCallExpression(node)) {
      const isRequireCall =
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length >= 1;
      const isDynamicImportCall =
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1;

      if (isRequireCall || isDynamicImportCall) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
          const spec = firstArg.text;
          allImports.push(spec);
          const container =
            node.parent && ts.isAwaitExpression(node.parent)
              ? node.parent.parent
              : node.parent;
          if (container && ts.isVariableDeclaration(container)) {
            const names: string[] = [];
            collectBindingNames(container.name, names);
            if (names.length > 0) {
              for (const n of names) runtimeBindings.set(n, spec);
            } else {
              directRuntimeSpecs.add(spec);
            }
          } else {
            directRuntimeSpecs.add(spec);
          }
        }
      }

      // jest.mock("..."), vi.mock("..."), mock.module("...")
      if (ts.isPropertyAccessExpression(node.expression)) {
        const objText = node.expression.expression.getText(sf);
        const propName = node.expression.name.text;
        if (
          ((objText === "jest" || objText === "vi") &&
            (propName === "mock" || propName === "doMock")) ||
          (objText === "mock" && propName === "module")
        ) {
          const firstArg = node.arguments[0];
          if (firstArg && ts.isStringLiteral(firstArg)) {
            recordMockSpecifier(firstArg.text);
          }
        }
      }
    }
    ts.forEachChild(node, visitImports);
  };
  visitImports(sf);

  const uniqueImports = [...new Set(allImports)];
  const localImports = uniqueImports.filter(
    (spec) =>
      !TEST_FRAMEWORK_IMPORTS.has(spec) &&
      !isNodeBuiltinSpecifier(spec) &&
      isLocalImportSpecifier(spec, aliases),
  );

  const isMockedSpec = (spec: string): boolean =>
    mockedSpecifiers.has(spec) ||
    normalizedMockedSpecifiers.has(normalizeImportSpecifierForMockMatch(spec));

  const unmockedProductionImports = localImports.filter(
    (spec) =>
      !isMockedSpec(spec) &&
      !MOCK_PATH_RE.test(spec) &&
      !TEST_FILE_RE.test(spec),
  );
  const unmockedProdSpecSet = new Set(unmockedProductionImports);

  const unmockedProdBindings = new Map<string, string>();
  for (const [ident, spec] of runtimeBindings) {
    if (unmockedProdSpecSet.has(spec)) {
      unmockedProdBindings.set(ident, spec);
    }
  }

  // AST runtime-call / value reachability pass (<5ms, zero execution)
  const runtimeReferencedSet = new Set<string>();
  const implicitTypeOnlySet = new Set<string>();

  for (const spec of unmockedProductionImports) {
    if (directRuntimeSpecs.has(spec)) {
      runtimeReferencedSet.add(`<direct:${spec}>`);
    }
  }

  if (unmockedProdBindings.size > 0) {
    const visitUsage = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node) && unmockedProdBindings.has(node.text)) {
        if (isInsideTypeOnlyPosition(node)) {
          implicitTypeOnlySet.add(node.text);
        } else if (!isNonValueIdentifierPosition(node)) {
          runtimeReferencedSet.add(node.text);
        }
      }
      ts.forEachChild(node, visitUsage);
    };
    visitUsage(sf);
  }

  const typeOnlySymbolsSet = new Set<string>();
  for (const [ident, spec] of explicitTypeOnlyBindings) {
    if (
      !TEST_FRAMEWORK_IMPORTS.has(spec) &&
      !isNodeBuiltinSpecifier(spec) &&
      isLocalImportSpecifier(spec, aliases) &&
      !MOCK_PATH_RE.test(spec) &&
      !TEST_FILE_RE.test(spec)
    ) {
      typeOnlySymbolsSet.add(ident);
    }
  }
  for (const ident of implicitTypeOnlySet) {
    if (!runtimeReferencedSet.has(ident)) {
      typeOnlySymbolsSet.add(ident);
    }
  }

  const runtimeReferencedProductionSymbols = [...runtimeReferencedSet].sort();
  const typeOnlyProductionSymbols = [...typeOnlySymbolsSet].sort();

  const realProductionImportRatio =
    localImports.length === 0
      ? 0
      : Number((unmockedProductionImports.length / localImports.length).toFixed(4));

  const reasons: string[] = [];
  if (localImports.length === 0) {
    reasons.push(
      typeOnlyProductionSymbols.length > 0
        ? "0% real production module imports (only type-only imports from production modules)"
        : "0% real production module imports (no local runtime imports)",
    );
  } else if (unmockedProductionImports.length === 0) {
    reasons.push(
      "0% real production module imports (every local import is mocked or a test helper)",
    );
  } else if (runtimeReferencedProductionSymbols.length === 0) {
    reasons.push(
      typeOnlyProductionSymbols.length > 0
        ? "0% runtime production symbol references (imported production symbols are only used in type positions)"
        : "0% runtime production symbol references (unmocked production imports are never called or instantiated)",
    );
  }

  let dynamicChecked = false;
  let executedProductionFunctions = 0;
  let productionBranchesHit = 0;
  let productionBranchReachability: number | null = null;
  let dynamicHasPassingTest = false;

  if (options.suiteRun !== undefined && options.suiteRun.ok) {
    dynamicHasPassingTest = options.suiteRun.tests.some((t) => t.passed);
    if (dynamicHasPassingTest) {
      dynamicChecked = true;
      const fnSet = new Set<string>();
      const branchSet = new Set<number>();
      for (const tr of options.suiteRun.tests) {
        for (const fn of tr.executedFunctions) fnSet.add(fn);
        for (const [siteId] of tr.branchDecisions) branchSet.add(siteId);
      }
      executedProductionFunctions = fnSet.size;
      productionBranchesHit = branchSet.size;
      const denom =
        options.totalModuleBranches ?? options.suiteRun.totalModuleBranches;
      productionBranchReachability =
        denom > 0
          ? Number((productionBranchesHit / denom).toFixed(4))
          : executedProductionFunctions > 0
            ? 1
            : 0;
      if (executedProductionFunctions === 0 && productionBranchesHit === 0) {
        reasons.push(
          "0% production branch and function reachability during instrumented test execution",
        );
      }
    }
  }

  const isMockOnly =
    unmockedProductionImports.length === 0 ||
    runtimeReferencedProductionSymbols.length === 0 ||
    (dynamicChecked &&
      dynamicHasPassingTest &&
      executedProductionFunctions === 0 &&
      productionBranchesHit === 0);

  return {
    specPath,
    isMockOnly,
    reasons,
    totalImports: uniqueImports.length,
    localImports,
    unmockedProductionImports,
    mockedSpecifiers: [...mockedSpecifiers].sort(),
    realProductionImportRatio,
    runtimeReferencedProductionSymbols,
    typeOnlyProductionSymbols,
    dynamicChecked,
    executedProductionFunctions,
    productionBranchesHit,
    productionBranchReachability,
  };
}

export function scanSpecsForMockOnly(
  specs: readonly {
    readonly specPath: string;
    readonly specSource?: string;
    readonly options?: MockOnlySpecOptions;
  }[],
): readonly MockOnlySpecReport[] {
  return specs.map((item) => {
    const src = item.specSource ?? readFileSync(item.specPath, "utf8");
    return detectMockOnlySpec(item.specPath, src, item.options);
  });
}
