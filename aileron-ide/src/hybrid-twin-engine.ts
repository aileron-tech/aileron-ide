// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Zero-Manual-Wiring Two-Stage Hybrid Twin Verification Engine.
 * Stage 1 (Static): Wingbox BehaviorIR + graph-evaluator + static-cf-filter -> ranked hotspots.
 * Stage 2 (Auto-Targeted Dynamic Witness):
 *   - Auto-discovers matching .test.ts/.spec.ts files, runs mock-only detection + Zero-Adapter
 *     runtime with deterministic VirtualClock and single-pass AstMerkleCache.
 *   - Auto-wires exported functions & injectable classes via generic Auto-Proxy stubs +
 *     expanded Auto-Chaos vocabulary (401, 429+Retry-After, 500, 404, network_throw,
 *     stream_abort, callback_hang, empty_string, clone_integrity_probe) to confirm or refute
 *     Stage 1 findings and surface dynamic-only defects with zero per-repo manual adapters.
 *   - Exposes clean pluggable hooks for WorldDB dynamic bridging and production-seeded schedules.
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local. */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path, { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import vm from "node:vm";
import ts from "typescript";
import {
  AstMerkleCache,
  computePerTestSliceRoot,
} from "./ast-merkle-cache.ts";
import {
  buildChaosHttpResponse,
  ChaosCallbackClient,
  createAbortingStream,
  DEFAULT_BOUNDARY_HTTP_FAULTS,
  DEFAULT_CHAOS_VOCABULARY,
  probeCloneIntegrity,
  probeEmptyStringValidation,
  runAutoChaosMatrix,
  runBoundedWithVirtualTimers,
  type AutoChaosFinding,
  type ChaosFaultMode,
} from "./auto-chaos-engine.ts";
import {
  runBehavioralAudit,
  type BehaviorExtractorConfig,
  type BehavioralAuditReport,
} from "./behavior-engine.ts";
import {
  detectLossyClonesInSource,
  detectParamMutationsInSource,
  detectUnsettledCallbackPromisesInSource,
  filterCounterfactualFindings,
} from "./static-cf-filter.ts";
import {
  AIR_GAP_BLOCKED_MODULES,
  createAirGappedNetworkStub,
  createAirGappedProcess,
  createVirtualClock,
  DEFAULT_FIXED_NOW_MS,
  detectMockOnlySpec,
  diffZeroAdapterTraces,
  discoverWorkspaceAliases,
  rewriteImportMetaForCjs,
  runZeroAdapterSuite,
  type BehavioralFingerprint,
  type MockOnlySpecReport,
  type UnknownFn,
  type ZeroAdapterSuiteRun,
  type ZeroAdapterTargetSpec,
} from "./zero-adapter-runtime.ts";
import {
  extractDeclarativeFixtures,
  runDeclarativeAutoProbes,
} from "./declarative-fixture-extractor.ts";

export type HybridSeverity = "critical" | "high" | "medium" | "low";

export interface HybridHotspot {
  readonly id: string;
  readonly source:
    | "program-audit"
    | "io-world"
    | "disk-schema"
    | "chaos-static"
    | "state-machine"
    | "unsettled-promise-ast"
    | "param-mutation-ast"
    | "lossy-clone-ast";
  readonly kind: string;
  readonly severity: HybridSeverity;
  readonly file: string;
  readonly owner: string;
  readonly method: string;
  readonly line: number;
  readonly boundary?: string;
  readonly detail: string;
}

export interface HybridFinding {
  readonly id: string;
  readonly stage: "static-confirmed" | "dynamic-only" | "static-pass-through";
  readonly kind: string;
  readonly severity: HybridSeverity;
  readonly file: string;
  readonly owner: string;
  readonly method: string;
  readonly line: number;
  readonly evidence: string;
  readonly chaosMode?: ChaosFaultMode;
  readonly witnessMs?: number;
}

export interface RefutedStaticFp {
  readonly hotspot: HybridHotspot;
  readonly reason: string;
  readonly refutedBy:
    | "static-cf-filter"
    | "dynamic-witness"
    | "worlddb-bridge"
    | "auto-chaos";
  readonly witnessMs: number;
}

export type WorldDbWitnessStatus = "confirmed" | "refuted" | "pass-through";

export interface WorldDbBridgeRequest {
  readonly workspaceRoot?: string;
  readonly hotspot: HybridHotspot;
  readonly modulePath: string;
  readonly moduleSource: string;
  readonly fixedNowMs: number;
}

export interface WorldDbBridgeVerdict {
  readonly status: WorldDbWitnessStatus;
  readonly witnessMode?: string;
  readonly evidence: string;
  readonly elapsedMs: number;
}

export type WorldDbBridgeHook = (
  req: WorldDbBridgeRequest,
) => Promise<WorldDbBridgeVerdict> | WorldDbBridgeVerdict;

export interface ProdSeededScheduleRequest {
  readonly hotspots: readonly HybridHotspot[];
  readonly defaultModes: readonly ChaosFaultMode[];
  readonly maxProbes?: number;
}

export type ProdSeededScheduleHook = (
  req: ProdSeededScheduleRequest,
) => readonly ChaosFaultMode[];

export interface HybridVerificationRequest {
  readonly workspaceRoot?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly targetPaths?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly pathAliases?: Readonly<Record<string, string>>;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs?: number;
  readonly hangTimeoutMs?: number;
  readonly scanMockOnlySpecs?: boolean;
  readonly autoDiscoverSpecs?: boolean;
  readonly maxDynamicTargets?: number;
  readonly astCache?: AstMerkleCache;
  readonly worldDbBridge?: WorldDbBridgeHook;
  readonly prodSeededSchedule?: ProdSeededScheduleHook;
  readonly extractorConfig?: BehaviorExtractorConfig;
}

export interface HybridAuditReport {
  readonly mode: "hybrid";
  readonly confirmed: readonly HybridFinding[];
  readonly refutedStaticFps: readonly RefutedStaticFp[];
  readonly dynamicOnly: readonly HybridFinding[];
  readonly staticPassThrough: readonly HybridFinding[];
  readonly mockOnlySpecs: readonly MockOnlySpecReport[];
  readonly merkleRoots: Readonly<Record<string, string>>;
  readonly astParseCount: number;
  readonly airGapBlockedCount: number;
  readonly stage1HotspotCount: number;
  readonly specsDiscovered: readonly string[];
  readonly stage1Ms: number;
  readonly stage2Ms: number;
  readonly totalMs: number;
}

export interface DynamicTwinVerifyRequest {
  readonly workspaceRoot?: string;
  readonly targetPaths?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs?: number;
  readonly hangTimeoutMs?: number;
  readonly baseRevisionSnapshot?: Readonly<Record<string, string>>;
  readonly pathAliases?: Readonly<Record<string, string>>;
  readonly astCache?: AstMerkleCache;
}

export interface DynamicTwinTestSummary {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
  readonly fingerprint: BehavioralFingerprint;
  readonly virtualElapsedMs: number;
}

export interface DynamicTwinBehavioralDiff {
  readonly targetPath: string;
  readonly specPath: string;
  readonly testName: string;
  readonly changedChannels: readonly string[];
}

export interface DynamicTwinVerifyReport {
  readonly merkleRoots: Readonly<Record<string, string>>;
  readonly reusedTargets: readonly string[];
  readonly executedTargets: readonly string[];
  readonly astParseCount: number;
  readonly suiteResults: readonly {
    readonly targetPath: string;
    readonly specPath: string;
    readonly ok: boolean;
    readonly allPassed: boolean;
    readonly compileError?: string;
    readonly tests: readonly DynamicTwinTestSummary[];
  }[];
  readonly behavioralDiffs: readonly DynamicTwinBehavioralDiff[];
  readonly chaosFindings: readonly AutoChaosFinding[];
  readonly mockOnlySpecs: readonly MockOnlySpecReport[];
  readonly elapsedMs: number;
}

const SEVERITY_ORDER: Readonly<Record<HybridSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const SPEC_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
]);

function normalizeSeverity(raw: string | undefined): HybridSeverity {
  if (raw === "critical" || raw === "high" || raw === "medium" || raw === "low") {
    return raw;
  }
  if (raw === "error") return "high";
  if (raw === "warn" || raw === "warning") return "medium";
  return "medium";
}

function isWorldDbKind(kind: string, source: HybridHotspot["source"]): boolean {
  if (source === "disk-schema") return true;
  return (
    kind === "uncertain-commit-no-reconcile" ||
    kind === "key-alias-lookup-miss" ||
    kind === "error-path-pool-amplification" ||
    kind === "destructive-effect-before-commit" ||
    kind === "repeated-lookup-toctou"
  );
}

function walkTsFiles(rootDir: string, maxFiles = 250): readonly string[] {
  const found: string[] = [];
  const stack: string[] = [resolve(rootDir)];
  while (stack.length > 0 && found.length < maxFiles) {
    const dir = stack.pop();
    if (!dir || !existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = resolve(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && TS_EXT_RE.test(entry)) {
        found.push(full);
        if (found.length >= maxFiles) break;
      }
    }
  }
  return found.sort();
}

function stripExtAndTestSuffix(filePath: string): string {
  return basename(filePath)
    .replace(/\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/i, "")
    .replace(/\.(?:ts|tsx|mts|cts)$/i, "")
    .replace(/[._-]/g, "")
    .toLowerCase();
}

/**
 * Auto-discovers matching unit test specs for a set of target module paths inside workspaceRoot.
 */
export function autoDiscoverSpecsForTargets(
  workspaceRoot: string,
  targetFiles: readonly string[],
  explicitSpecPaths?: readonly string[],
): {
  readonly allSpecs: readonly string[];
  readonly specByTarget: ReadonlyMap<string, readonly string[]>;
} {
  const canonicalRoot = resolve(workspaceRoot);
  const candidateSpecs = new Set<string>();
  if (explicitSpecPaths && explicitSpecPaths.length > 0) {
    for (const sp of explicitSpecPaths) {
      const abs = isAbsolute(sp) ? resolve(sp) : resolve(canonicalRoot, sp);
      if (existsSync(abs) && statSync(abs).isFile()) {
        candidateSpecs.add(abs);
      }
    }
  } else if (existsSync(canonicalRoot)) {
    for (const f of walkTsFiles(canonicalRoot)) {
      if (SPEC_FILE_RE.test(f)) candidateSpecs.add(f);
    }
  }

  const allSpecs = [...candidateSpecs].sort();
  const specSources = new Map<string, string>();
  for (const sp of allSpecs) {
    try {
      specSources.set(sp, readFileSync(sp, "utf8"));
    } catch {
      specSources.set(sp, "");
    }
  }

  const specByTarget = new Map<string, string[]>();
  for (const tf of targetFiles) {
    const absTarget = isAbsolute(tf) ? resolve(tf) : resolve(canonicalRoot, tf);
    const stem = stripExtAndTestSuffix(absTarget);
    const baseNoExt = basename(absTarget).replace(/\.(?:ts|tsx|mts|cts)$/i, "");
    const matched: string[] = [];

    for (const sp of allSpecs) {
      const specStem = stripExtAndTestSuffix(sp);
      const specSrc = specSources.get(sp) ?? "";
      const mentionsBase =
        specSrc.includes(`/${baseNoExt}`) ||
        specSrc.includes(`"${baseNoExt}"`) ||
        specSrc.includes(`'${baseNoExt}'`);
      if (specStem === stem || mentionsBase) {
        matched.push(sp);
      }
    }
    if (matched.length > 0) {
      specByTarget.set(tf, matched);
    }
  }

  return { allSpecs, specByTarget };
}

function resolveFileMap(
  request: Pick<HybridVerificationRequest, "workspaceRoot" | "files" | "targetPaths">,
): {
  readonly files: Record<string, string>;
  readonly absPathByKey: Map<string, string>;
} {
  const files: Record<string, string> = {};
  const absPathByKey = new Map<string, string>();
  const root = request.workspaceRoot ? resolve(request.workspaceRoot) : undefined;

  if (request.files) {
    for (const [k, v] of Object.entries(request.files)) {
      files[k] = v;
      absPathByKey.set(k, root && !isAbsolute(k) ? resolve(root, k) : resolve(k));
    }
  }
  if (request.targetPaths) {
    for (const raw of request.targetPaths) {
      const abs = root && !isAbsolute(raw) ? resolve(root, raw) : resolve(raw);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const key = root ? relative(root, abs).replaceAll("\\", "/") : raw;
      if (!(key in files)) {
        files[key] = readFileSync(abs, "utf8");
      }
      absPathByKey.set(key, abs);
    }
  }
  return { files, absPathByKey };
}

function severityForStaticKind(kind: string): HybridSeverity {
  if (
    kind === "destructive-effect-before-commit" ||
    kind === "unsettled-callback-promise" ||
    kind === "uncertain-commit-no-reconcile" ||
    kind === "crash-between-io-non-atomic" ||
    kind === "error-path-pool-amplification" ||
    kind === "key-alias-lookup-miss"
  ) {
    return "high";
  }
  return "medium";
}

function collectStage1Hotspots(
  files: Readonly<Record<string, string>>,
  auditReport: BehavioralAuditReport | null,
  lineLookup: ReadonlyMap<string, number>,
): {
  readonly hotspots: readonly HybridHotspot[];
  readonly suppressedByStaticFilter: readonly RefutedStaticFp[];
} {
  const hotspots: HybridHotspot[] = [];
  const suppressedByStaticFilter: RefutedStaticFp[] = [];
  const seenKeys = new Set<string>();
  let nextId = 1;

  const resolveLine = (file: string, owner: string, proc: string): number =>
    lineLookup.get(`${file}:${owner}.${proc}`) ??
    lineLookup.get(`${file}:${proc}`) ??
    1;

  const pushHotspot = (h: Omit<HybridHotspot, "id">): void => {
    const dedupKey = `${h.file}:${h.owner}:${h.method}:${h.kind}:${h.line}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    hotspots.push({ id: `S1-${String(nextId++).padStart(3, "0")}`, ...h });
  };

  if (auditReport) {
    for (const f of auditReport.auditFindings) {
      pushHotspot({
        source: "program-audit",
        kind: f.kind,
        severity: severityForStaticKind(f.kind),
        file: f.file,
        owner: f.owner,
        method: f.proc,
        line: resolveLine(f.file, f.owner, f.proc),
        boundary: f.boundary,
        detail: f.detail,
      });
    }

    for (const f of auditReport.ioWorldFindings) {
      pushHotspot({
        source: "io-world",
        kind: f.kind,
        severity: severityForStaticKind(f.kind),
        file: f.file,
        owner: f.owner,
        method: f.proc,
        line: resolveLine(f.file, f.owner, f.proc),
        boundary: f.boundary,
        detail: f.detail,
      });
    }

    for (const f of auditReport.diskSchemaFindings) {
      pushHotspot({
        source: "disk-schema",
        kind: f.kind,
        severity: severityForStaticKind(f.kind),
        file: f.file,
        owner: f.owner,
        method: f.proc,
        line: resolveLine(f.file, f.owner, f.proc),
        boundary: f.boundary,
        detail: f.detail,
      });
    }

    const cfCandidates = auditReport.chaosFindings.map((c) => ({
      kind: c.kind,
      boundary: c.boundary,
      detail: c.detail,
      proc: c.proc,
      owner: c.owner,
      file: c.file,
      severity: normalizeSeverity(c.severity),
      line: resolveLine(c.file, c.owner, c.proc),
    }));
    const filtered = filterCounterfactualFindings(cfCandidates);
    for (const s of filtered.suppressed) {
      suppressedByStaticFilter.push({
        hotspot: {
          id: `S1-SUP-${String(nextId++).padStart(3, "0")}`,
          source: "chaos-static",
          kind: s.finding.kind,
          severity: s.finding.severity,
          file: s.finding.file,
          owner: s.finding.owner,
          method: s.finding.proc,
          line: s.finding.line,
          boundary: s.finding.boundary,
          detail: s.finding.detail,
        },
        reason: s.reason,
        refutedBy: "static-cf-filter",
        witnessMs: 0,
      });
    }
    for (const k of filtered.kept) {
      pushHotspot({
        source: "chaos-static",
        kind: k.kind,
        severity: k.severity,
        file: k.file,
        owner: k.owner,
        method: k.proc,
        line: k.line,
        boundary: k.boundary,
        detail: k.detail,
      });
    }

    for (const sm of auditReport.stateMachineFindings) {
      const triggerMethod = sm.finding.sequence[sm.finding.sequence.length - 1] ?? sm.finding.field;
      pushHotspot({
        source: "state-machine",
        kind: sm.finding.kind,
        severity: "medium",
        file: sm.file,
        owner: sm.owner,
        method: triggerMethod,
        line: resolveLine(sm.file, sm.owner, triggerMethod),
        detail: sm.finding.detail,
      });
    }
  }

  // Always run pure TS/JS AST detectors (unsettled-callback-promise, param-mutation, lossy-clone) across all inputs
  for (const [fileKey, src] of Object.entries(files)) {
    if (!TS_EXT_RE.test(fileKey)) continue;
    const astFindings = detectUnsettledCallbackPromisesInSource(fileKey, src);
    for (const af of astFindings) {
      pushHotspot({
        source: "unsettled-promise-ast",
        kind: af.kind,
        severity: "high",
        file: af.file,
        owner: af.owner,
        method: af.proc,
        line: af.line,
        boundary: af.boundary,
        detail: af.detail,
      });
    }
    const paramFindings = detectParamMutationsInSource(fileKey, src);
    for (const pf of paramFindings) {
      pushHotspot({
        source: "param-mutation-ast",
        kind: pf.kind,
        severity: pf.beforeAwait ? "high" : "medium",
        file: pf.file,
        owner: pf.owner,
        method: pf.proc,
        line: pf.line,
        detail: pf.detail,
      });
    }
    const cloneFindings = detectLossyClonesInSource(fileKey, src);
    for (const cf of cloneFindings) {
      pushHotspot({
        source: "lossy-clone-ast",
        kind: cf.kind,
        severity: "high",
        file: cf.file,
        owner: cf.owner,
        method: cf.proc,
        line: cf.line,
        detail: cf.detail,
      });
    }
  }

  hotspots.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  return { hotspots, suppressedByStaticFilter };
}

/* =========================================================================
 * Generic Isolated Module Loader for Zero-Manual-Wiring Dynamic Probing
 * ========================================================================= */

interface LoadedSandboxModule {
  readonly ok: true;
  readonly exports: Record<string, unknown>;
  readonly setFetch: (fn: UnknownFn) => void;
  readonly getFetch: () => UnknownFn;
}

function makeGenericAutoProxyStub(label: string): unknown {
  function stubTarget(this: unknown): unknown {
    return makeGenericAutoProxyStub(label);
  }
  const proxy: unknown = new Proxy(stubTarget, {
    apply() {
      return makeGenericAutoProxyStub(label);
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
          return makeGenericAutoProxyStub(`${label}.${String(prop)}`);
        },
      });
    },
    get(target, prop) {
      if (prop === "__esModule") return true;
      if (prop === "prototype") return target.prototype;
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "default") return proxy;
      return makeGenericAutoProxyStub(`${label}.${String(prop)}`);
    },
  });
  return proxy;
}

function loadModuleInIsolatedSandbox(
  absPath: string,
  source: string,
  opts: {
    readonly workspaceRoot?: string;
    readonly pathAliases?: Readonly<Record<string, string>>;
    readonly fixedNowMs: number;
    readonly envOverrides?: Readonly<Record<string, string>>;
    readonly onAirGapBlocked?: () => void;
  },
): LoadedSandboxModule | { readonly ok: false; readonly error: string } {
  const transpiled = ts.transpileModule(rewriteImportMetaForCjs(source, absPath), {
    fileName: absPath,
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
  const errors = transpiled.diagnostics?.filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (errors && errors.length > 0) {
    return {
      ok: false,
      error: errors
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
        .join("; ")
        .slice(0, 220),
    };
  }

  const clock = createVirtualClock({
    fixedNowMs: opts.fixedNowMs,
    autoFastForwardTimeouts: true,
  });

  let currentFetch: UnknownFn = async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const sandboxProcess = createAirGappedProcess(opts.envOverrides);

  const ctx = vm.createContext({
    Buffer,
    Date: clock.DateCtor,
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
    console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
    process: sandboxProcess,
  });
  Object.defineProperty(ctx, "fetch", {
    configurable: true,
    enumerable: true,
    get() {
      return (...args: unknown[]) => currentFetch(...args);
    },
    set(fn: UnknownFn) {
      currentFetch = fn;
    },
  });
  ctx.globalThis = ctx;
  ctx.global = ctx;

  const anchorDir = opts.workspaceRoot ?? dirname(absPath);
  const pkgPath = path.join(anchorDir, "package.json");
  const wsReq = existsSync(pkgPath) ? createRequire(pkgPath) : null;
  const loadedCache = new Map<string, Record<string, unknown>>();

  const mergedAliases: Record<string, string> = {
    ...(opts.workspaceRoot ? discoverWorkspaceAliases(opts.workspaceRoot) : {}),
    ...(opts.pathAliases ?? {}),
  };

  const resolveRel = (baseDir: string, spec: string): string | null => {
    const cands: string[] = [
      resolve(baseDir, spec),
      resolve(baseDir, `${spec}.ts`),
      resolve(baseDir, `${spec}.tsx`),
      resolve(baseDir, `${spec}.mts`),
      resolve(baseDir, `${spec}.js`),
      resolve(baseDir, `${spec}.jsx`),
      resolve(baseDir, `${spec}.mjs`),
      resolve(baseDir, `${spec}.cjs`),
      resolve(baseDir, `${spec}.json`),
      resolve(baseDir, spec, "index.ts"),
      resolve(baseDir, spec, "index.js"),
    ];
    if (/\.(?:js|jsx|mjs|cjs)$/i.test(spec)) {
      const stem = spec.replace(/\.(?:js|jsx|mjs|cjs)$/i, "");
      cands.push(
        resolve(baseDir, `${stem}.ts`),
        resolve(baseDir, `${stem}.tsx`),
        resolve(baseDir, `${stem}.mts`),
        resolve(baseDir, stem, "index.ts"),
      );
    }
    for (const cand of cands) {
      if (existsSync(cand) && statSync(cand).isFile()) return cand;
    }
    return null;
  };

  const evalFile = (
    js: string,
    filePath: string,
    preExports?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const fileDir = dirname(filePath);
    const exportsObj: Record<string, unknown> = preExports ?? {};
    const modObj: { exports: Record<string, unknown> } = { exports: exportsObj };

    const localRequire = (spec: string): unknown => {
      if (AIR_GAP_BLOCKED_MODULES.has(spec)) {
        const stub = createAirGappedNetworkStub(spec, () => {
          opts.onAirGapBlocked?.();
        });
        // Allow creating an unbound in-memory HTTP server object (zero sockets opened)
        // while keeping .listen(), .request(), .get() strictly air-gap blocked.
        if (spec === "http" || spec === "node:http" || spec === "https" || spec === "node:https") {
          const wrapped = {
            ...stub,
            createServer: () => ({
              listen: (..._args: unknown[]) => {
                opts.onAirGapBlocked?.();
                throw new Error(`SandboxAirGapError: ${spec}.listen blocked`);
              },
              close: () => {},
              on: () => {},
              once: () => {},
            }),
          };
          return { ...wrapped, default: wrapped };
        }
        return stub;
      }
      if (spec === "typescript") return ts;
      if (spec.startsWith("node:")) {
        try {
          return require(spec);
        } catch {
          return makeGenericAutoProxyStub(spec);
        }
      }
      for (const [prefix, mapped] of Object.entries(mergedAliases).sort(
        (a, b) => b[0].length - a[0].length,
      )) {
        if (spec === prefix || (prefix.endsWith("/") && spec.startsWith(prefix))) {
          const rel = spec.slice(prefix.length);
          const found =
            rel.length === 0
              ? resolveRel(dirname(mapped), mapped)
              : resolveRel(mapped, rel);
          if (found) return loadDep(found);
        }
      }
      if (spec.startsWith(".")) {
        const found = resolveRel(fileDir, spec);
        if (found) return loadDep(found);
        return makeGenericAutoProxyStub(spec);
      }
      if (wsReq) {
        try {
          return wsReq(spec);
        } catch {
          // fallback to auto-stub
        }
      }
      try {
        return require(spec);
      } catch {
        return makeGenericAutoProxyStub(spec);
      }
    };

    const runner = vm.runInContext(
      `(function(exports, require, module, __filename, __dirname) {\n${js}\n})`,
      ctx,
      { timeout: 2000 },
    ) as (
      e: Record<string, unknown>,
      r: (s: string) => unknown,
      m: { exports: Record<string, unknown> },
      f: string,
      d: string,
    ) => void;

    runner(exportsObj, localRequire, modObj, filePath, fileDir);
    return modObj.exports;
  };

  const loadDep = (depPath: string): Record<string, unknown> => {
    const abs = resolve(depPath);
    if (loadedCache.has(abs)) return loadedCache.get(abs)!;
    if (extname(abs) === ".json") {
      const parsed = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
      loadedCache.set(abs, parsed);
      return parsed;
    }
    const depSrc = readFileSync(abs, "utf8");
    const tr = ts.transpileModule(rewriteImportMetaForCjs(depSrc, abs), {
      fileName: abs,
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
    const box: Record<string, unknown> = {};
    loadedCache.set(abs, box);
    try {
      const res = evalFile(tr.outputText, abs, box);
      if (res !== box) loadedCache.set(abs, res);
      return res;
    } catch {
      const proxyFallback = new Proxy<Record<string, unknown>>(box, {
        get(target, prop, recv) {
          if (prop === "__esModule") return true;
          if (prop === "then") return undefined;
          const val = Reflect.get(target, prop, recv);
          if (val !== undefined) return val;
          return makeGenericAutoProxyStub(`${abs}.${String(prop)}`);
        },
      });
      loadedCache.set(abs, proxyFallback);
      return proxyFallback;
    }
  };

  try {
    const exportsObj = evalFile(transpiled.outputText, absPath);
    return {
      ok: true,
      exports: exportsObj,
      setFetch: (fn: UnknownFn) => {
        currentFetch = fn;
      },
      getFetch: () => currentFetch,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function makeInjectableClientStub(
  callbackClient: ChaosCallbackClient,
): Record<string, unknown> {
  return new Proxy(callbackClient as unknown as Record<string, unknown>, {
    get(target, prop, recv) {
      if (prop in target) {
        const val = Reflect.get(target, prop, recv);
        return typeof val === "function" ? (val as UnknownFn).bind(target) : val;
      }
      if (typeof prop === "string") {
        if (/^(?:info|warn|error|debug|log)$/i.test(prop)) return () => {};
        return async () => undefined;
      }
      return undefined;
    },
  });
}

function tryInstantiateExportedClass(
  ctorVal: unknown,
  callbackClient: ChaosCallbackClient,
): Record<string, unknown> | null {
  if (typeof ctorVal !== "function") return null;
  const Ctor = ctorVal as new (...args: unknown[]) => Record<string, unknown>;
  const arity = Math.min(Math.max(Ctor.length, 0), 8);
  const args = Array.from({ length: arity }, () =>
    makeInjectableClientStub(callbackClient),
  );
  try {
    const inst = new Ctor(...args);
    // Also attach callback client on common transport client fields if unset
    for (const field of ["client", "mqttClient", "broker", "socket", "transport"]) {
      if (field in inst && (inst[field] === null || inst[field] === undefined)) {
        inst[field] = callbackClient;
      }
    }
    return inst;
  } catch {
    return null;
  }
}

async function witnessUnsettledPromiseHotspot(
  hotspot: HybridHotspot,
  loaded: LoadedSandboxModule,
  hangTimeoutMs: number,
  fixedNowMs: number,
): Promise<
  | { readonly outcome: "confirmed"; readonly evidence: string; readonly chaosMode: ChaosFaultMode; readonly witnessMs: number }
  | { readonly outcome: "refuted"; readonly reason: string; readonly witnessMs: number }
  | { readonly outcome: "inconclusive" }
> {
  const isStreamPattern =
    hotspot.boundary?.includes("on_end") ||
    hotspot.boundary?.includes("on_finish") ||
    hotspot.detail.includes("stream") ||
    hotspot.detail.includes(".on(");

  // Locate callable target in module exports (either standalone fn or class method)
  let invokeTarget: ((arg: unknown) => Promise<unknown>) | null = null;
  const chaosClient = new ChaosCallbackClient("callback_hang_close");

  if (hotspot.owner === "<module>" || hotspot.owner === "") {
    const fn = loaded.exports[hotspot.method];
    if (typeof fn === "function") {
      invokeTarget = async (arg: unknown) =>
        Promise.resolve((fn as UnknownFn)(arg));
    }
  } else {
    const cls = loaded.exports[hotspot.owner];
    const inst = tryInstantiateExportedClass(cls, chaosClient);
    if (inst && typeof inst[hotspot.method] === "function") {
      invokeTarget = async (arg: unknown) =>
        Promise.resolve((inst[hotspot.method] as UnknownFn).call(inst, arg));
    }
  }

  if (!invokeTarget) return { outcome: "inconclusive" };

  const targetFn = invokeTarget;
  if (isStreamPattern) {
    const res = await runBoundedWithVirtualTimers(
      async () => {
        const stream = createAbortingStream();
        const p = targetFn(stream);
        stream.start();
        return await p;
      },
      { hangTimeoutMs, fixedNowMs },
    );
    if (res.status === "hung") {
      return {
        outcome: "confirmed",
        evidence: `Dynamic stream_abort witness hung past ${hangTimeoutMs}ms (${res.elapsedMs}ms) without settling`,
        chaosMode: "stream_abort",
        witnessMs: res.elapsedMs,
      };
    }
    return {
      outcome: "refuted",
      reason: `Dynamic stream_abort witness settled cleanly (${res.status} in ${res.elapsedMs}ms)`,
      witnessMs: res.elapsedMs,
    };
  }

  const res = await runBoundedWithVirtualTimers(
    async () => targetFn("topic/witness"),
    { hangTimeoutMs, fixedNowMs },
  );
  if (res.status === "hung") {
    return {
      outcome: "confirmed",
      evidence: `Dynamic callback_hang witness hung past ${hangTimeoutMs}ms (${res.elapsedMs}ms) on close-without-callback`,
      chaosMode: "callback_hang",
      witnessMs: res.elapsedMs,
    };
  }
  if (chaosClient.invokedMethods.length > 0) {
    return {
      outcome: "refuted",
      reason: `Dynamic callback_hang witness settled cleanly (${res.status} in ${res.elapsedMs}ms)`,
      witnessMs: res.elapsedMs,
    };
  }
  return { outcome: "inconclusive" };
}

async function runZeroWiringDynamicProbesOnModule(
  fileKey: string,
  source: string,
  loaded: LoadedSandboxModule,
  activeModes: ReadonlySet<ChaosFaultMode>,
  hangTimeoutMs: number,
  fixedNowMs: number,
): Promise<readonly HybridFinding[]> {
  const findings: HybridFinding[] = [];
  let seq = 1;

  for (const [exportName, exportVal] of Object.entries(loaded.exports)) {
    if (typeof exportVal !== "function") continue;
    const proto = (exportVal as { prototype?: Record<string, unknown> }).prototype;
    const isClass =
      proto !== undefined &&
      Object.getOwnPropertyNames(proto).some((k) => k !== "constructor");

    if (isClass) {
      const dummyClient = new ChaosCallbackClient("ok");
      const inst = tryInstantiateExportedClass(exportVal, dummyClient);
      if (!inst) continue;

      if (activeModes.has("clone_integrity_probe")) {
        for (const methodName of Object.getOwnPropertyNames(proto)) {
          if (methodName === "constructor") continue;
          if (!/clone|deepCopy|copyValue/i.test(methodName)) continue;
          const m = inst[methodName];
          if (typeof m !== "function") continue;
          const t0 = performance.now();
          const report = probeCloneIntegrity((val) =>
            (m as UnknownFn).call(inst, val),
          );
          if (!report.passed) {
            findings.push({
              id: `DYN-CLONE-${seq++}`,
              stage: "dynamic-only",
              kind: "clone-integrity-corruption",
              severity: "medium",
              file: fileKey,
              owner: exportName,
              method: methodName,
              line: 1,
              chaosMode: "clone_integrity_probe",
              witnessMs: Number((performance.now() - t0).toFixed(2)),
              evidence: report.failures.map((f) => `${f.field}: ${f.detail}`).join("; "),
            });
          }
        }
      }
      continue;
    }

    const fn = exportVal as UnknownFn;

    // 1. Auto clone-integrity probe on exported clone helpers
    if (
      activeModes.has("clone_integrity_probe") &&
      /clone|deepCopy|copyValue/i.test(exportName)
    ) {
      const t0 = performance.now();
      const report = probeCloneIntegrity((val) => fn(val));
      if (!report.passed) {
        findings.push({
          id: `DYN-CLONE-${seq++}`,
          stage: "dynamic-only",
          kind: "clone-integrity-corruption",
          severity: "medium",
          file: fileKey,
          owner: "<module>",
          method: exportName,
          line: 1,
          chaosMode: "clone_integrity_probe",
          witnessMs: Number((performance.now() - t0).toFixed(2)),
          evidence: report.failures.map((f) => `${f.field}: ${f.detail}`).join("; "),
        });
      }
    }

    // 2. Auto empty-string validation probe (differential anti-FP guard!)
    if (
      activeModes.has("empty_string") &&
      /^(?:validate|isValid|check)[A-Z]/i.test(exportName) &&
      fn.length === 1
    ) {
      const t0 = performance.now();
      let rejectsInvalidNonEmpty = false;
      try {
        const probeInvalid = fn("!!!__invalid_probe_value__!!!");
        if (probeInvalid === false) rejectsInvalidNonEmpty = true;
        else if (
          probeInvalid !== null &&
          typeof probeInvalid === "object" &&
          (probeInvalid as Record<string, unknown>).valid === false
        ) {
          rejectsInvalidNonEmpty = true;
        }
      } catch {
        rejectsInvalidNonEmpty = true;
      }
      if (rejectsInvalidNonEmpty) {
        const report = probeEmptyStringValidation((s) => fn(s));
        if (report.silentAcceptanceDetected) {
          findings.push({
            id: `DYN-EMPTY-${seq++}`,
            stage: "dynamic-only",
            kind: "empty-string-validation-bypass",
            severity: "high",
            file: fileKey,
            owner: "<module>",
            method: exportName,
            line: 1,
            chaosMode: "empty_string",
            witnessMs: Number((performance.now() - t0).toFixed(2)),
            evidence:
              "Validator rejects malformed non-empty input but silently accepts empty/whitespace string",
          });
        }
      }
    }

    // 3. Auto stream_abort probe on exported stream-reading functions
    if (
      activeModes.has("stream_abort") &&
      /read|body|stream|parseRequest/i.test(exportName) &&
      source.includes('.on("data"')
    ) {
      const res = await runBoundedWithVirtualTimers(
        async () => {
          const stream = createAbortingStream();
          const p = Promise.resolve(fn(stream));
          stream.start();
          return await p;
        },
        { hangTimeoutMs, fixedNowMs },
      );
      if (res.status === "hung") {
        findings.push({
          id: `DYN-STREAM-${seq++}`,
          stage: "dynamic-only",
          kind: "unsettled-stream-abort-hang",
          severity: "high",
          file: fileKey,
          owner: "<module>",
          method: exportName,
          line: 1,
          chaosMode: "stream_abort",
          witnessMs: res.elapsedMs,
          evidence: `Stream reader hung past ${hangTimeoutMs}ms (${res.elapsedMs}ms) on mid-body abort`,
        });
      }
    }

    // 4. Auto HTTP fetch chaos probe on exported fetch-calling functions
    if (
      (activeModes.has("http_500") ||
        activeModes.has("http_429_retry_after") ||
        activeModes.has("http_401") ||
        activeModes.has("network_throw")) &&
      /\bfetch\s*\(/.test(source) &&
      /fetch|request|load|get|call|send|sync|query/i.test(exportName) &&
      fn.length <= 2
    ) {
      // Check unguarded JSON.parse on empty 200 body (SyntaxError)
      loaded.setFetch(async () => new Response("", { status: 200 }));
      const emptyBodyRes = await runBoundedWithVirtualTimers(
        async () => Promise.resolve(fn("https://probe.example.test/api")),
        { hangTimeoutMs, fixedNowMs },
      );
      if (
        emptyBodyRes.status === "rejected" &&
        emptyBodyRes.error?.includes("SyntaxError")
      ) {
        findings.push({
          id: `DYN-JSON-${seq++}`,
          stage: "dynamic-only",
          kind: "unguarded-empty-json-body",
          severity: "medium",
          file: fileKey,
          owner: "<module>",
          method: exportName,
          line: 1,
          chaosMode: "empty_string",
          witnessMs: emptyBodyRes.elapsedMs,
          evidence: `Empty HTTP 200 body triggered unhandled ${emptyBodyRes.error}`,
        });
      }

      // Check 429 + Retry-After backoff hang
      if (activeModes.has("http_429_retry_after")) {
        loaded.setFetch(async () =>
          buildChaosHttpResponse("http_429_retry_after", { retryAfterSeconds: 2 }),
        );
        const r429 = await runBoundedWithVirtualTimers(
          async () => Promise.resolve(fn("https://probe.example.test/api")),
          { hangTimeoutMs, fixedNowMs },
        );
        if (r429.status === "hung") {
          findings.push({
            id: `DYN-429-${seq++}`,
            stage: "dynamic-only",
            kind: "unbounded-retry-hang",
            severity: "high",
            file: fileKey,
            owner: "<module>",
            method: exportName,
            line: 1,
            chaosMode: "http_429_retry_after",
            witnessMs: r429.elapsedMs,
            evidence: `HTTP 429 Retry-After handler hung past ${hangTimeoutMs}ms`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Reusable zero-manual-wiring 2-stage Hybrid Twin verification orchestrator.
 */
export async function runHybridVerification(
  request: HybridVerificationRequest,
): Promise<HybridAuditReport> {
  const totalT0 = performance.now();
  const fixedNowMs = request.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const hangTimeoutMs = request.hangTimeoutMs ?? 60;
  const astCache = request.astCache ?? new AstMerkleCache();
  const astParsesBefore = astCache.parseCount;

  // =========================================================================
  // Stage 1: Single-Pass AST Merkle Hashing + Static BehaviorIR / Audit / Filter
  // =========================================================================
  const s1T0 = performance.now();
  const { files, absPathByKey } = resolveFileMap(request);
  const merkleRoots: Record<string, string> = {};
  const lineLookup = new Map<string, number>();

  for (const [fileKey, src] of Object.entries(files)) {
    if (!TS_EXT_RE.test(fileKey)) continue;
    const digest = createHash("sha256").update(src, "utf8").digest("hex").slice(0, 16);
    const revKey = `${fileKey}:${digest}`;
    const snap = astCache.getOrParse(revKey, src);
    merkleRoots[fileKey] = computePerTestSliceRoot(snap, []);
    for (const unit of snap.units) {
      lineLookup.set(`${fileKey}:${unit.name}`, unit.startLine);
    }
  }

  let auditReport: BehavioralAuditReport | null = null;
  if (Object.keys(files).length > 0) {
    const auditRes = runBehavioralAudit(
      files,
      request.extractorConfig,
      request.schemaFiles,
    );
    if (auditRes.tag === "Ok") {
      auditReport = auditRes.value;
    }
  }

  const { hotspots, suppressedByStaticFilter } = collectStage1Hotspots(
    files,
    auditReport,
    lineLookup,
  );
  const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

  // =========================================================================
  // Stage 2: Auto-Targeted Dynamic Witness (Zero Manual Per-Repo Adapters!)
  // =========================================================================
  const s2T0 = performance.now();
  const confirmed: HybridFinding[] = [];
  const refutedStaticFps: RefutedStaticFp[] = [...suppressedByStaticFilter];
  const dynamicOnly: HybridFinding[] = [];
  const staticPassThrough: HybridFinding[] = [];
  const mockOnlyByPath = new Map<string, MockOnlySpecReport>();
  const specsWithRealReachability = new Set<string>();
  let airGapBlockedCount = 0;

  const defaultModes = request.chaosModes ?? DEFAULT_CHAOS_VOCABULARY;
  const scheduledModes = request.prodSeededSchedule
    ? request.prodSeededSchedule({ hotspots, defaultModes })
    : defaultModes;
  const activeModeSet = new Set<ChaosFaultMode>(scheduledModes);

  // 2A. Auto-discover specs, detect mock-only specs, and run zero-adapter suite + chaos
  const targetKeys = Object.keys(files).filter((k) => TS_EXT_RE.test(k));
  let specsDiscovered: readonly string[] = [];
  const specByTarget = new Map<string, readonly string[]>();

  if (
    request.workspaceRoot &&
    (request.autoDiscoverSpecs !== false ||
      (request.specPaths && request.specPaths.length > 0))
  ) {
    const disc = autoDiscoverSpecsForTargets(
      request.workspaceRoot,
      targetKeys,
      request.specPaths,
    );
    specsDiscovered = disc.allSpecs;
    for (const [tk, list] of disc.specByTarget.entries()) {
      specByTarget.set(tk, list);
    }
  } else if (request.specPaths && request.specPaths.length > 0) {
    specsDiscovered = request.specPaths.map((p) => resolve(p));
  }

  const checkedSpecs = new Set<string>();
  const shouldScanMockOnly = request.scanMockOnlySpecs !== false;

  const maxDynamicTargets = request.maxDynamicTargets ?? 20;
  let dynamicTargetsRun = 0;

  for (const fileKey of targetKeys) {
    if (dynamicTargetsRun >= maxDynamicTargets) break;
    const matchedSpecs = specByTarget.get(fileKey) ?? [];
    const absTarget = absPathByKey.get(fileKey);
    if (!absTarget) continue;

    for (const sp of matchedSpecs) {
      checkedSpecs.add(sp);
      const specSrc = existsSync(sp) ? readFileSync(sp, "utf8") : "";
      const staticSpecReport = detectMockOnlySpec(sp, specSrc);

      if (staticSpecReport.isMockOnly) {
        if (shouldScanMockOnly && !mockOnlyByPath.has(sp)) {
          mockOnlyByPath.set(sp, staticSpecReport);
        }
        continue;
      }

      const targetSpec: ZeroAdapterTargetSpec = {
        id: fileKey,
        modulePath: absTarget,
        testPath: sp,
        ...(request.workspaceRoot ? { workspaceRoot: request.workspaceRoot } : {}),
        ...(request.pathAliases ? { pathAliases: request.pathAliases } : {}),
      };

      const instRun = await runZeroAdapterSuite(targetSpec, {
        instrument: true,
        overrideModuleSource: files[fileKey],
        fixedNowMs,
        autoFastForwardTimeouts: true,
        testTimeoutMs: hangTimeoutMs,
      });
      airGapBlockedCount += instRun.airGapBlockedCount ?? 0;
      dynamicTargetsRun++;

      const hasPassingTest = instRun.ok && instRun.tests.some((t) => t.passed);
      if (shouldScanMockOnly && hasPassingTest) {
        const dynSpecReport = detectMockOnlySpec(sp, specSrc, {
          suiteRun: instRun,
        });
        if (!dynSpecReport.isMockOnly) {
          specsWithRealReachability.add(sp);
          mockOnlyByPath.delete(sp);
        } else if (!specsWithRealReachability.has(sp) && !mockOnlyByPath.has(sp)) {
          mockOnlyByPath.set(sp, dynSpecReport);
          continue;
        }
      }

      // Run Auto-Chaos over discovered external boundaries (bounded + virtual timers):
      // 1) Skip framework route/plugin registrars (`register`, `use`, `addContentTypeParser`, `get`, `post`, etc.)
      // 2) Honor AbortSignal (`init?.signal`) on `callback_hang` so abort-guarded fetch callers yield 0% FP
      // 3) Deduplicate hang findings by `file:boundary`
      const NON_IO_REGISTRAR_BOUNDARY_RE =
        /\.(?:register|use|addHook|addContentTypeParser|get|post|put|patch|delete|route|all|options|head|decorate|decorateRequest|decorateReply|setErrorHandler)$/i;
      const httpModes = scheduledModes.filter((m) =>
        DEFAULT_BOUNDARY_HTTP_FAULTS.includes(m),
      );
      if (instRun.ok && httpModes.length > 0) {
        const chaosReport = await runAutoChaosMatrix(targetSpec, {
          faultModes: httpModes,
          hangTimeoutMs,
          fixedNowMs,
          overrideModuleSource: files[fileKey],
        });
        for (const cf of chaosReport.findings) {
          if (cf.hung && !NON_IO_REGISTRAR_BOUNDARY_RE.test(cf.boundary)) {
            const hangKey = `${fileKey}:${cf.boundary}:auto-chaos-hang:${cf.faultMode}`;
            if (!dynamicOnly.some((d) => `${d.file}:${d.method}:${d.kind}` === hangKey)) {
              dynamicOnly.push({
                id: `DYN-CHAOS-${dynamicOnly.length + 1}`,
                stage: "dynamic-only",
                kind: `auto-chaos-hang:${cf.faultMode}`,
                severity: "high",
                file: fileKey,
                owner: "<module>",
                method: cf.boundary,
                line: 1,
                chaosMode: cf.faultMode,
                evidence: `Boundary "${cf.boundary}" hung under ${cf.faultMode} in "${cf.testName}" (virtualElapsedMs=${cf.virtualElapsedMs})`,
              });
            }
          }
        }
      }
      if (instRun.ok && activeModeSet.has("callback_hang")) {
        const candidateBoundaries = [
          ...new Set(instRun.tests.flatMap((t) => t.discoveredBoundaries)),
        ].filter((b) => !NON_IO_REGISTRAR_BOUNDARY_RE.test(b));
        for (const boundary of candidateBoundaries) {
          const hangKey = `${fileKey}:${boundary}:auto-chaos-hang:callback_hang`;
          if (dynamicOnly.some((d) => `${d.file}:${d.method}:${d.kind}` === hangKey)) {
            continue;
          }
          const faultedRun = await runZeroAdapterSuite(targetSpec, {
            instrument: false,
            overrideModuleSource: files[fileKey],
            fixedNowMs,
            autoFastForwardTimeouts: true,
            testTimeoutMs: hangTimeoutMs,
            boundaryInterceptor: ({ boundary: bName, callIndex, args }) => {
              if (bName !== boundary || callIndex !== 0) return { handled: false };
              const initArg = args.find(
                (a): a is Record<string, unknown> =>
                  a !== null && typeof a === "object" && "signal" in (a as Record<string, unknown>),
              );
              const sig = initArg?.["signal"] as AbortSignal | undefined;
              return {
                handled: true,
                result: new Promise<never>((_resolve, reject) => {
                  if (sig) {
                    if (sig.aborted) {
                      reject(new DOMException("The operation was aborted.", "AbortError"));
                      return;
                    }
                    sig.addEventListener(
                      "abort",
                      () => reject(new DOMException("The operation was aborted.", "AbortError")),
                      { once: true },
                    );
                  }
                }),
              };
            },
          });
          airGapBlockedCount += faultedRun.airGapBlockedCount ?? 0;
          const hungTest = faultedRun.tests.find((t) =>
            Boolean(t.error?.includes("ZERO_ADAPTER_TEST_TIMEOUT")),
          );
          if (hungTest) {
            dynamicOnly.push({
              id: `DYN-CHAOS-${dynamicOnly.length + 1}`,
              stage: "dynamic-only",
              kind: "auto-chaos-hang:callback_hang",
              severity: "high",
              file: fileKey,
              owner: "<module>",
              method: boundary,
              line: 1,
              chaosMode: "callback_hang",
              evidence: `Boundary "${boundary}" hung under callback_hang in "${hungTest.name}" (virtualElapsedMs=${hungTest.virtualElapsedMs})`,
            });
          }
        }
      }
    }
  }

  // Also scan any remaining discovered specs not paired to a single target for mock-only detection
  if (shouldScanMockOnly) {
    for (const sp of specsDiscovered) {
      if (checkedSpecs.has(sp) || mockOnlyByPath.has(sp)) continue;
      if (!existsSync(sp)) continue;
      const report = detectMockOnlySpec(sp, readFileSync(sp, "utf8"));
      if (report.isMockOnly) {
        mockOnlyByPath.set(sp, report);
      }
    }
  }

  const mockOnlySpecs: MockOnlySpecReport[] = [...mockOnlyByPath.values()];

  // 2B. Load modules in isolated air-gapped sandbox once per file for zero-wiring hotspot verification & probes
  const sandboxCache = new Map<string, LoadedSandboxModule | null>();
  const getLoadedModule = (
    fileKey: string,
    envOverrides?: Readonly<Record<string, string>>,
  ): LoadedSandboxModule | null => {
    if (!envOverrides && sandboxCache.has(fileKey)) return sandboxCache.get(fileKey)!;
    const src = files[fileKey];
    const absPath = absPathByKey.get(fileKey);
    if (!src || !absPath || !TS_EXT_RE.test(fileKey)) {
      if (!envOverrides) sandboxCache.set(fileKey, null);
      return null;
    }
    const loaded = loadModuleInIsolatedSandbox(absPath, src, {
      workspaceRoot: request.workspaceRoot,
      pathAliases: request.pathAliases,
      fixedNowMs,
      ...(envOverrides ? { envOverrides } : {}),
      onAirGapBlocked: () => {
        airGapBlockedCount++;
      },
    });
    const val = loaded.ok ? loaded : null;
    if (!envOverrides) sandboxCache.set(fileKey, val);
    return val;
  };

  // Witness each Stage 1 hotspot
  for (const h of hotspots) {
    // WorldDB bridge delegation for DB/schema hotspots
    if (isWorldDbKind(h.kind, h.source)) {
      if (request.worldDbBridge) {
        const modSrc = files[h.file] ?? "";
        const modPath = absPathByKey.get(h.file) ?? h.file;
        const verdict = await request.worldDbBridge({
          ...(request.workspaceRoot ? { workspaceRoot: request.workspaceRoot } : {}),
          hotspot: h,
          modulePath: modPath,
          moduleSource: modSrc,
          fixedNowMs,
        });
        if (verdict.status === "confirmed") {
          confirmed.push({
            id: h.id,
            stage: "static-confirmed",
            kind: h.kind,
            severity: h.severity,
            file: h.file,
            owner: h.owner,
            method: h.method,
            line: h.line,
            evidence: verdict.evidence,
            witnessMs: verdict.elapsedMs,
          });
          continue;
        }
        if (verdict.status === "refuted") {
          refutedStaticFps.push({
            hotspot: h,
            reason: verdict.evidence,
            refutedBy: "worlddb-bridge",
            witnessMs: verdict.elapsedMs,
          });
          continue;
        }
      }
      staticPassThrough.push({
        id: h.id,
        stage: "static-pass-through",
        kind: h.kind,
        severity: h.severity,
        file: h.file,
        owner: h.owner,
        method: h.method,
        line: h.line,
        evidence: h.detail,
      });
      continue;
    }

    // Dynamic witness for unsettled-callback-promise hotspots
    if (h.kind === "unsettled-callback-promise") {
      const loaded = getLoadedModule(h.file);
      if (loaded) {
        const res = await witnessUnsettledPromiseHotspot(
          h,
          loaded,
          hangTimeoutMs,
          fixedNowMs,
        );
        if (res.outcome === "confirmed") {
          confirmed.push({
            id: h.id,
            stage: "static-confirmed",
            kind: h.kind,
            severity: h.severity,
            file: h.file,
            owner: h.owner,
            method: h.method,
            line: h.line,
            evidence: res.evidence,
            chaosMode: res.chaosMode,
            witnessMs: res.witnessMs,
          });
          continue;
        }
        if (res.outcome === "refuted") {
          refutedStaticFps.push({
            hotspot: h,
            reason: res.reason,
            refutedBy: "dynamic-witness",
            witnessMs: res.witnessMs,
          });
          continue;
        }
      }
    }

    // Remaining static hotspots not dynamically witnessed pass through transparently
    staticPassThrough.push({
      id: h.id,
      stage: "static-pass-through",
      kind: h.kind,
      severity: h.severity,
      file: h.file,
      owner: h.owner,
      method: h.method,
      line: h.line,
      evidence: h.detail,
    });
  }

  // 2C. Zero-wiring dynamic-only probes (clone integrity, empty-string bypass, stream abort, empty JSON,
  //     plus Declarative Route, Env-Toggle & Injectable-Class auto-probes!)
  const probedFiles = new Set<string>();
  const dynamicDedup = new Set<string>(
    dynamicOnly.map((f) => `${f.file}:${f.owner}:${f.method}:${f.kind}`),
  );
  for (const fileKey of targetKeys.slice(0, maxDynamicTargets)) {
    if (probedFiles.has(fileKey)) continue;
    probedFiles.add(fileKey);
    const src = files[fileKey];
    if (!src) continue;
    const loaded = getLoadedModule(fileKey);
    if (loaded) {
      const probeFindings = await runZeroWiringDynamicProbesOnModule(
        fileKey,
        src,
        loaded,
        activeModeSet,
        hangTimeoutMs,
        fixedNowMs,
      );
      for (const pf of probeFindings) {
        const key = `${pf.file}:${pf.owner}:${pf.method}:${pf.kind}`;
        const alreadyConfirmed = confirmed.some(
          (c) => c.file === pf.file && c.method === pf.method && c.chaosMode === pf.chaosMode,
        );
        if (!alreadyConfirmed && !dynamicDedup.has(key)) {
          dynamicDedup.add(key);
          dynamicOnly.push(pf);
        }
      }
    }

    // Run declarative env-toggle, HTTP route/stream, and injectable-class differential probes
    const manifest = extractDeclarativeFixtures(src, fileKey);
    if (
      manifest.envFlags.length > 0 ||
      manifest.httpRoutes.length > 0 ||
      manifest.injectableClasses.length > 0 ||
      manifest.urlParsers.length > 0
    ) {
      const declFindings = await runDeclarativeAutoProbes(
        manifest,
        (envOverrides) => getLoadedModule(fileKey, envOverrides),
        { fixedNowMs, hangTimeoutMs, activeModes: activeModeSet },
      );
      for (const df of declFindings) {
        const key = `${df.file}:${df.owner}:${df.method}:${df.kind}`;
        const alreadyConfirmed = confirmed.some(
          (c) => c.file === df.file && c.method === df.method && c.kind === df.kind,
        );
        if (!alreadyConfirmed && !dynamicDedup.has(key)) {
          dynamicDedup.add(key);
          dynamicOnly.push({
            id: df.id,
            stage: "dynamic-only",
            kind: df.kind,
            severity: df.severity,
            file: df.file,
            owner: df.owner,
            method: df.method,
            line: df.line,
            chaosMode: df.chaosMode,
            evidence: df.evidence,
            witnessMs: df.witnessMs,
          });
        }
      }
    }
  }

  const stage2Ms = Number((performance.now() - s2T0).toFixed(2));
  const totalMs = Number((performance.now() - totalT0).toFixed(2));

  return {
    mode: "hybrid",
    confirmed,
    refutedStaticFps,
    dynamicOnly,
    staticPassThrough,
    mockOnlySpecs,
    merkleRoots,
    astParseCount: astCache.parseCount - astParsesBefore,
    airGapBlockedCount,
    stage1HotspotCount: hotspots.length,
    specsDiscovered,
    stage1Ms,
    stage2Ms,
    totalMs,
  };
}

/**
 * Dynamic verification entrypoint for MCP `twin_verify_dynamic`.
 * Supports Merkle slicing reuse via `baseRevisionSnapshot`, 5-channel behavioral diffing,
 * Auto-Chaos fault matrix execution, and automatic mock-only spec detection.
 */
export async function runDynamicTwinVerify(
  request: DynamicTwinVerifyRequest,
): Promise<DynamicTwinVerifyReport> {
  const t0 = performance.now();
  const fixedNowMs = request.fixedNowMs ?? DEFAULT_FIXED_NOW_MS;
  const hangTimeoutMs = request.hangTimeoutMs ?? 80;
  const astCache = request.astCache ?? new AstMerkleCache();
  const astParsesBefore = astCache.parseCount;

  const { files, absPathByKey } = resolveFileMap(request);
  const targetKeys = Object.keys(files).filter((k) => TS_EXT_RE.test(k));

  const merkleRoots: Record<string, string> = {};
  const reusedTargets: string[] = [];
  const executedTargets: string[] = [];
  const baseSnap = request.baseRevisionSnapshot;

  for (const fk of targetKeys) {
    const src = files[fk]!;
    const digest = createHash("sha256").update(src, "utf8").digest("hex").slice(0, 16);
    const revKey = `${fk}:${digest}`;
    const snap = astCache.getOrParse(revKey, src);
    const root = computePerTestSliceRoot(snap, []);
    merkleRoots[fk] = root;

    const baseEntry = baseSnap?.[fk];
    if (baseEntry !== undefined) {
      // Accept either a prior Merkle root digest OR prior source text in baseRevisionSnapshot
      if (baseEntry === root) {
        reusedTargets.push(fk);
        continue;
      }
      const baseDigest = createHash("sha256").update(baseEntry, "utf8").digest("hex").slice(0, 16);
      const baseAst = astCache.getOrParse(`${fk}:base:${baseDigest}`, baseEntry);
      const baseRoot = computePerTestSliceRoot(baseAst, []);
      if (baseRoot === root) {
        reusedTargets.push(fk);
        continue;
      }
    }
    executedTargets.push(fk);
  }

  const rootDir = request.workspaceRoot ?? process.cwd();
  const disc = autoDiscoverSpecsForTargets(rootDir, targetKeys, request.specPaths);
  const suiteResults: DynamicTwinVerifyReport["suiteResults"][number][] = [];
  const behavioralDiffs: DynamicTwinBehavioralDiff[] = [];
  const chaosFindings: AutoChaosFinding[] = [];
  const mockOnlyByPath = new Map<string, MockOnlySpecReport>();
  const specsWithRealReachability = new Set<string>();
  const checkedSpecs = new Set<string>();

  for (const fk of executedTargets) {
    const absTarget = absPathByKey.get(fk);
    if (!absTarget) continue;
    const matchedSpecs = disc.specByTarget.get(fk) ?? [];

    for (const sp of matchedSpecs) {
      checkedSpecs.add(sp);
      const specSrc = existsSync(sp) ? readFileSync(sp, "utf8") : "";
      const staticMock = detectMockOnlySpec(sp, specSrc);
      if (staticMock.isMockOnly && !mockOnlyByPath.has(sp)) {
        mockOnlyByPath.set(sp, staticMock);
      }

      const targetSpec: ZeroAdapterTargetSpec = {
        id: fk,
        modulePath: absTarget,
        testPath: sp,
        ...(request.workspaceRoot ? { workspaceRoot: request.workspaceRoot } : {}),
        ...(request.pathAliases ? { pathAliases: request.pathAliases } : {}),
      };

      const afterRun: ZeroAdapterSuiteRun = await runZeroAdapterSuite(targetSpec, {
        instrument: true,
        overrideModuleSource: files[fk],
        fixedNowMs,
        autoFastForwardTimeouts: true,
        testTimeoutMs: hangTimeoutMs,
      });

      const hasPassingTest = afterRun.ok && afterRun.tests.some((t) => t.passed);
      if (!staticMock.isMockOnly && hasPassingTest) {
        const dynMock = detectMockOnlySpec(sp, specSrc, { suiteRun: afterRun });
        if (!dynMock.isMockOnly) {
          specsWithRealReachability.add(sp);
          mockOnlyByPath.delete(sp);
        } else if (!specsWithRealReachability.has(sp) && !mockOnlyByPath.has(sp)) {
          mockOnlyByPath.set(sp, dynMock);
        }
      }

      suiteResults.push({
        targetPath: fk,
        specPath: sp,
        ok: afterRun.ok,
        allPassed: afterRun.allPassed,
        ...(afterRun.compileError ? { compileError: afterRun.compileError } : {}),
        tests: afterRun.tests.map((tr) => ({
          name: tr.name,
          passed: tr.passed,
          ...(tr.error ? { error: tr.error } : {}),
          fingerprint: tr.fingerprint,
          virtualElapsedMs: tr.virtualElapsedMs,
        })),
      });

      // 5-channel behavioral diff against baseRevisionSnapshot source when provided
      const baseSource = baseSnap?.[fk];
      if (baseSource && baseSource !== merkleRoots[fk] && afterRun.ok) {
        const beforeRun = await runZeroAdapterSuite(targetSpec, {
          instrument: false,
          overrideModuleSource: baseSource,
          fixedNowMs,
          autoFastForwardTimeouts: true,
          testTimeoutMs: hangTimeoutMs,
        });
        if (beforeRun.ok) {
          for (const afterTest of afterRun.tests) {
            const beforeTest = beforeRun.tests.find((x) => x.name === afterTest.name);
            if (!beforeTest) continue;
            const changedChannels = diffZeroAdapterTraces(beforeTest, afterTest);
            if (changedChannels.length > 0) {
              behavioralDiffs.push({
                targetPath: fk,
                specPath: sp,
                testName: afterTest.name,
                changedChannels,
              });
            }
          }
        }
      }

      // Optional Auto-Chaos fault matrix
      if (request.chaosModes && request.chaosModes.length > 0 && afterRun.ok) {
        const chaosReport = await runAutoChaosMatrix(targetSpec, {
          faultModes: request.chaosModes,
          hangTimeoutMs,
          fixedNowMs,
          overrideModuleSource: files[fk],
        });
        for (const f of chaosReport.findings) {
          chaosFindings.push(f);
        }
      }
    }
  }

  for (const sp of disc.allSpecs) {
    if (checkedSpecs.has(sp) || mockOnlyByPath.has(sp)) continue;
    if (!existsSync(sp)) continue;
    const rep = detectMockOnlySpec(sp, readFileSync(sp, "utf8"));
    if (rep.isMockOnly) mockOnlyByPath.set(sp, rep);
  }

  return {
    merkleRoots,
    reusedTargets,
    executedTargets,
    astParseCount: astCache.parseCount - astParsesBefore,
    suiteResults,
    behavioralDiffs,
    chaosFindings,
    mockOnlySpecs: [...mockOnlyByPath.values()],
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}
