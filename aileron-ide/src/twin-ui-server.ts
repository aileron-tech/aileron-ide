// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Zero-CDN Local Interactive Aileron Twin Studio Server & UI (Track 12C).
 *
 * Self-contained local HTTP server bound strictly to loopback (127.0.0.1) serving:
 *   GET  /             -> Zero-CDN inline HTML/CSS/JS interactive 3-panel Twin Studio UI:
 *                          1) Impact, Merkle Slice & Mock-Only Radar
 *                          2) 5-Channel Behavior Diff (before vs after)
 *                          3) Counterfactual Chaos & Virtual-Time Pool Timeline (live SVG)
 *   GET  /api/health   -> Local runtime status, warm Merkle cache stats, optional daemon info
 *   POST /api/audit    -> Hybrid Stage 1 + Stage 2 audit (JSON or NDJSON stream)
 *   POST /api/diff     -> Static + Dynamic 5-channel behavioral diff with warm AstMerkleCache
 *   POST /api/what-if  -> Live <20ms prod-seeded FaultSchedule + Virtual-Time Pool Overload
 *                         simulation with real discrete-event timeline points for SVG chart
 *
 * Strictly 100% local, zero external CDN/network links, zero MCP, ASCII-only,
 * zero TypeScript `any`, zero proprietary or benchmark repository identifiers. */

import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { AstMerkleCache } from "./ast-merkle-cache.ts";
import {
  DEFAULT_CHAOS_VOCABULARY,
  type ChaosFaultMode,
} from "./auto-chaos-engine.ts";
import { extractAutoWorkspaceState0 } from "./auto-port-binder.ts";
import {
  runBehavioralDiff,
  type BehavioralDiffReport,
} from "./behavior-engine.ts";
import {
  runDynamicTwinVerify,
  runHybridVerification,
  type DynamicTwinVerifyReport,
  type HybridAuditReport,
} from "./hybrid-twin-engine.ts";
import {
  computeStateDelta,
  tSum,
  tUnit,
  type ConformanceReport,
  type DriftSignal,
  type ObservedTwinSkeleton,
  type StateDelta,
  type TelemetrySpan,
  type VerificationScenario,
} from "./behavior-ir-v2/index.ts";
import {
  buildImagineCupDemoBundle,
  buildSerializedState0FromSpans,
  checkSerializedStateDrift,
  formatPortTraceCard,
  materializeFormalState,
  parseTelemetrySpans,
  validateTsFileAgainstDelta,
  type ImagineCupDemoBundle,
  type SerializedFormalState,
} from "./v2-state-serializer.ts";
import {
  simulateVirtualPoolOverload,
  synthesizeProdSeededSchedule,
  VirtualPoolError,
  type AnonymizedProdProfile,
  type PoolOverloadConfig,
  type PoolOverloadReport,
  type PoolTransientFailureMode,
  type ProdSeededFaultSchedule,
  type VirtualPoolTaskContext,
} from "./prod-seeded-chaos.ts";
import {
  designWorkspaceStateDeltaSafe,
  loadActiveDeltaContract,
  type WorkspaceDesignContract,
} from "./workspace-delta-designer.ts";
import {
  createWorkspaceSnapshotCache,
  evaluateFileAgainstWorkspaceInvariants,
  initWorkspaceState,
  loadWorkspaceInvariants,
  workspaceAileronPaths,
  type WorkspaceSnapshotCache,
  type WorkspaceViolation,
} from "./workspace-state-store.ts";

export interface TwinUiServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly workspaceRoot?: string;
  readonly daemonBaseUrl?: string;
  readonly astCache?: AstMerkleCache;
  readonly maxBodyBytes?: number;
  readonly title?: string;
  readonly webDistDir?: string;
}

export interface TwinUiServerHandle {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly astCache: AstMerkleCache;
  close(): Promise<void>;
}

export type WhatIfWorkerPattern =
  | "tight_retry_storm"
  | "connection_leak"
  | "reentrant_deadlock"
  | "resilient_backoff";

export interface WhatIfTimelinePoint {
  readonly tMs: number;
  readonly activeConnections: number;
  readonly queuedWaiters: number;
  readonly cumulativeAttempts: number;
  readonly cumulativeErrors: number;
}

export interface WhatIfApiRequest {
  readonly errorRate?: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  readonly p99Ms?: number;
  readonly poolMaxConnections?: number;
  readonly poolMaxPending?: number;
  readonly timeoutMs?: number;
  readonly burstConcurrency?: number;
  readonly transientFailureMode?: PoolTransientFailureMode;
  readonly workerPattern?: WhatIfWorkerPattern;
  readonly probeBudgetK?: number;
  readonly seed?: number;
}

export interface WhatIfApiResponse {
  readonly ok: true;
  readonly workerPattern: WhatIfWorkerPattern;
  readonly profile: AnonymizedProdProfile;
  readonly schedule: ProdSeededFaultSchedule;
  readonly poolReport: PoolOverloadReport;
  readonly timeline: readonly WhatIfTimelinePoint[];
  readonly elapsedMs: number;
}

export interface AuditApiRequest {
  readonly workspaceRoot?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly targetPaths?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly scanMockOnlySpecs?: boolean;
  readonly autoDiscoverSpecs?: boolean;
  readonly stream?: boolean;
}

export interface DiffApiRequest {
  readonly workspaceRoot?: string;
  readonly filesBefore?: Readonly<Record<string, string>>;
  readonly filesAfter?: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly targetPaths?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly baseRevisionSnapshot?: Readonly<Record<string, string>>;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly maxScenarios?: number;
}

export interface DiffApiResponse {
  readonly ok: true;
  readonly staticDiff?: BehavioralDiffReport;
  readonly dynamicDiff?: DynamicTwinVerifyReport;
  readonly merkleCacheSize: number;
  readonly elapsedMs: number;
}

export interface V2DemoApiResponse {
  readonly ok: true;
  readonly demo: ImagineCupDemoBundle;
  readonly portTraceCard: string;
  readonly elapsedMs: number;
}

export interface V2BootstrapApiResponse {
  readonly ok: true;
  readonly skeleton: ObservedTwinSkeleton;
  readonly state: SerializedFormalState;
  readonly elapsedMs: number;
}

export interface V2DeltaApiResponse {
  readonly ok: true;
  readonly delta: StateDelta;
  readonly portTraceCard: string;
  readonly elapsedMs: number;
}

export interface V2ValidateApiResponse {
  readonly ok: true;
  readonly conformance: ConformanceReport;
  readonly portTraceCard: string;
  readonly elapsedMs: number;
}

export interface V2DriftApiResponse {
  readonly ok: true;
  readonly driftSignals: readonly DriftSignal[];
  readonly driftCount: number;
  readonly promotedState?: SerializedFormalState;
  readonly elapsedMs: number;
}

export interface WorkspacePresetTask {
  readonly id: string;
  readonly label: string;
  readonly task: string;
  readonly targetFiles?: readonly string[];
}

export interface WorkspacePresetItem {
  readonly id: string;
  readonly label: string;
  readonly rootDir: string;
  readonly description: string;
  readonly sampleTasks: readonly WorkspacePresetTask[];
}

export interface WorkspacePresetsApiResponse {
  readonly ok: true;
  readonly defaultRootDir: string;
  readonly presets: readonly WorkspacePresetItem[];
}

export interface WorkspaceDiscoveredPortSummary {
  readonly portId: string;
  readonly kind: string;
  readonly category: string;
  readonly source: string;
  readonly receiver: string;
  readonly operations: readonly string[];
  readonly filePath: string;
  readonly line: number;
}

export interface WorkspaceInspectApiResponse {
  readonly ok: true;
  readonly rootDir: string;
  readonly initialized: boolean;
  readonly persisted: boolean;
  readonly stateVersion: string;
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly portsByKind: Readonly<Record<string, number>>;
  readonly ports: readonly WorkspaceDiscoveredPortSummary[];
  readonly entitiesCount: number;
  readonly channelEdgeCount: number;
  readonly invariantsCount: number;
  readonly sampleFiles: readonly string[];
  readonly activeDelta: WorkspaceDesignContract | null;
  readonly durationMs: number;
}

export interface WorkspaceDesignApiResponse extends WorkspaceDesignContract {
  readonly ok: true;
  readonly rootDir: string;
  readonly persisted: boolean;
  readonly contract: WorkspaceDesignContract;
  readonly durationMs: number;
}

export interface WorkspaceCheckApiResponse {
  readonly ok: true;
  readonly passed: boolean;
  readonly rootDir: string;
  readonly filePath: string;
  readonly stateVersion: string;
  readonly activeDeltaId?: string | null;
  readonly cacheHit: boolean;
  readonly observedPorts: readonly string[];
  readonly sequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly rulesEvaluated: number;
  readonly violations: readonly WorkspaceViolation[];
  readonly durationMs: number;
}

const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const VALID_CHAOS_MODE_SET = new Set<string>(DEFAULT_CHAOS_VOCABULARY);
const VALID_FAILURE_MODES = new Set<PoolTransientFailureMode>([
  "429",
  "503",
  "timeout",
  "pool_reset",
]);
const VALID_WORKER_PATTERNS = new Set<WhatIfWorkerPattern>([
  "tight_retry_storm",
  "connection_leak",
  "reentrant_deadlock",
  "resilient_backoff",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asStringRecord(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

function asChaosModes(value: unknown): readonly ChaosFaultMode[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const modes = value.filter(
    (item): item is ChaosFaultMode => typeof item === "string" && VALID_CHAOS_MODE_SET.has(item),
  );
  return modes.length > 0 ? modes : undefined;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let overflowed = false;

    const finish = (
      outcome:
        | { readonly ok: true; readonly data: Record<string, unknown> }
        | { readonly ok: false; readonly status: number; readonly error: string },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        finish({ ok: false, status: 413, error: `Request body exceeds ${maxBytes} bytes` });
        return;
      }
      chunks.push(buf);
    });

    req.on("aborted", () => {
      finish({ ok: false, status: 400, error: "Request body aborted before completion" });
    });

    req.on("error", (err: Error) => {
      finish({ ok: false, status: 400, error: `Request stream error: ${err.message}` });
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks, total).toString("utf8").trim();
      if (raw.length === 0) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) {
          finish({ ok: false, status: 400, error: "JSON body must be an object" });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
  });
}

/**
 * Executes a live <20ms counterfactual prod-seeded schedule synthesis + virtual-time
 * pool overload simulation, collecting real discrete-event timeline samples for SVG rendering.
 */
export async function executeWhatIfSimulation(
  input: WhatIfApiRequest,
): Promise<WhatIfApiResponse> {
  const t0 = performance.now();
  const errorRate = clampNumber(input.errorRate, 0.3, 0, 0.9);
  const p99Ms = Math.round(clampNumber(input.p99Ms, 650, 20, 10_000));
  const p95Ms = Math.round(clampNumber(input.p95Ms, Math.min(p99Ms, Math.round(p99Ms * 0.55)), 10, p99Ms));
  const p50Ms = Math.round(clampNumber(input.p50Ms, Math.min(p95Ms, Math.round(p95Ms * 0.45)), 5, p95Ms));
  const poolMaxConnections = Math.round(clampNumber(input.poolMaxConnections, 4, 1, 64));
  const poolMaxPending = Math.round(
    clampNumber(input.poolMaxPending, Math.max(poolMaxConnections * 4, 16), 1, 256),
  );
  const timeoutMs = Math.round(clampNumber(input.timeoutMs, 500, 50, 15_000));
  const burstConcurrency = Math.round(clampNumber(input.burstConcurrency, 20, 2, 64));
  const probeBudgetK = Math.round(clampNumber(input.probeBudgetK, 5, 1, 9));
  const seed = Math.round(clampNumber(input.seed, 42, 1, 999_999));

  const failureMode: PoolTransientFailureMode =
    input.transientFailureMode && VALID_FAILURE_MODES.has(input.transientFailureMode)
      ? input.transientFailureMode
      : "429";
  const workerPattern: WhatIfWorkerPattern =
    input.workerPattern && VALID_WORKER_PATTERNS.has(input.workerPattern)
      ? input.workerPattern
      : "tight_retry_storm";

  const profile: AnonymizedProdProfile = {
    version: "prod-chaos-profile-v1",
    statusCodeRates: {
      "429": failureMode === "429" ? errorRate : Number((errorRate * 0.25).toFixed(4)),
      "503": failureMode === "503" ? errorRate : Number((errorRate * 0.2).toFixed(4)),
      callback_hang: failureMode === "timeout" ? errorRate : Number((errorRate * 0.15).toFixed(4)),
      network_error: failureMode === "pool_reset" ? errorRate : Number((errorRate * 0.15).toFixed(4)),
      stream_abort: Number((errorRate * 0.25).toFixed(4)),
      "401": 0.002,
      "404": 0.004,
    },
    latencyCurveMs: {
      p50: p50Ms,
      p95: p95Ms,
      p99: p99Ms,
      max: Math.round(p99Ms * 1.25),
    },
    defaultTimeoutMs: timeoutMs,
    pool: {
      maxConnections: poolMaxConnections,
      maxPending: poolMaxPending,
      acquireP50Ms: Math.round(p50Ms * 0.6),
      acquireP95Ms: Math.round(p95Ms * 0.7),
      acquireP99Ms: p99Ms,
      statementP95Ms: p95Ms,
      statementP99Ms: p99Ms,
      acquireTimeoutMs: timeoutMs,
    },
  };

  const schedule = synthesizeProdSeededSchedule(profile, {
    probeBudgetK,
    candidateModes: DEFAULT_CHAOS_VOCABULARY,
    seed,
  });

  const poolConfig: PoolOverloadConfig = {
    maxConnections: poolMaxConnections,
    maxPending: poolMaxPending,
    acquireTimeoutMs: timeoutMs,
    serviceTimeP50Ms: p50Ms,
    serviceTimeP95Ms: p95Ms,
    serviceTimeP99Ms: p99Ms,
    transientFailureRate: errorRate,
    transientFailureMode: failureMode,
    burstConcurrency,
    arrivalSpacingMs: workerPattern === "resilient_backoff" ? 5 : 0,
    maxVirtualTimeMs: Math.max(30_000, timeoutMs * 20),
    seed,
  };

  let trackedActive = 0;
  let trackedQueued = 0;
  let trackedAttempts = 0;
  let trackedErrors = 0;
  const timelineRaw: WhatIfTimelinePoint[] = [
    { tMs: 0, activeConnections: 0, queuedWaiters: 0, cumulativeAttempts: 0, cumulativeErrors: 0 },
  ];

  const samplePoint = (clockNowMs: number, startEpochMs: number): void => {
    const tMs = Math.max(0, clockNowMs - startEpochMs);
    const point: WhatIfTimelinePoint = {
      tMs,
      activeConnections: trackedActive,
      queuedWaiters: trackedQueued,
      cumulativeAttempts: trackedAttempts,
      cumulativeErrors: trackedErrors,
    };
    const prev = timelineRaw[timelineRaw.length - 1];
    if (prev && prev.tMs === tMs) {
      timelineRaw[timelineRaw.length - 1] = point;
    } else if (timelineRaw.length < 180) {
      timelineRaw.push(point);
    }
  };

  let startEpochMs: number | null = null;

  const acquireTracked = async (
    ctx: VirtualPoolTaskContext,
    label: string,
  ): Promise<Awaited<ReturnType<typeof ctx.acquireConnection>>> => {
    if (startEpochMs === null) startEpochMs = ctx.clock.now();
    trackedAttempts++;
    trackedQueued++;
    samplePoint(ctx.clock.now(), startEpochMs);
    try {
      const lease = await ctx.acquireConnection(label);
      trackedQueued = Math.max(0, trackedQueued - 1);
      trackedActive++;
      samplePoint(ctx.clock.now(), startEpochMs);
      const origRelease = lease.release.bind(lease);
      let trackedReleased = false;
      return {
        ...lease,
        release: (): void => {
          if (!trackedReleased) {
            trackedReleased = true;
            trackedActive = Math.max(0, trackedActive - 1);
            origRelease();
            samplePoint(ctx.clock.now(), startEpochMs ?? ctx.clock.now());
          }
        },
      };
    } catch (err: unknown) {
      trackedQueued = Math.max(0, trackedQueued - 1);
      trackedErrors++;
      samplePoint(ctx.clock.now(), startEpochMs);
      throw err;
    }
  };

  const worker = async (ctx: VirtualPoolTaskContext): Promise<string> => {
    if (startEpochMs === null) startEpochMs = ctx.clock.now();
    if (workerPattern === "reentrant_deadlock") {
      const outer = await acquireTracked(ctx, "outer_tx");
      try {
        await outer.executeWork(Math.max(20, Math.round(p50Ms * 0.6)));
        const inner = await acquireTracked(ctx, "nested_audit");
        try {
          await inner.executeWork(15);
        } finally {
          inner.release();
        }
        return "ok";
      } catch (err: unknown) {
        trackedErrors++;
        samplePoint(ctx.clock.now(), startEpochMs);
        throw err;
      } finally {
        outer.release();
      }
    }

    if (workerPattern === "connection_leak") {
      const lease = await acquireTracked(ctx, "leaky_query");
      try {
        await lease.executeWork();
      } catch (err: unknown) {
        trackedErrors++;
        samplePoint(ctx.clock.now(), startEpochMs);
        // Intentional buggy pattern: forgets lease.release() on error!
        throw err;
      }
      lease.release();
      return "ok";
    }

    if (workerPattern === "resilient_backoff") {
      for (let attempt = 0; attempt < 2; attempt++) {
        let lease: Awaited<ReturnType<typeof ctx.acquireConnection>> | null = null;
        try {
          lease = await acquireTracked(ctx, "resilient_op");
          await lease.executeWork();
          return "ok";
        } catch (err: unknown) {
          trackedErrors++;
          samplePoint(ctx.clock.now(), startEpochMs);
          if (
            err instanceof VirtualPoolError &&
            (err.code === "POOL_ACQUIRE_TIMEOUT" || err.code === "POOL_EXHAUSTED_OVERFLOW")
          ) {
            throw err;
          }
          if (attempt === 1) throw err;
          ctx.recordLogicalRetry();
          const waitMs =
            err instanceof VirtualPoolError && err.retryAfterSeconds
              ? err.retryAfterSeconds * 1000
              : Math.min(2000, Math.max(250, p95Ms));
          await ctx.sleep(waitMs + Math.round(ctx.nextRandom() * 200));
        } finally {
          lease?.release();
        }
      }
      throw new Error("exhausted");
    }

    // Default: tight_retry_storm (immediate zero-backoff retries even on pool exhaustion)
    for (let attempt = 0; attempt < 5; attempt++) {
      let lease: Awaited<ReturnType<typeof ctx.acquireConnection>> | null = null;
      try {
        lease = await acquireTracked(ctx, "storm_op");
        await lease.executeWork();
        return "ok";
      } catch (err: unknown) {
        trackedErrors++;
        samplePoint(ctx.clock.now(), startEpochMs);
        if (attempt === 4) throw err;
        ctx.recordLogicalRetry();
      } finally {
        lease?.release();
      }
    }
    throw new Error("storm_exhausted");
  };

  const poolReport = await simulateVirtualPoolOverload(poolConfig, worker);
  const elapsedMs = Number((performance.now() - t0).toFixed(2));

  return {
    ok: true,
    workerPattern,
    profile,
    schedule,
    poolReport,
    timeline: timelineRaw,
    elapsedMs,
  };
}

/**
 * Renders the self-contained Zero-CDN interactive Aileron Twin Studio HTML document.
 * Guaranteed 0 external HTTP/HTTPS links, 100% inline CSS + vanilla JS + inline SVG.
 */
export function renderTwinStudioHtml(
  options: { readonly workspaceRoot?: string; readonly title?: string } = {},
): string {
  const title = escapeHtmlText(options.title ?? "Aileron Twin Studio");
  const wsLabel = escapeHtmlText(options.workspaceRoot ?? "in-memory-workspace");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    "<style>",
    ":root{--bg:#0b0f14;--panel:#121821;--panel2:#171f2b;--border:#263244;--text:#e6edf3;--muted:#8b9bb0;--accent:#38bdf8;--ok:#22c55e;--warn:#f59e0b;--err:#ef4444;--mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;}",
    "*{box-sizing:border-box;}",
    "body{margin:0;background:var(--bg);color:var(--text);font-family:var(--mono);font-size:12px;line-height:1.45;}",
    "header{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--border);background:var(--panel);}",
    ".brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:14px;letter-spacing:0.02em;}",
    ".dot{width:9px;height:9px;border-radius:50%;background:var(--ok);box-shadow:0 0 8px var(--ok);}",
    ".meta-row{display:flex;gap:10px;align-items:center;color:var(--muted);font-size:11px;}",
    ".pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);background:var(--panel2);font-size:11px;}",
    ".pill.ok{border-color:#166534;color:#86efac;background:#052e16;}",
    ".pill.err{border-color:#991b1b;color:#fca5a5;background:#450a0a;}",
    ".pill.warn{border-color:#92400e;color:#fde68a;background:#451a03;}",
    ".pill.drift{border-color:#7c3aed;color:#ddd6fe;background:#2e1065;animation:pulseDrift 1.6s infinite;}",
    ".pill.inv{border-color:#0f766e;color:#99f6e4;background:#042f2e;}",
    "@keyframes pulseDrift{0%,100%{box-shadow:0 0 0 0 rgba(139,92,246,0.55);}50%{box-shadow:0 0 0 5px rgba(139,92,246,0);}}",
    ".mode-tabs{display:inline-flex;gap:4px;background:#090d12;padding:3px;border:1px solid var(--border);border-radius:7px;}",
    ".mode-tab{background:transparent;color:var(--muted);border:1px solid transparent;padding:4px 10px;border-radius:5px;font-size:11px;}",
    ".mode-tab.active{background:#0284c7;color:#fff;border-color:#0369a1;}",
    ".hidden{display:none !important;}",
    "main.v2-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:12px;max-width:1680px;margin:0 auto;}",
    "@media(max-width:1180px){main.v2-grid{grid-template-columns:1fr;}}",
    ".v2-banner{max-width:1680px;margin:12px auto 0;padding:10px 14px;background:var(--panel);border:1px solid var(--border);border-radius:8px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;}",
    ".preset-row{display:flex;flex-wrap:wrap;gap:6px;}",
    ".swimlane{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:8px;background:#090d12;border:1px solid var(--border);border-radius:6px;}",
    ".step-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:5px;border:1px solid #1d4ed8;background:#0f172a;color:#bae6fd;font-size:11px;}",
    ".step-chip.forbidden{border-color:#991b1b;background:#450a0a;color:#fecaca;}",
    ".fail-card.delta_mismatch{border-left:3px solid #f59e0b;}",
    ".fail-card.invariant_regression{border-left:3px solid #ef4444;}",
    ".fail-card.runtime_violation{border-left:3px solid #a855f7;}",
    ".inline-form{display:flex;gap:6px;align-items:center;}",
    ".inline-form input[type=text]{flex:1;background:#090d12;color:var(--text);border:1px solid var(--border);border-radius:5px;padding:5px 7px;font-family:var(--mono);font-size:11px;}",
    "main{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;padding:12px;max-width:1680px;margin:0 auto;}",
    "@media(max-width:1180px){main{grid-template-columns:1fr;}}",
    "section.panel{background:var(--panel);border:1px solid var(--border);border-radius:8px;display:flex;flex-direction:column;min-height:640px;overflow:hidden;}",
    ".panel-hd{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--border);background:var(--panel2);}",
    ".panel-hd h2{margin:0;font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent);}",
    ".panel-bd{padding:12px;display:flex;flex-direction:column;gap:10px;flex:1;overflow:auto;}",
    "button{background:#0284c7;color:#fff;border:1px solid #0369a1;border-radius:5px;padding:5px 10px;font-family:var(--mono);font-size:11px;font-weight:600;cursor:pointer;}",
    "button:hover{background:#0369a1;}",
    "button.secondary{background:var(--panel2);color:var(--text);border-color:var(--border);}",
    "textarea,select{width:100%;background:#090d12;color:var(--text);border:1px solid var(--border);border-radius:5px;padding:7px;font-family:var(--mono);font-size:11px;resize:vertical;}",
    "label{display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:11px;margin-bottom:2px;}",
    "input[type=range]{width:100%;accent-color:var(--accent);}",
    ".kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;}",
    ".kpi{background:var(--panel2);border:1px solid var(--border);border-radius:6px;padding:7px 8px;}",
    ".kpi .k{color:var(--muted);font-size:10px;text-transform:uppercase;}",
    ".kpi .v{font-size:15px;font-weight:700;margin-top:2px;}",
    ".card-list{display:flex;flex-direction:column;gap:6px;}",
    ".card{background:#0d131b;border:1px solid var(--border);border-radius:6px;padding:8px;}",
    ".card .title{display:flex;justify-content:space-between;gap:8px;font-weight:600;margin-bottom:4px;}",
    ".muted{color:var(--muted);}",
    ".split{display:grid;grid-template-columns:1fr 1fr;gap:8px;}",
    "table{width:100%;border-collapse:collapse;font-size:11px;}",
    "th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--border);}",
    "th{color:var(--muted);font-weight:600;}",
    "svg.chart{width:100%;height:170px;background:#090d12;border:1px solid var(--border);border-radius:6px;display:block;}",
    ".slider-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;}",
    "</style>",
    "</head>",
    "<body>",
    "<header>",
    `<div class="brand"><span class="dot"></span><span>${title}</span><span class="pill ok">LOCAL AIR-GAPPED</span><span class="pill">ZERO CDN</span></div>`,
    '<div class="mode-tabs" role="tablist" aria-label="Studio Mode"><button id="tabV1" class="mode-tab active" role="tab" aria-selected="true">v1 Diff &amp; Chaos</button><button id="tabV2" class="mode-tab" role="tab" aria-selected="false">v2 State_{n+1} Designer</button></div>',
    `<div class="meta-row"><span>workspace: ${wsLabel}</span><span id="healthBadge" class="pill">checking...</span></div>`,
    "</header>",
    '<div id="view-v1">',
    "<main>",

    // Panel 1: Impact, Merkle Slice & Mock-Only Radar
    '<section class="panel" id="panel-impact">',
    '<div class="panel-hd"><h2>1. Impact, Merkle Slice &amp; Mock-Only Radar</h2><button id="btnAudit">Run Hybrid Audit</button></div>',
    '<div class="panel-bd">',
    '<div><label><span>Target Module (src/client.ts)</span><span class="muted">inline editable</span></label>',
    '<textarea id="auditCode" rows="8">export async function fetchItem(client: { publish: (t: string, cb: () => void) => void }) {\n  return new Promise<void>((resolve) => {\n    client.publish("events", () => resolve());\n  });\n}\nexport function cloneState(x: Record<string, unknown>) {\n  return JSON.parse(JSON.stringify(x));\n}</textarea></div>',
    '<div class="kpis">',
    '<div class="kpi"><div class="k">AST Parses</div><div class="v" id="kpiAst">-</div></div>',
    '<div class="kpi"><div class="k">Stage 1 Hotspots</div><div class="v" id="kpiHotspots">-</div></div>',
    '<div class="kpi"><div class="k">Air-Gap Blocked</div><div class="v" id="kpiAirGap">-</div></div>',
    '<div class="kpi"><div class="k">Confirmed</div><div class="v" id="kpiConfirmed">-</div></div>',
    '<div class="kpi"><div class="k">Dynamic Only</div><div class="v" id="kpiDynOnly">-</div></div>',
    '<div class="kpi"><div class="k">Total Latency</div><div class="v" id="kpiAuditMs">-</div></div>',
    "</div>",
    '<div><label><span>Merkle Roots &amp; Findings</span><span id="merkleInfo" class="muted">idle</span></label>',
    '<div id="auditList" class="card-list"><div class="card muted">Click "Run Hybrid Audit" to execute Stage 1 + Stage 2 air-gapped probes.</div></div></div>',
    '<div><label><span>Mock-Only Spec Radar</span><span id="mockCount" class="muted">0 flagged</span></label>',
    '<div id="mockList" class="card-list"></div></div>',
    "</div></section>",

    // Panel 2: 5-Channel Behavior Diff (before vs after)
    '<section class="panel" id="panel-diff">',
    '<div class="panel-hd"><h2>2. 5-Channel Behavior Diff</h2><button id="btnDiff">Run 5-Channel Diff</button></div>',
    '<div class="panel-bd">',
    '<div class="split">',
    '<div><label><span>Before (src/policy.ts)</span></label><textarea id="diffBefore" rows="8">export function isRetryable(status: number): boolean {\n  if (status === 429) return true;\n  if (status >= 500) return true;\n  return false;\n}</textarea></div>',
    '<div><label><span>After (src/policy.ts)</span></label><textarea id="diffAfter" rows="8">export function isRetryable(status: number): boolean {\n  if (status >= 500) return true;\n  return false;\n}</textarea></div>',
    "</div>",
    '<div class="kpis">',
    '<div class="kpi"><div class="k">Status</div><div class="v" id="diffStatus">-</div></div>',
    '<div class="kpi"><div class="k">Diverged Procs</div><div class="v" id="diffProcs">-</div></div>',
    '<div class="kpi"><div class="k">Diff Latency</div><div class="v" id="diffMs">-</div></div>',
    "</div>",
    '<div><label><span>Behavioral Witnesses (returns / effects / boundary / mutations / postState)</span></label>',
    '<div id="diffList" class="card-list"><div class="card muted">Click "Run 5-Channel Diff" to compare before vs after behavior.</div></div></div>',
    "</div></section>",

    // Panel 3: Counterfactual Chaos & Virtual-Time Pool Timeline
    '<section class="panel" id="panel-chaos">',
    '<div class="panel-hd"><h2>3. Counterfactual Chaos &amp; Virtual Pool</h2><button id="btnWhatIf">Simulate</button></div>',
    '<div class="panel-bd">',
    '<div><label><span>Worker Behavior Pattern</span><span id="whatIfVerdict" class="pill">pending</span></label>',
    '<select id="slPattern">',
    '<option value="tight_retry_storm">Tight Retry Storm (0ms backoff, retries pool timeouts)</option>',
    '<option value="connection_leak">Connection Leak (missing finally release on error)</option>',
    '<option value="reentrant_deadlock">Reentrant Deadlock (nested pool acquire)</option>',
    '<option value="resilient_backoff">Resilient Backoff + Fail-Fast (Clean Control)</option>',
    "</select></div>",
    '<div class="slider-grid">',
    '<div><label><span>Error Rate</span><span id="valErr">35%</span></label><input id="slErr" type="range" min="0" max="60" step="5" value="35"></div>',
    '<div><label><span>Tail p99 (ms)</span><span id="valP99">650 ms</span></label><input id="slP99" type="range" min="80" max="3000" step="50" value="650"></div>',
    '<div><label><span>Pool Max Conns</span><span id="valConns">3</span></label><input id="slConns" type="range" min="1" max="16" step="1" value="3"></div>',
    '<div><label><span>Acquire Timeout</span><span id="valTimeout">300 ms</span></label><input id="slTimeout" type="range" min="100" max="3000" step="50" value="300"></div>',
    '<div><label><span>Burst Concurrency</span><span id="valBurst">24</span></label><input id="slBurst" type="range" min="4" max="48" step="2" value="24"></div>',
    '<div><label><span>Probe Budget K</span><span id="valK">5</span></label><input id="slK" type="range" min="1" max="9" step="1" value="5"></div>',
    "</div>",
    '<div class="kpis">',
    '<div class="kpi"><div class="k">Retry Amp</div><div class="v" id="kpiAmp">-</div></div>',
    '<div class="kpi"><div class="k">Peak Queue</div><div class="v" id="kpiQueue">-</div></div>',
    '<div class="kpi"><div class="k">Virtual Speedup</div><div class="v" id="kpiSpeedup">-</div></div>',
    "</div>",
    '<div><label><span>Virtual-Time Pool Queue &amp; Active Connections</span><span id="timelineMeta" class="muted">-</span></label>',
    '<svg id="poolSvg" class="chart" viewBox="0 0 460 170" role="img" aria-label="Virtual-time pool timeline"></svg></div>',
    '<div id="anomalyList" class="card-list"></div>',
    '<div><label><span>Prod-Seeded Top-K Fault Schedule</span><span id="schedMeta" class="muted">-</span></label>',
    '<table><thead><tr><th>#</th><th>Fault Mode</th><th>Risk</th><th>Rationale</th></tr></thead><tbody id="schedBody"></tbody></table></div>',
    "</div></section>",

    "</main>",
    "</div>",

    // v2 State_{n+1} Designer View
    '<div id="view-v2" class="hidden">',
    '<div class="v2-banner">',
    '<div><strong>BehaviorIR v2 State_{n+1} Designer</strong> <span id="v2StateBadge" class="pill ok">State_1</span> <span id="v2EntityLabel" class="muted">not loaded</span></div>',
    '<div class="preset-row"><button id="btnLoadDemo">Load Imagine Cup / i-Lab Demo</button><button id="btnV2Bootstrap" class="secondary">Step 1: Re-Bootstrap State_0</button><button id="btnV2InjectDrift" class="secondary">Step 4: Inject Production Drift</button></div>',
    "</div>",
    '<main class="v2-grid">',

    // Step 1: Bootstrap State_0 from OTel spans
    '<section class="panel" id="v2-panel-bootstrap" style="min-height:300px">',
    '<div class="panel-hd"><h2>Step 1. Bootstrap State_0 (OTel Spans)</h2><span id="v2SpanCount" class="pill warn">OBSERVED</span></div>',
    '<div class="panel-bd">',
    '<div id="v2BootstrapList" class="card-list"><div class="card muted">Click "Load Imagine Cup / i-Lab Demo" to bootstrap State_0 from telemetry spans.</div></div>',
    "</div></section>",

    // Step 2: Design State_1 & Ordered Port-Trace Swimlane
    '<section class="panel" id="v2-panel-design" style="min-height:300px">',
    '<div class="panel-hd"><h2>Step 2. State_{n+1} Design &amp; Port-Trace Swimlane</h2><span id="v2InvBadge" class="pill inv">Inv_0 LOCKED</span></div>',
    '<div class="panel-bd">',
    '<div class="split">',
    '<div class="inline-form"><input id="v2NewVariant" type="text" placeholder="New variant (e.g. QUARANTINE)"><button id="btnAddVariant" class="secondary">+ Variant</button></div>',
    '<div class="inline-form"><input id="v2NewPort" type="text" placeholder="New port (e.g. queue:alerts)"><button id="btnAddPort" class="secondary">+ Port</button></div>',
    "</div>",
    '<div><label><span>Required Delta Port-Trace Swimlane</span><span id="v2DeltaMeta" class="muted">-</span></label><div id="v2Swimlane" class="card-list"></div></div>',
    '<div><label><span>Locked Invariants (Inv_n)</span></label><div id="v2Invariants" class="card-list"></div></div>',
    "</div></section>",

    // Step 3: Live TS Candidate Code & Instant <20ms Static Validator
    '<section class="panel" id="v2-panel-validate" style="min-height:360px">',
    '<div class="panel-hd"><h2>Step 3. Candidate Code &amp; Static Conformance</h2><button id="btnV2Validate">Validate Against Delta</button></div>',
    '<div class="panel-bd">',
    '<div class="preset-row">',
    '<button id="presetClean" class="secondary">Clean Conformant</button>',
    '<button id="presetLeaky" class="secondary">Leaky ERP Emit</button>',
    '<button id="presetLoop" class="secondary">N+1 Loop</button>',
    '<button id="presetBrokenInv" class="secondary">Broken OK Invariant</button>',
    '<button id="presetUnauth" class="secondary">Unauthorized Port</button>',
    "</div>",
    '<div><label><span>Candidate TypeScript Implementation</span><span id="v2ValidateVerdict" class="pill">idle</span></label>',
    '<textarea id="v2CandidateCode" rows="10"></textarea></div>',
    '<div id="v2MismatchList" class="card-list"></div>',
    "</div></section>",

    // Step 4: Production Drift Inbox & Promote to State_2
    '<section class="panel" id="v2-panel-drift" style="min-height:360px">',
    '<div class="panel-hd"><h2>Step 4. Production Drift Inbox</h2><button id="btnPromoteState2">Promote to State_2</button></div>',
    '<div class="panel-bd">',
    '<div class="kpis">',
    '<div class="kpi"><div class="k">Drift Signals</div><div class="v" id="v2DriftCount">0</div></div>',
    '<div class="kpi"><div class="k">Active Version</div><div class="v" id="v2ActiveVer">State_1</div></div>',
    '<div class="kpi"><div class="k">Validate Latency</div><div class="v" id="v2ValidateMs">-</div></div>',
    "</div>",
    '<div id="v2DriftList" class="card-list"><div class="card muted">Click "Step 4: Inject Production Drift" to inspect unmodeled ports &amp; outcomes.</div></div>',
    "</div></section>",

    "</main>",
    "</div>",
    "<script>",
    "(function(){",
    "const $ = (id) => document.getElementById(id);",
    "const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');",
    "async function loadHealth(){",
    "  try{const r=await fetch('/api/health');const d=await r.json();$('healthBadge').textContent='cache:'+d.astCacheEntries+' | ok';$('healthBadge').className='pill ok';}catch{$('healthBadge').textContent='offline';$('healthBadge').className='pill err';}",
    "}",
    "async function runAudit(){",
    "  $('auditList').innerHTML='<div class=\"card muted\">Running air-gapped hybrid audit...</div>';",
    "  const r=await fetch('/api/audit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({files:{'src/client.ts':$('auditCode').value},scanMockOnlySpecs:true})});",
    "  const d=await r.json();",
    "  if(!d.ok){$('auditList').innerHTML='<div class=\"card\">Error: '+esc(d.error)+'</div>';return;}",
    "  const rep=d.report;",
    "  $('kpiAst').textContent=String(rep.astParseCount);",
    "  $('kpiHotspots').textContent=String(rep.stage1HotspotCount);",
    "  $('kpiAirGap').textContent=String(rep.airGapBlockedCount);",
    "  $('kpiConfirmed').textContent=String(rep.confirmed.length);",
    "  $('kpiDynOnly').textContent=String(rep.dynamicOnly.length);",
    "  $('kpiAuditMs').textContent=rep.totalMs+'ms';",
    "  const roots=Object.keys(rep.merkleRoots||{});",
    "  $('merkleInfo').textContent=roots.length+' roots cached (total '+d.merkleCacheSize+')';",
    "  const all=[...rep.confirmed,...rep.dynamicOnly,...rep.staticPassThrough];",
    "  $('auditList').innerHTML=all.length?all.slice(0,10).map((f)=>'<div class=\"card\"><div class=\"title\"><span>'+esc(f.kind)+'</span><span class=\"pill '+(f.severity==='high'||f.severity==='critical'?'err':'warn')+'\">'+esc(f.stage)+'</span></div><div class=\"muted\">'+esc(f.file)+' :: '+esc(f.method)+' (L'+f.line+')</div><div>'+esc(f.evidence)+'</div></div>').join(''):'<div class=\"card\"><span class=\"pill ok\">0 findings</span></div>';",
    "  const mocks=(rep.mockOnlySpecs||[]).filter((m)=>m.isMockOnly);",
    "  $('mockCount').textContent=mocks.length+' flagged';",
    "  $('mockList').innerHTML=mocks.length?mocks.map((m)=>'<div class=\"card\"><span class=\"pill warn\">mock-only</span> '+esc(m.specPath)+'</div>').join(''):'<div class=\"card muted\">No mock-only specs detected.</div>';",
    "  loadHealth();",
    "}",
    "async function runDiff(){",
    "  $('diffList').innerHTML='<div class=\"card muted\">Running 5-channel behavioral diff...</div>';",
    "  const r=await fetch('/api/diff',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({filesBefore:{'src/policy.ts':$('diffBefore').value},filesAfter:{'src/policy.ts':$('diffAfter').value},changedFiles:['src/policy.ts']})});",
    "  const d=await r.json();",
    "  if(!d.ok||!d.staticDiff){$('diffList').innerHTML='<div class=\"card\">Error: '+esc(d.error||'no diff')+'</div>';return;}",
    "  const sd=d.staticDiff;",
    "  $('diffStatus').textContent=sd.status;",
    "  $('diffProcs').textContent=sd.divergedProcs+'/'+sd.procsCompared;",
    "  $('diffMs').textContent=d.elapsedMs+'ms';",
    "  $('diffList').innerHTML=sd.divergences.length?sd.divergences.slice(0,10).map((w)=>'<div class=\"card\"><div class=\"title\"><span>'+esc(w.proc)+'</span><span class=\"pill warn\">'+esc(w.kind)+'</span></div><div class=\"muted\">scenario: '+esc(w.scenario)+'</div><div>'+esc(w.summary)+'</div></div>').join(''):'<div class=\"card\"><span class=\"pill ok\">Behaviorally Equivalent</span></div>';",
    "}",
    "function renderSvg(points,maxConns){",
    "  const svg=$('poolSvg');const W=460,H=170,P=24;",
    "  if(!points||points.length<2){svg.innerHTML='<text x=\"16\" y=\"88\" fill=\"#8b9bb0\" font-size=\"11\">No timeline samples</text>';return;}",
    "  const maxT=Math.max(1,points[points.length-1].tMs);",
    "  const maxY=Math.max(maxConns+2,...points.map((p)=>Math.max(p.activeConnections,p.queuedWaiters)));",
    "  const sx=(t)=>P+((t/maxT)*(W-2*P));",
    "  const sy=(v)=>H-P-((v/maxY)*(H-2*P));",
    "  const qPath=points.map((p,i)=>(i===0?'M':'L')+sx(p.tMs).toFixed(1)+','+sy(p.queuedWaiters).toFixed(1)).join(' ');",
    "  const aPath=points.map((p,i)=>(i===0?'M':'L')+sx(p.tMs).toFixed(1)+','+sy(p.activeConnections).toFixed(1)).join(' ');",
    "  const capY=sy(maxConns).toFixed(1);",
    "  svg.innerHTML='<line x1=\"'+P+'\" y1=\"'+capY+'\" x2=\"'+(W-P)+'\" y2=\"'+capY+'\" stroke=\"#f59e0b\" stroke-dasharray=\"4 3\" stroke-width=\"1\"/>'+",
    "    '<path d=\"'+aPath+'\" fill=\"none\" stroke=\"#38bdf8\" stroke-width=\"2\"/>'+",
    "    '<path d=\"'+qPath+'\" fill=\"none\" stroke=\"#ef4444\" stroke-width=\"2\"/>'+",
    "    '<text x=\"'+P+'\" y=\"14\" fill=\"#38bdf8\" font-size=\"10\">Active</text>'+",
    "    '<text x=\"76\" y=\"14\" fill=\"#ef4444\" font-size=\"10\">Queued</text>'+",
    "    '<text x=\"132\" y=\"14\" fill=\"#f59e0b\" font-size=\"10\">Pool Cap ('+maxConns+')</text>'+",
    "    '<text x=\"'+(W-90)+'\" y=\"'+(H-6)+'\" fill=\"#8b9bb0\" font-size=\"10\">'+maxT+'ms virtual</text>';",
    "}",
    "let whatIfTimer=null;",
    "async function runWhatIf(){",
    "  const payload={workerPattern:$('slPattern').value,errorRate:Number($('slErr').value)/100,p99Ms:Number($('slP99').value),poolMaxConnections:Number($('slConns').value),timeoutMs:Number($('slTimeout').value),burstConcurrency:Number($('slBurst').value),probeBudgetK:Number($('slK').value)};",
    "  $('valErr').textContent=$('slErr').value+'%';",
    "  $('valP99').textContent=$('slP99').value+' ms';",
    "  $('valConns').textContent=$('slConns').value;",
    "  $('valTimeout').textContent=$('slTimeout').value+' ms';",
    "  $('valBurst').textContent=$('slBurst').value;",
    "  $('valK').textContent=$('slK').value;",
    "  const r=await fetch('/api/what-if',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});",
    "  const d=await r.json();",
    "  if(!d.ok)return;",
    "  const m=d.poolReport.metrics;",
    "  $('whatIfVerdict').textContent=d.poolReport.passed?'PASS (0 anomalies)':'ANOMALY ('+d.poolReport.anomalies.length+')';",
    "  $('whatIfVerdict').className='pill '+(d.poolReport.passed?'ok':'err');",
    "  $('kpiAmp').textContent=m.retryAmplificationFactor+'x';",
    "  $('kpiQueue').textContent=String(m.peakQueueDepth);",
    "  $('kpiSpeedup').textContent=m.speedupVsRealTime+'x';",
    "  $('timelineMeta').textContent=m.virtualElapsedMs+'ms virtual in '+d.elapsedMs+'ms wall';",
    "  renderSvg(d.timeline,payload.poolMaxConnections);",
    "  $('anomalyList').innerHTML=d.poolReport.anomalies.length?d.poolReport.anomalies.map((a)=>'<div class=\"card\"><div class=\"title\"><span>'+esc(a.kind)+'</span><span class=\"pill err\">'+esc(a.severity)+'</span></div><div>'+esc(a.detail)+'</div></div>').join(''):'<div class=\"card\"><span class=\"pill ok\">No pool starvation, retry storm, or leak detected</span></div>';",
    "  $('schedMeta').textContent='top-'+d.schedule.probes.length+' of '+d.schedule.totalCandidatesEvaluated;",
    "  $('schedBody').innerHTML=d.schedule.probes.map((p)=>'<tr><td>'+p.rank+'</td><td>'+esc(p.mode)+'</td><td>'+p.riskScore.toFixed(4)+'</td><td class=\"muted\">'+esc(p.rationale)+'</td></tr>').join('');",
    "}",
    "const scheduleWhatIf=()=>{if(whatIfTimer)clearTimeout(whatIfTimer);whatIfTimer=setTimeout(runWhatIf,40);};",
    "$('btnAudit').addEventListener('click',runAudit);",
    "$('btnDiff').addEventListener('click',runDiff);",
    "$('btnWhatIf').addEventListener('click',runWhatIf);",
    "['slPattern','slErr','slP99','slConns','slTimeout','slBurst','slK'].forEach((id)=>$(id).addEventListener('input',scheduleWhatIf));",
    // v2 State_{n+1} Designer Client Controller
    "let v2Demo=null;let v2State0=null;let v2State1=null;let v2Delta=null;let v2Scenarios=[];let v2DriftSpans=[];",
    "function setMode(mode){",
    "  const isV2=mode==='v2';",
    "  $('view-v1').classList.toggle('hidden',isV2);",
    "  $('view-v2').classList.toggle('hidden',!isV2);",
    "  $('tabV1').classList.toggle('active',!isV2);",
    "  $('tabV2').classList.toggle('active',isV2);",
    "  if(isV2&&!v2Demo){loadV2Demo();}",
    "}",
    "function renderV2Bootstrap(skeleton){",
    "  const profiles=skeleton&&skeleton.profiles?Object.entries(skeleton.profiles):[];",
    "  const totalSpans=profiles.reduce((acc,[,p])=>acc+(p.spanCount||0),0);",
    "  $('v2SpanCount').textContent='OBSERVED ('+totalSpans+' spans)';",
    "  $('v2BootstrapList').innerHTML=profiles.length?profiles.map(([pid,p])=>'<div class=\"card\"><div class=\"title\"><span>'+esc(pid)+'</span><span class=\"pill warn\">OBSERVED</span></div><div class=\"muted\">ops: '+esc((p.operations||[]).join(', '))+' | faultRate: '+((p.faultRate||0)*100).toFixed(1)+'% | p50: '+(p.p50LatencyMs||0)+'ms</div></div>').join(''):'<div class=\"card muted\">No observed ports.</div>';",
    "}",
    "function renderV2Delta(delta){",
    "  if(!delta)return;",
    "  $('v2DeltaMeta').textContent=delta.fromVersion+' -> '+delta.toVersion+' (+'+delta.addedPorts.length+' ports)';",
    "  const allPorts=v2State1?Object.keys(v2State1.ports||{}):[];",
    "  $('v2Swimlane').innerHTML=(delta.requiredTraceDeltas||[]).map((d)=>{",
    "    const used=new Set((d.after.steps||[]).map((s)=>s.split('.')[0]));",
    "    const forbidden=allPorts.filter((p)=>!used.has(p));",
    "    const chips=(d.after.steps||[]).map((s)=>'<span class=\"step-chip\">'+esc(s)+'</span>').join('<span>-&gt;</span>');",
    "    const guardChips=forbidden.map((p)=>'<span class=\"step-chip forbidden\">FORBIDDEN: '+esc(p)+'</span>').join('');",
    "    return '<div class=\"card\"><div class=\"title\"><span>'+esc(d.scenarioId)+' ('+esc(d.entityId)+')</span><span class=\"pill ok\">'+esc(d.after.outcome)+'</span></div><div class=\"swimlane\">'+chips+guardChips+'</div></div>';",
    "  }).join('');",
    "  $('v2InvBadge').textContent='Inv_0 LOCKED ('+(delta.preservedInvariants||[]).length+')';",
    "  $('v2Invariants').innerHTML=(delta.preservedInvariants||[]).map((inv)=>'<div class=\"card\"><div class=\"title\"><span>'+esc(inv.scenarioId)+'</span><span class=\"pill inv\">LOCKED INV</span></div><div class=\"muted\">'+esc((inv.expected.steps||[]).join(' -> '))+' =&gt; '+esc(inv.expected.outcome)+'</div></div>').join('');",
    "}",
    "async function loadV2Demo(){",
    "  const r=await fetch('/api/v2/demo');const d=await r.json();if(!d.ok)return;",
    "  v2Demo=d.demo;v2State0=d.demo.state0;v2State1=JSON.parse(JSON.stringify(d.demo.state1));v2Delta=d.demo.delta;v2Scenarios=d.demo.scenarios;v2DriftSpans=d.demo.driftSpans;",
    "  $('v2EntityLabel').textContent=d.demo.entityId+' ('+d.demo.filePath+')';",
    "  $('v2StateBadge').textContent=v2State1.version;$('v2ActiveVer').textContent=v2State1.version;",
    "  await runV2Bootstrap();",
    "  renderV2Delta(v2Delta);",
    "  $('v2CandidateCode').value=v2Demo.candidates.clean.source;",
    "  await runV2Validate();",
    "}",
    "async function runV2Bootstrap(){",
    "  if(!v2Demo)return;",
    "  const r=await fetch('/api/v2/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({spans:v2Demo.state0Spans,version:'State_0'})});",
    "  const d=await r.json();if(d.ok){renderV2Bootstrap(d.skeleton);}",
    "}",
    "async function recomputeV2Delta(){",
    "  if(!v2State0||!v2State1)return;",
    "  const r=await fetch('/api/v2/delta',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({fromState:v2State0,toState:v2State1,scenarios:v2Scenarios})});",
    "  const d=await r.json();if(d.ok){v2Delta=d.delta;renderV2Delta(v2Delta);}",
    "}",
    "async function runV2Validate(){",
    "  if(!v2State1||!v2Delta)return;",
    "  const r=await fetch('/api/v2/validate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({stateNext:v2State1,delta:v2Delta,scenarios:v2Scenarios,candidateSource:$('v2CandidateCode').value,candidateFilePath:v2Demo?v2Demo.filePath:'src/candidate.ts'})});",
    "  const d=await r.json();if(!d.ok){$('v2ValidateVerdict').textContent='ERROR';$('v2ValidateVerdict').className='pill err';$('v2MismatchList').innerHTML='<div class=\"card\">'+esc(d.error)+'</div>';return;}",
    "  const c=d.conformance;$('v2ValidateMs').textContent=d.elapsedMs+'ms';",
    "  $('v2ValidateVerdict').textContent=c.passed?'PASS ('+d.elapsedMs+'ms)':'FAIL ('+c.mismatches.length+' mismatches)';",
    "  $('v2ValidateVerdict').className='pill '+(c.passed?'ok':'err');",
    "  $('v2MismatchList').innerHTML=c.mismatches.length?c.mismatches.map((m)=>'<div class=\"card fail-card '+esc(m.category)+'\"><div class=\"title\"><span>'+esc(m.scenarioId)+' ('+esc(m.entityId)+')</span><span class=\"pill err\">'+esc(m.category)+'</span></div><div>'+esc(m.reason)+'</div>'+(m.expected?'<div class=\"muted\">expected: '+esc((m.expected.steps||[]).join(' -> '))+' =&gt; '+esc(m.expected.outcome)+'</div>':'')+(m.actual?'<div class=\"muted\">actual: '+esc((m.actual.steps||[]).join(' -> '))+' =&gt; '+esc(m.actual.outcome)+'</div>':'')+'</div>').join(''):'<div class=\"card\"><span class=\"pill ok\">All deltas ('+c.checkedDeltas+') and locked invariants ('+c.checkedInvariants+') verified!</span></div>';",
    "}",
    "async function runV2Drift(promoteToVersion){",
    "  if(!v2State1)return;",
    "  const payload={state:v2State1,spans:v2DriftSpans};if(promoteToVersion)payload.promoteToVersion=promoteToVersion;",
    "  const r=await fetch('/api/v2/drift',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});",
    "  const d=await r.json();if(!d.ok)return;",
    "  $('v2DriftCount').textContent=String(d.driftCount);",
    "  if(d.promotedState){v2State1=d.promotedState;$('v2StateBadge').textContent=v2State1.version;$('v2ActiveVer').textContent=v2State1.version;}",
    "  $('v2DriftList').innerHTML=d.driftSignals.length?d.driftSignals.map((s)=>'<div class=\"card\"><div class=\"title\"><span>'+esc(s.portId)+' ('+esc(s.entityId)+')</span><span class=\"pill drift\">DRIFT: '+esc(s.kind)+'</span></div><div>'+esc(s.detail)+'</div></div>').join(''):'<div class=\"card\"><span class=\"pill ok\">No production drift detected against '+esc(v2State1.version)+'</span></div>';",
    "}",
    "function applyPreset(key){if(!v2Demo||!v2Demo.candidates[key])return;$('v2CandidateCode').value=v2Demo.candidates[key].source;runV2Validate();}",
    "$('tabV1').addEventListener('click',()=>setMode('v1'));",
    "$('tabV2').addEventListener('click',()=>setMode('v2'));",
    "$('btnLoadDemo').addEventListener('click',loadV2Demo);",
    "$('btnV2Bootstrap').addEventListener('click',runV2Bootstrap);",
    "$('btnV2Validate').addEventListener('click',runV2Validate);",
    "$('btnV2InjectDrift').addEventListener('click',()=>runV2Drift());",
    "$('btnPromoteState2').addEventListener('click',()=>runV2Drift('State_2'));",
    "$('btnAddVariant').addEventListener('click',()=>{const v=$('v2NewVariant').value.trim();if(!v||!v2State1)return;const eid=Object.keys(v2State1.entities)[0];if(!eid)return;const ent=v2State1.entities[eid];if(ent.inType&&ent.inType.kind==='sum'){ent.inType.variants[v]={kind:'unit'};$('v2NewVariant').value='';recomputeV2Delta();}});",
    "$('btnAddPort').addEventListener('click',()=>{const p=$('v2NewPort').value.trim();if(!p||!v2State1)return;v2State1.ports[p]={id:p,category:'emit',requestType:{kind:'unit'},okType:{kind:'unit'},faultType:{kind:'unit'}};const eid=Object.keys(v2State1.entities)[0];if(eid&&!v2State1.entities[eid].allowedPorts.includes(p)){v2State1.entities[eid].allowedPorts.push(p);}$('v2NewPort').value='';recomputeV2Delta();});",
    "$('presetClean').addEventListener('click',()=>applyPreset('clean'));",
    "$('presetLeaky').addEventListener('click',()=>applyPreset('leakyErp'));",
    "$('presetLoop').addEventListener('click',()=>applyPreset('nPlusOneLoop'));",
    "$('presetBrokenInv').addEventListener('click',()=>applyPreset('brokenOkInvariant'));",
    "$('presetUnauth').addEventListener('click',()=>applyPreset('unauthorizedPort'));",
    "loadHealth();runWhatIf();",
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

async function handleAuditRoute(
  body: Record<string, unknown>,
  res: ServerResponse,
  astCache: AstMerkleCache,
  defaultWorkspaceRoot: string | undefined,
): Promise<void> {
  const req: AuditApiRequest = {
    workspaceRoot: typeof body["workspaceRoot"] === "string" ? body["workspaceRoot"] : defaultWorkspaceRoot,
    files: asStringRecord(body["files"]),
    targetPaths: asStringArray(body["targetPaths"]),
    specPaths: asStringArray(body["specPaths"]),
    chaosModes: asChaosModes(body["chaosModes"]),
    scanMockOnlySpecs: typeof body["scanMockOnlySpecs"] === "boolean" ? body["scanMockOnlySpecs"] : true,
    autoDiscoverSpecs: typeof body["autoDiscoverSpecs"] === "boolean" ? body["autoDiscoverSpecs"] : false,
    stream: body["stream"] === true,
  };

  if (!req.files && !req.targetPaths && !req.workspaceRoot) {
    sendJson(res, 400, {
      ok: false,
      error: "Provide at least one of files, targetPaths, or workspaceRoot",
    });
    return;
  }

  const report: HybridAuditReport = await runHybridVerification({
    workspaceRoot: req.workspaceRoot,
    files: req.files,
    targetPaths: req.targetPaths,
    specPaths: req.specPaths,
    chaosModes: req.chaosModes,
    scanMockOnlySpecs: req.scanMockOnlySpecs,
    autoDiscoverSpecs: req.autoDiscoverSpecs,
    astCache,
  });

  if (req.stream) {
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.write(
      JSON.stringify({
        event: "stage1",
        stage1HotspotCount: report.stage1HotspotCount,
        astParseCount: report.astParseCount,
        stage1Ms: report.stage1Ms,
      }) + "\n",
    );
    for (const finding of [...report.confirmed, ...report.dynamicOnly]) {
      res.write(JSON.stringify({ event: "witness", finding }) + "\n");
    }
    res.end(
      JSON.stringify({
        event: "summary",
        ok: true,
        report,
        merkleCacheSize: astCache.uniqueRevisions,
      }) + "\n",
    );
    return;
  }

  sendJson(res, 200, {
    ok: true,
    report,
    merkleCacheSize: astCache.uniqueRevisions,
  });
}

async function handleDiffRoute(
  body: Record<string, unknown>,
  res: ServerResponse,
  astCache: AstMerkleCache,
  defaultWorkspaceRoot: string | undefined,
): Promise<void> {
  const t0 = performance.now();
  const req: DiffApiRequest = {
    workspaceRoot: typeof body["workspaceRoot"] === "string" ? body["workspaceRoot"] : defaultWorkspaceRoot,
    filesBefore: asStringRecord(body["filesBefore"]),
    filesAfter: asStringRecord(body["filesAfter"]),
    changedFiles: asStringArray(body["changedFiles"]),
    targetPaths: asStringArray(body["targetPaths"]),
    specPaths: asStringArray(body["specPaths"]),
    files: asStringRecord(body["files"]),
    baseRevisionSnapshot: asStringRecord(body["baseRevisionSnapshot"]),
    chaosModes: asChaosModes(body["chaosModes"]),
    maxScenarios:
      typeof body["maxScenarios"] === "number" && Number.isFinite(body["maxScenarios"])
        ? Math.max(1, Math.min(64, Math.floor(body["maxScenarios"])))
        : 32,
  };

  let staticDiff: BehavioralDiffReport | undefined;
  let dynamicDiff: DynamicTwinVerifyReport | undefined;

  if (req.filesBefore && req.filesAfter) {
    const diffRes = runBehavioralDiff({
      filesBefore: req.filesBefore,
      filesAfter: req.filesAfter,
      changedFiles: req.changedFiles,
      maxScenarios: req.maxScenarios,
      workspaceRoot: req.workspaceRoot,
    });
    if (diffRes.tag === "Err") {
      sendJson(res, 422, { ok: false, error: diffRes.error });
      return;
    }
    staticDiff = diffRes.value;
  }

  if (req.targetPaths || req.specPaths || (req.files && req.baseRevisionSnapshot)) {
    dynamicDiff = await runDynamicTwinVerify({
      workspaceRoot: req.workspaceRoot,
      targetPaths: req.targetPaths,
      specPaths: req.specPaths,
      files: req.files,
      baseRevisionSnapshot: req.baseRevisionSnapshot,
      chaosModes: req.chaosModes,
      astCache,
    });
  }

  if (!staticDiff && !dynamicDiff) {
    sendJson(res, 400, {
      ok: false,
      error: "Provide filesBefore+filesAfter (static diff) or targetPaths/files+baseRevisionSnapshot (dynamic diff)",
    });
    return;
  }

  const payload: DiffApiResponse = {
    ok: true,
    ...(staticDiff ? { staticDiff } : {}),
    ...(dynamicDiff ? { dynamicDiff } : {}),
    merkleCacheSize: astCache.uniqueRevisions,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function parseSpansInput(raw: unknown): readonly TelemetrySpan[] | null {
  if (Array.isArray(raw)) {
    return raw as readonly TelemetrySpan[];
  }
  if (typeof raw === "string") {
    const parsed = parseTelemetrySpans(raw);
    return parsed.tag === "Ok" ? parsed.value : null;
  }
  return null;
}

function promoteStateWithDriftSpans(
  state: SerializedFormalState,
  liveSpans: readonly TelemetrySpan[],
  nextVersion: string,
): SerializedFormalState {
  const nextPorts = { ...state.ports };
  const nextEntities = { ...state.entities };

  for (const sp of liveSpans) {
    const existingPort = nextPorts[sp.portId];
    if (!existingPort) {
      nextPorts[sp.portId] = {
        id: sp.portId,
        category: sp.category,
        requestType: tUnit(),
        okType: sp.outcomeStatus === "ok" ? tSum({ [sp.outcomeTag]: tUnit() }) : tUnit(),
        faultType: sp.outcomeStatus === "fault" ? tSum({ [sp.outcomeTag]: tUnit() }) : tUnit(),
      };
    } else if (sp.outcomeStatus === "fault" && existingPort.faultType.kind === "sum") {
      if (!Object.hasOwn(existingPort.faultType.variants, sp.outcomeTag)) {
        nextPorts[sp.portId] = {
          ...existingPort,
          faultType: tSum({
            ...existingPort.faultType.variants,
            [sp.outcomeTag]: tUnit(),
          }),
        };
      }
    } else if (sp.outcomeStatus === "ok" && existingPort.okType.kind === "sum") {
      if (!Object.hasOwn(existingPort.okType.variants, sp.outcomeTag)) {
        nextPorts[sp.portId] = {
          ...existingPort,
          okType: tSum({
            ...existingPort.okType.variants,
            [sp.outcomeTag]: tUnit(),
          }),
        };
      }
    }

    const ent = nextEntities[sp.entityId];
    if (ent && !ent.allowedPorts.includes(sp.portId)) {
      nextEntities[sp.entityId] = {
        ...ent,
        allowedPorts: [...ent.allowedPorts, sp.portId],
      };
    }
  }

  return {
    ...state,
    version: nextVersion,
    ports: nextPorts,
    entities: nextEntities,
  };
}

function handleV2DemoRoute(res: ServerResponse): void {
  const t0 = performance.now();
  const demo = buildImagineCupDemoBundle();
  const payload: V2DemoApiResponse = {
    ok: true,
    demo,
    portTraceCard: formatPortTraceCard(demo.delta),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleV2BootstrapRoute(body: Record<string, unknown>, res: ServerResponse): void {
  const t0 = performance.now();
  const spans = parseSpansInput(body["spans"]);
  if (spans === null) {
    sendJson(res, 400, { ok: false, error: "Expected spans array or JSON/JSONL string" });
    return;
  }
  const version = typeof body["version"] === "string" && body["version"].trim().length > 0
    ? body["version"].trim()
    : "State_0";
  const built = buildSerializedState0FromSpans(spans, version);
  const payload: V2BootstrapApiResponse = {
    ok: true,
    skeleton: built.skeleton,
    state: built.state,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleV2DeltaRoute(body: Record<string, unknown>, res: ServerResponse): void {
  const t0 = performance.now();
  const fromState = body["fromState"] as SerializedFormalState | undefined;
  const toState = body["toState"] as SerializedFormalState | undefined;
  const scenarios = body["scenarios"] as readonly VerificationScenario[] | undefined;
  if (!isRecord(fromState) || !isRecord(toState) || !Array.isArray(scenarios)) {
    sendJson(res, 400, { ok: false, error: "Expected fromState, toState, and scenarios array" });
    return;
  }
  const matFrom = materializeFormalState(fromState);
  if (matFrom.tag === "Err") {
    sendJson(res, 422, { ok: false, error: matFrom.error });
    return;
  }
  const matTo = materializeFormalState(toState);
  if (matTo.tag === "Err") {
    sendJson(res, 422, { ok: false, error: matTo.error });
    return;
  }
  const deltaRes = computeStateDelta(matFrom.value, matTo.value, scenarios);
  if (deltaRes.tag === "Err") {
    sendJson(res, 422, { ok: false, error: JSON.stringify(deltaRes.error) });
    return;
  }
  const payload: V2DeltaApiResponse = {
    ok: true,
    delta: deltaRes.value,
    portTraceCard: formatPortTraceCard(deltaRes.value),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleV2ValidateRoute(body: Record<string, unknown>, res: ServerResponse): void {
  const t0 = performance.now();
  const stateNext = body["stateNext"] as SerializedFormalState | undefined;
  const delta = body["delta"] as StateDelta | undefined;
  const scenarios = body["scenarios"] as readonly VerificationScenario[] | undefined;
  const candidateSource = body["candidateSource"];
  const candidateFilePath =
    typeof body["candidateFilePath"] === "string" ? body["candidateFilePath"] : "src/candidate.ts";
  const entityId = typeof body["entityId"] === "string" ? body["entityId"] : undefined;

  if (
    !isRecord(stateNext) ||
    !isRecord(delta) ||
    !Array.isArray(scenarios) ||
    typeof candidateSource !== "string"
  ) {
    sendJson(res, 400, {
      ok: false,
      error: "Expected stateNext, delta, scenarios array, and candidateSource string",
    });
    return;
  }

  const valRes = validateTsFileAgainstDelta(
    stateNext,
    delta,
    scenarios,
    candidateSource,
    candidateFilePath,
    entityId,
  );
  if (valRes.tag === "Err") {
    sendJson(res, 422, { ok: false, error: valRes.error });
    return;
  }
  const payload: V2ValidateApiResponse = {
    ok: true,
    conformance: valRes.value,
    portTraceCard: formatPortTraceCard(delta, valRes.value),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleV2DriftRoute(body: Record<string, unknown>, res: ServerResponse): void {
  const t0 = performance.now();
  const state = body["state"] as SerializedFormalState | undefined;
  const spans = parseSpansInput(body["spans"]);
  if (!isRecord(state) || spans === null) {
    sendJson(res, 400, { ok: false, error: "Expected state object and spans array/string" });
    return;
  }
  const promoteToVersion =
    typeof body["promoteToVersion"] === "string" && body["promoteToVersion"].trim().length > 0
      ? body["promoteToVersion"].trim()
      : undefined;

  const promotedState = promoteToVersion
    ? promoteStateWithDriftSpans(state, spans, promoteToVersion)
    : undefined;
  const driftSignals = checkSerializedStateDrift(promotedState ?? state, spans);
  const payload: V2DriftApiResponse = {
    ok: true,
    driftSignals,
    driftCount: driftSignals.length,
    ...(promotedState ? { promotedState } : {}),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

const DEFAULT_WORKSPACE_SAMPLE_TASKS: readonly WorkspacePresetTask[] = [
  {
    id: "forbid-db-no-n1-http",
    label: "Forbid DB Writes + No N+1 HTTP Loops",
    task: "Refactor twin-ui-server to forbid db writes and enforce no sequential N+1 loops on http ports",
  },
  {
    id: "parallel-cache-lock-fs",
    label: "Parallel Cache Lookup + Lock FS Ports",
    task: "Add concurrent Promise.all cache lookup in workspace-state-store without unauthorized fs writes",
  },
];

function resolveValidatedDirectory(rawRootDir: unknown):
  | { readonly ok: true; readonly rootDir: string }
  | { readonly ok: false; readonly error: string } {
  if (typeof rawRootDir !== "string" || rawRootDir.trim().length === 0) {
    return { ok: false, error: "rootDir must be a non-empty directory path string" };
  }
  const trimmed = rawRootDir.trim();
  if (trimmed.includes("\0")) {
    return { ok: false, error: "rootDir contains invalid null byte" };
  }
  const resolved = resolve(trimmed);
  if (!existsSync(resolved)) {
    return { ok: false, error: `Directory does not exist: ${resolved}` };
  }
  try {
    if (!statSync(resolved).isDirectory()) {
      return { ok: false, error: `Path is not a directory: ${resolved}` };
    }
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Unable to inspect directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, rootDir: resolved };
}

function handleWorkspacePresetsRoute(
  res: ServerResponse,
  defaultWorkspaceRoot: string | undefined,
): void {
  const selfSrcDir = resolve(import.meta.dir);
  const presets: WorkspacePresetItem[] = [
    {
      id: "this-repo-src",
      label: "This Repo (aileron-ide/src)",
      rootDir: selfSrcDir,
      description: "Self-hosted Aileron IDE TypeScript engine source directory",
      sampleTasks: DEFAULT_WORKSPACE_SAMPLE_TASKS,
    },
  ];

  if (defaultWorkspaceRoot) {
    const validated = resolveValidatedDirectory(defaultWorkspaceRoot);
    if (validated.ok && validated.rootDir !== selfSrcDir) {
      presets.push({
        id: "configured-workspace",
        label: "Configured Workspace",
        rootDir: validated.rootDir,
        description: "Workspace directory passed to Twin Studio server startup",
        sampleTasks: DEFAULT_WORKSPACE_SAMPLE_TASKS,
      });
    }
  }

  const payload: WorkspacePresetsApiResponse = {
    ok: true,
    defaultRootDir: selfSrcDir,
    presets,
  };
  sendJson(res, 200, payload);
}

function handleWorkspaceInspectRoute(
  body: Record<string, unknown>,
  res: ServerResponse,
  snapshotCache: WorkspaceSnapshotCache,
): void {
  const t0 = performance.now();
  const dirCheck = resolveValidatedDirectory(body["rootDir"]);
  if (!dirCheck.ok) {
    sendJson(res, 400, { ok: false, error: dirCheck.error });
    return;
  }

  const resolvedRoot = dirCheck.rootDir;
  const persist = body["persist"] === true;

  if (persist) {
    const initRes = initWorkspaceState(resolvedRoot, { snapshotCache });
    if (initRes.tag === "Err") {
      sendJson(res, 422, { ok: false, error: initRes.error });
      return;
    }
  }

  const extracted = extractAutoWorkspaceState0(resolvedRoot);
  const paths = workspaceAileronPaths(resolvedRoot);
  const initialized = existsSync(paths.statePath);

  let invariantsCount = 0;
  let stateVersion = extracted.state.version;
  if (initialized) {
    const invRes = loadWorkspaceInvariants(resolvedRoot);
    if (invRes.tag === "Ok") {
      invariantsCount = invRes.value.rules.length;
      stateVersion = invRes.value.stateVersion;
    }
  }

  let activeDelta: WorkspaceDesignContract | null = null;
  const deltaRes = loadActiveDeltaContract(resolvedRoot);
  if (deltaRes.tag === "Ok") {
    activeDelta = deltaRes.value;
  }

  const topPorts: WorkspaceDiscoveredPortSummary[] = extracted.ports.slice(0, 30).map((p) => ({
    portId: p.portId,
    kind: p.kind,
    category: p.category,
    source: p.source,
    receiver: p.receiver,
    operations: [...p.operations],
    filePath: p.filePath,
    line: p.line,
  }));

  const sampleFileSet = new Set<string>();
  for (const p of extracted.ports) {
    if (p.filePath.length > 0) sampleFileSet.add(p.filePath);
    if (sampleFileSet.size >= 8) break;
  }
  if (sampleFileSet.size < 8) {
    for (const ent of extracted.entities) {
      if (ent.filePath.length > 0) sampleFileSet.add(ent.filePath);
      if (sampleFileSet.size >= 8) break;
    }
  }

  const payload: WorkspaceInspectApiResponse = {
    ok: true,
    rootDir: resolvedRoot,
    initialized,
    persisted: persist,
    stateVersion,
    filesScanned: extracted.filesScanned,
    portsCount: extracted.ports.length,
    portsByKind: extracted.portsByKind,
    ports: topPorts,
    entitiesCount: extracted.entities.length,
    channelEdgeCount: extracted.channelEdgeCount,
    invariantsCount,
    sampleFiles: [...sampleFileSet],
    activeDelta,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleWorkspaceDesignRoute(body: Record<string, unknown>, res: ServerResponse): void {
  const t0 = performance.now();
  const dirCheck = resolveValidatedDirectory(body["rootDir"]);
  if (!dirCheck.ok) {
    sendJson(res, 400, { ok: false, error: dirCheck.error });
    return;
  }

  const task = typeof body["task"] === "string" ? body["task"].trim() : "";
  if (task.length === 0) {
    sendJson(res, 400, { ok: false, error: "task must be a non-empty string" });
    return;
  }

  const persist = body["persist"] === true;
  const designRes = designWorkspaceStateDeltaSafe({
    workspaceRoot: dirCheck.rootDir,
    task,
    ...(asStringArray(body["targetFiles"]) ? { targetFiles: asStringArray(body["targetFiles"]) } : {}),
    ...(asStringArray(body["allowPorts"]) ? { allowPorts: asStringArray(body["allowPorts"]) } : {}),
    ...(asStringArray(body["forbidPorts"]) ? { forbidPorts: asStringArray(body["forbidPorts"]) } : {}),
    ...(asStringArray(body["requiredPorts"])
      ? { requiredPorts: asStringArray(body["requiredPorts"]) }
      : {}),
    ...(asStringArray(body["forbidSequentialLoopPorts"])
      ? { forbidSequentialLoopPorts: asStringArray(body["forbidSequentialLoopPorts"]) }
      : {}),
    persist,
  });

  if (designRes.tag === "Err") {
    sendJson(res, 422, { ok: false, error: designRes.error });
    return;
  }

  const contract = designRes.value;
  const payload: WorkspaceDesignApiResponse = {
    ok: true,
    rootDir: dirCheck.rootDir,
    persisted: persist,
    ...contract,
    contract,
    durationMs: Number((performance.now() - t0).toFixed(2)),
  };
  sendJson(res, 200, payload);
}

function handleWorkspaceCheckRoute(
  body: Record<string, unknown>,
  res: ServerResponse,
  astCache: AstMerkleCache,
  snapshotCache: WorkspaceSnapshotCache,
): void {
  const dirCheck = resolveValidatedDirectory(body["rootDir"]);
  if (!dirCheck.ok) {
    sendJson(res, 400, { ok: false, error: dirCheck.error });
    return;
  }

  const filePath = typeof body["filePath"] === "string" ? body["filePath"].trim() : "";
  if (filePath.length === 0) {
    sendJson(res, 400, { ok: false, error: "filePath must be a non-empty string" });
    return;
  }

  const candidateSource =
    typeof body["candidateSource"] === "string" ? body["candidateSource"] : undefined;

  const checkRes = evaluateFileAgainstWorkspaceInvariants(
    dirCheck.rootDir,
    filePath,
    candidateSource,
    astCache,
    snapshotCache,
  );
  if (checkRes.tag === "Err") {
    sendJson(res, 422, { ok: false, error: checkRes.error });
    return;
  }

  const val = checkRes.value;
  const payload: WorkspaceCheckApiResponse = {
    ok: true,
    passed: val.passed,
    rootDir: val.workspaceRoot,
    filePath: val.filePath,
    stateVersion: val.stateVersion,
    activeDeltaId: val.activeDeltaId,
    cacheHit: val.cacheHit,
    observedPorts: val.observedPorts,
    sequentialLoopPorts: val.sequentialLoopPorts,
    parallelPorts: val.parallelPorts,
    rulesEvaluated: val.rulesEvaluated,
    violations: val.violations,
    durationMs: val.durationMs,
  };
  sendJson(res, 200, payload);
}

/**
 * Starts the Zero-CDN local Aileron Twin Studio HTTP server on loopback (default 127.0.0.1:0).
 */
const DEFAULT_WEB_DIST_DIR = resolve(import.meta.dir, "..", "web", "dist");

function assetContentType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".json":
      return "application/json; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function loadBuiltIndexHtml(webDistDir: string): string | null {
  const indexPath = resolve(webDistDir, "index.html");
  if (!existsSync(indexPath)) return null;
  try {
    if (!statSync(indexPath).isFile()) return null;
    return readFileSync(indexPath, "utf8");
  } catch {
    return null;
  }
}

function resolveSafeAssetPath(webDistDir: string, pathname: string): string | null {
  if (!pathname.startsWith("/assets/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice("/assets/".length));
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.includes("..")
  ) {
    return null;
  }
  const assetsRoot = resolve(webDistDir, "assets");
  const candidate = resolve(assetsRoot, decoded);
  const rel = relative(assetsRoot, candidate);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  if (!existsSync(candidate)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

export async function startTwinUiServer(
  options: TwinUiServerOptions = {},
): Promise<TwinUiServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const astCache = options.astCache ?? new AstMerkleCache();
  const snapshotCache = createWorkspaceSnapshotCache();
  const startedAt = performance.now();
  const webDistDir = options.webDistDir ?? DEFAULT_WEB_DIST_DIR;
  const builtIndexHtml = loadBuiltIndexHtml(webDistDir);
  const fallbackHtmlDoc = renderTwinStudioHtml({
    workspaceRoot: options.workspaceRoot,
    title: options.title,
  });
  const htmlDoc = builtIndexHtml ?? fallbackHtmlDoc;

  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const pathname = rawUrl.split("?")[0] ?? "/";

      if (pathname === "/" || pathname === "/index.html") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(htmlDoc);
        return;
      }

      if (pathname.startsWith("/assets/")) {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        const assetPath = resolveSafeAssetPath(webDistDir, pathname);
        if (!assetPath) {
          sendJson(res, 404, { ok: false, error: `Asset not found: ${pathname}` });
          return;
        }
        const bytes = readFileSync(assetPath);
        res.writeHead(200, {
          "content-type": assetContentType(assetPath),
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        });
        res.end(bytes);
        return;
      }

      if (pathname === "/api/health") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          mode: "local-only",
          zeroCdn: true,
          uiBundle: builtIndexHtml !== null ? "aileron-shadcn-v2" : "fallback",
          workspaceRoot: options.workspaceRoot ?? null,
          daemonAttached: Boolean(options.daemonBaseUrl),
          astCacheEntries: astCache.uniqueRevisions,
          uptimeMs: Number((performance.now() - startedAt).toFixed(2)),
        });
        return;
      }

      if (pathname === "/api/v2/demo") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "GET required" });
          return;
        }
        handleV2DemoRoute(res);
        return;
      }

      if (pathname === "/api/workspace/presets") {
        if (method !== "GET") {
          sendJson(res, 405, { ok: false, error: "GET required" });
          return;
        }
        handleWorkspacePresetsRoute(res, options.workspaceRoot);
        return;
      }

      if (
        pathname === "/api/audit" ||
        pathname === "/api/diff" ||
        pathname === "/api/what-if" ||
        pathname === "/api/v2/bootstrap" ||
        pathname === "/api/v2/delta" ||
        pathname === "/api/v2/validate" ||
        pathname === "/api/v2/drift" ||
        pathname === "/api/workspace/inspect" ||
        pathname === "/api/workspace/design" ||
        pathname === "/api/workspace/check"
      ) {
        if (method !== "POST") {
          sendJson(res, 405, { ok: false, error: "POST required" });
          return;
        }
        const parsed = await readJsonBody(req, maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        if (pathname === "/api/what-if") {
          const result = await executeWhatIfSimulation(parsed.data as WhatIfApiRequest);
          sendJson(res, 200, result);
          return;
        }
        if (pathname === "/api/audit") {
          await handleAuditRoute(parsed.data, res, astCache, options.workspaceRoot);
          return;
        }
        if (pathname === "/api/diff") {
          await handleDiffRoute(parsed.data, res, astCache, options.workspaceRoot);
          return;
        }
        if (pathname === "/api/v2/bootstrap") {
          handleV2BootstrapRoute(parsed.data, res);
          return;
        }
        if (pathname === "/api/v2/delta") {
          handleV2DeltaRoute(parsed.data, res);
          return;
        }
        if (pathname === "/api/v2/validate") {
          handleV2ValidateRoute(parsed.data, res);
          return;
        }
        if (pathname === "/api/workspace/inspect") {
          handleWorkspaceInspectRoute(parsed.data, res, snapshotCache);
          return;
        }
        if (pathname === "/api/workspace/design") {
          handleWorkspaceDesignRoute(parsed.data, res);
          return;
        }
        if (pathname === "/api/workspace/check") {
          handleWorkspaceCheckRoute(parsed.data, res, astCache, snapshotCache);
          return;
        }
        handleV2DriftRoute(parsed.data, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${pathname}` });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? requestedPort;
  const baseUrl = `http://${host}:${boundPort}`;

  return {
    server,
    host,
    port: boundPort,
    baseUrl,
    astCache,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let port = 4731;
  let workspaceRoot: string | undefined;
  let daemonBaseUrl: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1]) {
      port = Number(args[++i]);
    } else if (a === "--workspace" && args[i + 1]) {
      workspaceRoot = args[++i];
    } else if (a === "--daemon-url" && args[i + 1]) {
      daemonBaseUrl = args[++i];
    }
  }
  const handle = await startTwinUiServer({
    host: "127.0.0.1",
    port: Number.isFinite(port) ? port : 4731,
    workspaceRoot,
    daemonBaseUrl,
  });
  process.stdout.write(`Aileron Twin Studio listening on ${handle.baseUrl}\n`);
}
