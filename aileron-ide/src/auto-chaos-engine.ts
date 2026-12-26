// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Expanded Auto-Chaos Fault Injection & Bounded Hang Detection Engine.
 * Default fault vocabulary:
 *   - http_401              (401 Unauthorized response)
 *   - http_429_retry_after  (429 Too Many Requests with Retry-After header)
 *   - http_500              (500 Internal Server Error response)
 *   - http_404              (404 Not Found response)
 *   - network_throw         (async network error rejection)
 *   - stream_abort          (readable stream emits partial chunk then aborted/close without end)
 *   - callback_hang         (callback-style API emits close or stays silent without invoking cb)
 *   - empty_string          (empty "" and whitespace-only string inputs)
 *   - clone_integrity_probe (Buffer / Map / Set / Date / RegExp type & isolation probe)
 * Uses deterministic virtual timers + bounded real-time hang detection.
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local. */
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import {
  createVirtualClock,
  diffZeroAdapterTraces,
  runZeroAdapterSuite,
  type BoundaryFaultInterceptor,
  type UnknownFn,
  type VirtualClock,
  type ZeroAdapterRunOptions,
  type ZeroAdapterTargetSpec,
} from "./zero-adapter-runtime.ts";

export type ChaosFaultMode =
  | "http_401"
  | "http_429_retry_after"
  | "http_500"
  | "http_404"
  | "network_throw"
  | "stream_abort"
  | "callback_hang"
  | "empty_string"
  | "clone_integrity_probe";

export const DEFAULT_CHAOS_VOCABULARY: readonly ChaosFaultMode[] = [
  "http_401",
  "http_429_retry_after",
  "http_500",
  "http_404",
  "network_throw",
  "stream_abort",
  "callback_hang",
  "empty_string",
  "clone_integrity_probe",
] as const;

export const DEFAULT_BOUNDARY_HTTP_FAULTS: readonly ChaosFaultMode[] = [
  "http_401",
  "http_429_retry_after",
  "http_500",
  "http_404",
  "network_throw",
] as const;

export interface ChaosHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface ChaosHttpOptions {
  readonly retryAfterSeconds?: number;
  readonly bodyMessage?: string;
}

export function buildChaosHttpResponse(
  mode: "http_401" | "http_429_retry_after" | "http_500" | "http_404",
  options: ChaosHttpOptions = {},
): ChaosHttpResponse {
  if (mode === "http_401") {
    const msg = options.bodyMessage ?? "Unauthorized";
    return {
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ error: "chaos-401", message: msg }),
      text: async () => msg,
    };
  }
  if (mode === "http_429_retry_after") {
    const retryAfter = String(options.retryAfterSeconds ?? 2);
    const msg = options.bodyMessage ?? "Too Many Requests";
    return {
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: new Headers({
        "content-type": "application/json",
        "retry-after": retryAfter,
      }),
      json: async () => ({ error: "chaos-429", retryAfterSeconds: Number(retryAfter) }),
      text: async () => msg,
    };
  }
  if (mode === "http_500") {
    const msg = options.bodyMessage ?? "Internal Server Error";
    return {
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ error: "chaos-500", message: msg }),
      text: async () => msg,
    };
  }
  const msg = options.bodyMessage ?? "Not Found";
  return {
    ok: false,
    status: 404,
    statusText: "Not Found",
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({ error: "chaos-404", message: msg }),
    text: async () => msg,
  };
}

export interface ChaosAbortStreamOptions {
  readonly chunks?: readonly (string | Buffer)[];
  readonly emitCloseAfterAbort?: boolean;
  readonly url?: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ChaosReadableStream extends EventEmitter {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  destroyed: boolean;
  start(): void;
  destroy(): this;
}

/**
 * Creates a generic EventEmitter stream that emits partial chunk(s) followed by
 * "aborted" (and optionally "close") without ever emitting "end", exposing
 * HTTP/stream body readers that hang on mid-body disconnects.
 */
export function createAbortingStream(
  options: ChaosAbortStreamOptions = {},
): ChaosReadableStream {
  const emitter = new EventEmitter();
  const chunks = options.chunks ?? ['{"partial":'];
  const emitClose = options.emitCloseAfterAbort ?? true;
  let started = false;

  const stream = Object.assign(emitter, {
    url: options.url ?? "/api/resource",
    method: options.method ?? "POST",
    headers: options.headers ?? { "content-type": "application/json" },
    destroyed: false,
    start(): void {
      if (started) return;
      started = true;
      queueMicrotask(() => {
        for (const chunk of chunks) {
          if (stream.destroyed) return;
          stream.emit("data", chunk);
        }
        stream.destroyed = true;
        stream.emit("aborted");
        if (emitClose) {
          stream.emit("close");
        }
      });
    },
    destroy(): ChaosReadableStream {
      stream.destroyed = true;
      return stream;
    },
  });

  return stream;
}

export type CallbackChaosMode =
  | "ok"
  | "callback_hang_close"
  | "callback_hang_silent"
  | "callback_error";

/**
 * Generic callback-based EventEmitter client simulating broker/socket APIs
 * (publish, subscribe, unsubscribe, end, close) where callbacks may be dropped
 * on disconnect or stay silent indefinitely.
 */
export class ChaosCallbackClient extends EventEmitter {
  public connected: boolean;
  public disconnecting = false;
  public readonly invokedMethods: string[] = [];
  private readonly mode: CallbackChaosMode;

  constructor(mode: CallbackChaosMode) {
    super();
    this.mode = mode;
    this.connected = mode !== "callback_hang_close";
  }

  private handleCallbackOp(
    method: string,
    cb?: (err?: Error | null) => void,
  ): this {
    this.invokedMethods.push(method);
    if (this.mode === "callback_hang_close") {
      queueMicrotask(() => {
        this.connected = false;
        this.emit("close");
      });
      return this;
    }
    if (this.mode === "callback_hang_silent") {
      return this;
    }
    if (this.mode === "callback_error") {
      if (cb) {
        queueMicrotask(() => cb(new Error(`AUTO_CHAOS_CALLBACK_ERROR:${method}`)));
      }
      return this;
    }
    if (cb) {
      queueMicrotask(() => cb(null));
    }
    return this;
  }

  publish(
    _topic: string,
    _payload: string | Buffer,
    optionsOrCb?: Record<string, unknown> | ((err?: Error | null) => void),
    maybeCb?: (err?: Error | null) => void,
  ): this {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    return this.handleCallbackOp("publish", cb);
  }

  subscribe(
    _topic: string,
    optionsOrCb?: Record<string, unknown> | ((err?: Error | null) => void),
    maybeCb?: (err?: Error | null) => void,
  ): this {
    const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
    return this.handleCallbackOp("subscribe", cb);
  }

  unsubscribe(
    _topic: string,
    cb?: (err?: Error | null) => void,
  ): this {
    return this.handleCallbackOp("unsubscribe", cb);
  }

  end(
    _force?: boolean,
    optsOrCb?: Record<string, unknown> | ((err?: Error | null) => void),
    maybeCb?: (err?: Error | null) => void,
  ): this {
    this.disconnecting = true;
    this.connected = false;
    const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
    return this.handleCallbackOp("end", cb);
  }

  close(cb?: (err?: Error | null) => void): this {
    this.connected = false;
    return this.handleCallbackOp("close", cb);
  }
}

export interface BoundedRunOptions {
  readonly hangTimeoutMs?: number;
  readonly fixedNowMs?: number;
  readonly autoFastForwardTimeouts?: boolean;
  readonly maxVirtualFlushSteps?: number;
  readonly maxVirtualAdvanceMs?: number;
}

export interface BoundedRunOutcome<T> {
  readonly status: "resolved" | "rejected" | "hung";
  readonly value?: T;
  readonly error?: string;
  readonly elapsedMs: number;
  readonly virtualElapsedMs: number;
}

/**
 * Executes async work against a deterministic VirtualClock with bounded real-time
 * hang detection. Backoff setTimeout delays are fast-forwarded via the virtual clock
 * while genuinely unsettled promises (missing callbacks, aborted streams) are
 * deterministically classified as "hung" within hangTimeoutMs.
 */
export async function runBoundedWithVirtualTimers<T>(
  work: (clock: VirtualClock) => Promise<T>,
  options: BoundedRunOptions = {},
): Promise<BoundedRunOutcome<T>> {
  const hangTimeoutMs = options.hangTimeoutMs ?? 60;
  const clock = createVirtualClock({
    fixedNowMs: options.fixedNowMs,
    autoFastForwardTimeouts: options.autoFastForwardTimeouts ?? true,
  });
  const t0 = performance.now();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const workPromise = Promise.resolve().then(() => work(clock));

  // Periodically flush pending virtual timeouts until settled or hang timeout fires
  const flushLoop = (async () => {
    const maxSteps = options.maxVirtualFlushSteps ?? 128;
    const maxVirtualMs = options.maxVirtualAdvanceMs ?? 300_000;
    let steps = 0;
    while (!settled && steps < maxSteps) {
      await clock.flushPendingTimeouts(8, maxVirtualMs);
      steps += 8;
      if (settled || clock.pendingCount() === 0) break;
    }
  })();
  void flushLoop;

  try {
    const raced = await Promise.race<
      | { readonly kind: "resolved"; readonly value: T }
      | { readonly kind: "rejected"; readonly error: unknown }
      | { readonly kind: "hung" }
    >([
      workPromise.then(
        (value) => {
          settled = true;
          return { kind: "resolved" as const, value };
        },
        (error: unknown) => {
          settled = true;
          return { kind: "rejected" as const, error };
        },
      ),
      new Promise<{ readonly kind: "hung" }>((resolve) => {
        timer = setTimeout(() => {
          settled = true;
          resolve({ kind: "hung" });
        }, hangTimeoutMs);
      }),
    ]);

    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    const virtualElapsedMs = clock.getVirtualElapsedMs();

    if (raced.kind === "hung") {
      return { status: "hung", elapsedMs, virtualElapsedMs };
    }
    if (raced.kind === "rejected") {
      const msg =
        raced.error instanceof Error
          ? `${raced.error.name}: ${raced.error.message}`
          : String(raced.error);
      return { status: "rejected", error: msg, elapsedMs, virtualElapsedMs };
    }
    return {
      status: "resolved",
      value: raced.value,
      elapsedMs,
      virtualElapsedMs,
    };
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    clock.clearAll();
  }
}

export interface CloneIntegrityFailure {
  readonly field: "buffer" | "map" | "set" | "date" | "regexp" | "isolation";
  readonly detail: string;
}

export interface CloneIntegrityReport {
  readonly passed: boolean;
  readonly preservedTypes: {
    readonly buffer: boolean;
    readonly map: boolean;
    readonly set: boolean;
    readonly date: boolean;
    readonly regexp: boolean;
  };
  readonly mutationIsolated: boolean;
  readonly failures: readonly CloneIntegrityFailure[];
}

interface CanonicalClonePayload {
  readonly buf: Buffer;
  readonly map: Map<string, number>;
  readonly set: Set<string>;
  readonly createdAt: Date;
  readonly pattern: RegExp;
  readonly nested: { count: number };
}

/**
 * Probes any clone / deep-copy / cache-roundtrip function against a composite payload
 * containing Buffer, Map, Set, Date, RegExp, and nested objects. Catches JSON/object-spread
 * corruption (e.g. Buffer -> plain object, Map/Set -> {}) and shared-reference aliasing.
 */
export function probeCloneIntegrity(
  cloneFn: (input: unknown) => unknown,
): CloneIntegrityReport {
  const original: CanonicalClonePayload = {
    buf: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    map: new Map<string, number>([
      ["alpha", 1],
      ["beta", 2],
    ]),
    set: new Set<string>(["x", "y"]),
    createdAt: new Date(1_700_000_000_000),
    pattern: /^token-[a-z0-9]+$/i,
    nested: { count: 42 },
  };

  const clonedRaw = cloneFn(original);
  const failures: CloneIntegrityFailure[] = [];

  if (clonedRaw === null || typeof clonedRaw !== "object") {
    return {
      passed: false,
      preservedTypes: {
        buffer: false,
        map: false,
        set: false,
        date: false,
        regexp: false,
      },
      mutationIsolated: false,
      failures: [
        { field: "isolation", detail: `clone returned non-object (${typeof clonedRaw})` },
      ],
    };
  }

  const cloned = clonedRaw as Record<string, unknown>;

  const bufOk =
    Buffer.isBuffer(cloned.buf) &&
    cloned.buf.equals(original.buf) &&
    cloned.buf !== original.buf;
  if (!bufOk) {
    failures.push({
      field: "buffer",
      detail: Buffer.isBuffer(cloned.buf)
        ? cloned.buf === original.buf
          ? "Buffer was not cloned (shared reference)"
          : "Buffer contents corrupted"
        : `Buffer degraded to ${Object.prototype.toString.call(cloned.buf)}`,
    });
  }

  const mapOk =
    cloned.map instanceof Map &&
    cloned.map !== original.map &&
    cloned.map.size === 2 &&
    cloned.map.get("alpha") === 1 &&
    cloned.map.get("beta") === 2;
  if (!mapOk) {
    failures.push({
      field: "map",
      detail:
        cloned.map instanceof Map
          ? cloned.map === original.map
            ? "Map was not cloned (shared reference)"
            : `Map entries corrupted (size=${cloned.map.size})`
          : `Map degraded to ${Object.prototype.toString.call(cloned.map)}`,
    });
  }

  const setOk =
    cloned.set instanceof Set &&
    cloned.set !== original.set &&
    cloned.set.size === 2 &&
    cloned.set.has("x") &&
    cloned.set.has("y");
  if (!setOk) {
    failures.push({
      field: "set",
      detail:
        cloned.set instanceof Set
          ? cloned.set === original.set
            ? "Set was not cloned (shared reference)"
            : `Set entries corrupted (size=${cloned.set.size})`
          : `Set degraded to ${Object.prototype.toString.call(cloned.set)}`,
    });
  }

  const dateOk =
    cloned.createdAt instanceof Date &&
    cloned.createdAt !== original.createdAt &&
    cloned.createdAt.getTime() === original.createdAt.getTime();
  if (!dateOk) {
    failures.push({
      field: "date",
      detail:
        cloned.createdAt instanceof Date
          ? "Date reference aliased or timestamp altered"
          : `Date degraded to ${Object.prototype.toString.call(cloned.createdAt)}`,
    });
  }

  const regexpOk =
    cloned.pattern instanceof RegExp &&
    cloned.pattern !== original.pattern &&
    cloned.pattern.source === original.pattern.source &&
    cloned.pattern.flags === original.pattern.flags;
  if (!regexpOk) {
    failures.push({
      field: "regexp",
      detail:
        cloned.pattern instanceof RegExp
          ? "RegExp aliased or pattern/flags altered"
          : `RegExp degraded to ${Object.prototype.toString.call(cloned.pattern)}`,
    });
  }

  let mutationIsolated = true;
  if (
    cloned.nested !== null &&
    typeof cloned.nested === "object"
  ) {
    (cloned.nested as { count: number }).count = 999;
    if (original.nested.count !== 42) {
      mutationIsolated = false;
      failures.push({
        field: "isolation",
        detail: "mutating cloned nested object mutated original input",
      });
    }
  } else {
    mutationIsolated = false;
    failures.push({
      field: "isolation",
      detail: "nested object missing from clone",
    });
  }

  if (Buffer.isBuffer(cloned.buf)) {
    cloned.buf[0] = 0x00;
    if (original.buf[0] !== 0xde) {
      mutationIsolated = false;
      failures.push({
        field: "isolation",
        detail: "mutating cloned Buffer mutated original Buffer",
      });
    }
  }

  return {
    passed: failures.length === 0,
    preservedTypes: {
      buffer: bufOk,
      map: mapOk,
      set: setOk,
      date: dateOk,
      regexp: regexpOk,
    },
    mutationIsolated,
    failures,
  };
}

export interface EmptyStringProbeCase {
  readonly input: string;
  readonly accepted: boolean;
  readonly outcome: "returned-true" | "returned-false" | "threw" | "other";
  readonly detail?: string;
}

export interface EmptyStringProbeReport {
  readonly silentAcceptanceDetected: boolean;
  readonly cases: readonly EmptyStringProbeCase[];
}

export const DEFAULT_EMPTY_STRING_INPUTS: readonly string[] = [
  "",
  "   ",
  "\t\n",
] as const;

/**
 * Probes a validator function with empty and whitespace-only strings to catch
 * truthiness-skip bugs (e.g. `if (field && !regex.test(field))` skipping `""`).
 */
export function probeEmptyStringValidation(
  validateFn: (input: string) => unknown,
  inputs: readonly string[] = DEFAULT_EMPTY_STRING_INPUTS,
): EmptyStringProbeReport {
  const cases: EmptyStringProbeCase[] = [];
  for (const input of inputs) {
    try {
      const res = validateFn(input);
      if (res === true) {
        cases.push({ input, accepted: true, outcome: "returned-true" });
      } else if (res === false) {
        cases.push({ input, accepted: false, outcome: "returned-false" });
      } else if (
        res !== null &&
        typeof res === "object" &&
        typeof (res as Record<string, unknown>).valid === "boolean"
      ) {
        const valid = (res as Record<string, unknown>).valid === true;
        cases.push({
          input,
          accepted: valid,
          outcome: valid ? "returned-true" : "returned-false",
        });
      } else {
        cases.push({
          input,
          accepted: false,
          outcome: "other",
          detail: String(res).slice(0, 80),
        });
      }
    } catch (err: unknown) {
      cases.push({
        input,
        accepted: false,
        outcome: "threw",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    silentAcceptanceDetected: cases.some((c) => c.accepted),
    cases,
  };
}

export interface ChaosBoundaryFaultSpec {
  readonly targetBoundary: string;
  readonly mode: ChaosFaultMode;
  readonly callIndex?: number;
  readonly retryAfterSeconds?: number;
}

/**
 * Builds a BoundaryFaultInterceptor for runZeroAdapterSuite implementing the expanded
 * Auto-Chaos fault vocabulary (401, 429+Retry-After, 500, 404, network_throw,
 * stream_abort, callback_hang, empty_string).
 */
export function createBoundaryFaultInterceptor(
  spec: ChaosBoundaryFaultSpec,
): BoundaryFaultInterceptor {
  return ({ boundary, callIndex, args, invoke }) => {
    if (boundary !== spec.targetBoundary) return { handled: false };
    if ((spec.callIndex ?? 0) !== callIndex) return { handled: false };

    switch (spec.mode) {
      case "http_401":
      case "http_429_retry_after":
      case "http_500":
      case "http_404":
        return {
          handled: true,
          result: Promise.resolve(
            buildChaosHttpResponse(spec.mode, {
              retryAfterSeconds: spec.retryAfterSeconds,
            }),
          ),
        };
      case "network_throw": {
        const err = Object.assign(new Error("AUTO_CHAOS_NETWORK_ERROR"), {
          code: "ECONNRESET",
        });
        return { handled: true, result: Promise.reject(err) };
      }
      case "stream_abort": {
        const stream = createAbortingStream();
        stream.start();
        return { handled: true, result: stream };
      }
      case "callback_hang":
        return {
          handled: true,
          result: new Promise<never>(() => {
            // intentionally never settles to test bounded hang detection
          }),
        };
      case "empty_string": {
        const orig = invoke();
        if (
          orig !== null &&
          typeof orig === "object" &&
          typeof (orig as Promise<unknown>).then === "function"
        ) {
          return { handled: true, result: Promise.resolve("") };
        }
        return { handled: true, result: "" };
      }
      case "clone_integrity_probe": {
        const fn = args.find((a): a is UnknownFn => typeof a === "function");
        if (fn) {
          return { handled: true, result: probeCloneIntegrity(fn) };
        }
        return { handled: false };
      }
    }
  };
}

export interface AutoChaosFinding {
  readonly boundary: string;
  readonly faultMode: ChaosFaultMode;
  readonly testName: string;
  readonly baselinePassed: boolean;
  readonly faultedPassed: boolean;
  readonly hung: boolean;
  readonly changedChannels: readonly string[];
  readonly error?: string;
  readonly virtualElapsedMs: number;
}

export interface AutoChaosMatrixOptions {
  readonly faultModes?: readonly ChaosFaultMode[];
  readonly hangTimeoutMs?: number;
  readonly fixedNowMs?: number;
  readonly overrideModuleSource?: string;
  readonly overrideTestSource?: string;
  readonly maxTests?: number;
}

export interface AutoChaosMatrixReport {
  readonly ok: boolean;
  readonly compileError?: string;
  readonly boundariesProbed: readonly string[];
  readonly faultsInjected: number;
  readonly hungCount: number;
  readonly findings: readonly AutoChaosFinding[];
  readonly elapsedMs: number;
}

/**
 * Runs the expanded Auto-Chaos fault matrix against every discovered external I/O
 * boundary of a ZeroAdapterTargetSpec using virtual timers and bounded hang detection.
 */
export async function runAutoChaosMatrix(
  target: ZeroAdapterTargetSpec,
  options: AutoChaosMatrixOptions = {},
): Promise<AutoChaosMatrixReport> {
  const t0 = performance.now();
  const baseOpts: ZeroAdapterRunOptions = {
    instrument: false,
    fixedNowMs: options.fixedNowMs,
    autoFastForwardTimeouts: true,
    overrideModuleSource: options.overrideModuleSource,
    overrideTestSource: options.overrideTestSource,
    maxTests: options.maxTests,
    testTimeoutMs: options.hangTimeoutMs ?? 80,
  };

  const baseline = await runZeroAdapterSuite(target, baseOpts);
  if (!baseline.ok) {
    return {
      ok: false,
      compileError: baseline.compileError,
      boundariesProbed: [],
      faultsInjected: 0,
      hungCount: 0,
      findings: [],
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const boundaries = [
    ...new Set(baseline.tests.flatMap((t) => t.discoveredBoundaries)),
  ].sort();
  const faultModes = options.faultModes ?? DEFAULT_BOUNDARY_HTTP_FAULTS;
  const findings: AutoChaosFinding[] = [];
  let faultsInjected = 0;
  let hungCount = 0;

  for (const boundary of boundaries) {
    for (const mode of faultModes) {
      faultsInjected++;
      const faulted = await runZeroAdapterSuite(target, {
        ...baseOpts,
        boundaryInterceptor: createBoundaryFaultInterceptor({
          targetBoundary: boundary,
          mode,
          callIndex: 0,
        }),
      });
      if (!faulted.ok) continue;

      for (const bTrace of baseline.tests) {
        if (!bTrace.discoveredBoundaries.includes(boundary)) continue;
        const fTrace = faulted.tests.find((x) => x.name === bTrace.name);
        if (!fTrace) continue;
        const hung = Boolean(fTrace.error?.includes("ZERO_ADAPTER_TEST_TIMEOUT"));
        if (hung) hungCount++;
        const changedChannels = diffZeroAdapterTraces(bTrace, fTrace);
        if (changedChannels.length > 0 || hung) {
          findings.push({
            boundary,
            faultMode: mode,
            testName: bTrace.name,
            baselinePassed: bTrace.passed,
            faultedPassed: fTrace.passed,
            hung,
            changedChannels,
            ...(fTrace.error ? { error: fTrace.error } : {}),
            virtualElapsedMs: fTrace.virtualElapsedMs,
          });
        }
      }
    }
  }

  return {
    ok: true,
    boundariesProbed: boundaries,
    faultsInjected,
    hungCount,
    findings,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}
