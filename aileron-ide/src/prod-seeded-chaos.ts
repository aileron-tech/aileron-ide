// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Production-Log-Seeded Auto-Chaos & Virtual-Time Pool Overload Simulator (H6.2).
 *
 * Bridges anonymized empirical production profiles (matching log-world-calibrator.ts
 * / .wingbox/prod-world.json) directly into:
 *   1) Risk-prioritized FaultSchedule synthesis (`synthesizeProdSeededSchedule`):
 *      ranks chaos fault modes by empirical production probability * impact weight
 *      under a fixed probe budget K.
 *   2) Virtual-Time Pool Contention & Retry-Storm Replay (`simulateVirtualPoolOverload`):
 *      uses createVirtualClock from zero-adapter-runtime.ts to simulate concurrent
 *      burst traffic against real async operations backed by a bounded connection
 *      pool, acquire queue, empirical latency curve, and transient fault injection
 *      in <50 ms wall-clock time.
 *
 * Strictly generic, anonymized numeric/abstract profiles only, ASCII-only,
 * zero TypeScript `any`, 100% local deterministic execution. */

import { performance } from "node:perf_hooks";
import {
  DEFAULT_CHAOS_VOCABULARY,
  runAutoChaosMatrix,
  type AutoChaosMatrixOptions,
  type AutoChaosMatrixReport,
  type ChaosFaultMode,
} from "./auto-chaos-engine.ts";
import {
  exportEmpiricalProfile,
  type EmpiricalWorldProfile,
  type ProdWorldModel,
} from "./log-world-calibrator.ts";
import type { FaultSchedule } from "./sil-twin-domain.ts";
import {
  createVirtualClock,
  DEFAULT_FIXED_NOW_MS,
  type VirtualClock,
  type ZeroAdapterTargetSpec,
} from "./zero-adapter-runtime.ts";

export type BoundaryKind = "http" | "stream" | "db_pool" | "callback";

export interface LatencyCurveMs {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max?: number;
}

export interface AnonymizedPoolProfile {
  readonly maxConnections: number;
  readonly maxPending: number;
  readonly acquireP50Ms?: number;
  readonly acquireP95Ms: number;
  readonly acquireP99Ms?: number;
  readonly statementP95Ms?: number;
  readonly statementP99Ms?: number;
  readonly acquireTimeoutMs?: number;
}

export interface AnonymizedEndpointProfile {
  readonly endpointKey: string;
  readonly trafficShare: number;
  readonly boundaryKind?: BoundaryKind;
  readonly errorRate?: number;
  readonly statusCodeRates?: Readonly<Record<string, number>>;
  readonly p95Ms?: number;
  readonly p99Ms?: number;
  readonly timeoutMs?: number;
}

export interface AnonymizedProdProfile {
  readonly version: "prod-chaos-profile-v1";
  readonly statusCodeRates: Readonly<Record<string, number>>;
  readonly latencyCurveMs: LatencyCurveMs;
  readonly defaultTimeoutMs?: number;
  readonly timeoutThresholdsMs?: Readonly<Record<string, number>>;
  readonly pool?: AnonymizedPoolProfile;
  readonly hotEndpoints?: readonly AnonymizedEndpointProfile[];
  readonly observedBoundaryFaultRates?: Readonly<Record<string, number>>;
  readonly largePayloadRisk?: boolean;
}

export interface ProdSeededProbe {
  readonly rank: number;
  readonly boundary: string;
  readonly mode: ChaosFaultMode;
  readonly riskScore: number;
  readonly empiricalProbability: number;
  readonly impactWeight: number;
  readonly endpointWeight: number;
  readonly saturationMultiplier: number;
  readonly retryAfterSeconds?: number;
  readonly rationale: string;
}

export interface ProdSeededFaultSchedule {
  readonly version: "prod-seeded-schedule-v1";
  readonly seed: number;
  readonly probeBudgetK: number;
  readonly totalCandidatesEvaluated: number;
  readonly poolSaturated: boolean;
  readonly probes: readonly ProdSeededProbe[];
  readonly rankedModes: readonly ChaosFaultMode[];
  readonly silFaultSchedule: FaultSchedule;
  readonly poolOverloadRecommended: boolean;
  readonly recommendedPoolConfig: PoolOverloadConfig;
}

export interface ProdSeededScheduleOptions {
  readonly probeBudgetK?: number;
  readonly candidateModes?: readonly ChaosFaultMode[];
  readonly candidateBoundaries?: readonly string[];
  readonly impactWeights?: Readonly<Partial<Record<ChaosFaultMode, number>>>;
  readonly seed?: number;
}

export type PoolTransientFailureMode = "429" | "503" | "timeout" | "pool_reset";

export interface PoolOverloadConfig {
  readonly maxConnections: number;
  readonly maxPending: number;
  readonly acquireTimeoutMs: number;
  readonly serviceTimeP50Ms: number;
  readonly serviceTimeP95Ms: number;
  readonly serviceTimeP99Ms: number;
  readonly transientFailureRate: number;
  readonly transientFailureMode: PoolTransientFailureMode;
  readonly burstConcurrency: number;
  readonly arrivalSpacingMs?: number;
  readonly maxVirtualTimeMs?: number;
  readonly maxSteps?: number;
  readonly seed?: number;
  readonly fixedNowMs?: number;
  readonly retryAmplificationThreshold?: number;
  readonly starvationFailureRateThreshold?: number;
  readonly retryAfterSeconds?: number;
}

export class VirtualPoolError extends Error {
  public readonly code:
    | "POOL_EXHAUSTED_OVERFLOW"
    | "POOL_ACQUIRE_TIMEOUT"
    | "POOL_REENTRANT_DEADLOCK"
    | "UPSTREAM_TRANSIENT_429"
    | "UPSTREAM_TRANSIENT_503"
    | "UPSTREAM_TRANSIENT_TIMEOUT"
    | "UPSTREAM_POOL_RESET";
  public readonly statusCode?: number;
  public readonly retryAfterSeconds?: number;

  constructor(
    code: VirtualPoolError["code"],
    message: string,
    options?: { readonly statusCode?: number; readonly retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = "VirtualPoolError";
    this.code = code;
    this.statusCode = options?.statusCode;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export interface VirtualPoolLease {
  readonly leaseId: number;
  readonly acquiredAtVirtualMs: number;
  readonly acquireWaitMs: number;
  readonly serviceDelayMs: number;
  executeWork(overrideWorkMs?: number): Promise<{ readonly ok: true; readonly latencyMs: number }>;
  release(): void;
  isReleased(): boolean;
}

export interface VirtualPoolTaskContext {
  readonly requestId: number;
  readonly clock: VirtualClock;
  readonly config: Readonly<PoolOverloadConfig>;
  sleep(ms: number): Promise<void>;
  nextRandom(): number;
  acquireConnection(label?: string): Promise<VirtualPoolLease>;
  recordLogicalRetry(): void;
}

export type PoolOverloadAnomalyKind =
  | "retry_storm"
  | "pool_starvation"
  | "reentrant_pool_deadlock"
  | "connection_leak"
  | "queue_overflow"
  | "unsettled_deadlock";

export interface PoolOverloadAnomaly {
  readonly kind: PoolOverloadAnomalyKind;
  readonly severity: "high" | "medium";
  readonly detail: string;
  readonly metricValue: number;
  readonly threshold: number;
}

export interface PoolOverloadMetrics {
  readonly initialRequests: number;
  readonly totalAcquireAttempts: number;
  readonly totalLogicalRetries: number;
  readonly retryAmplificationFactor: number;
  readonly succeededRequests: number;
  readonly failedRequests: number;
  readonly unsettledRequests: number;
  readonly poolOverflowRejections: number;
  readonly acquireTimeoutCount: number;
  readonly transientFaultsInjected: number;
  readonly reentrantDeadlockCount: number;
  readonly leakedConnections: number;
  readonly peakActiveConnections: number;
  readonly peakQueueDepth: number;
  readonly maxObservedAcquireWaitMs: number;
  readonly p95AcquireWaitMs: number;
  readonly virtualElapsedMs: number;
  readonly wallClockMs: number;
  readonly speedupVsRealTime: number;
}

export interface PoolOverloadReport {
  readonly passed: boolean;
  readonly retryStormDetected: boolean;
  readonly starvationDetected: boolean;
  readonly deadlockDetected: boolean;
  readonly anomalies: readonly PoolOverloadAnomaly[];
  readonly metrics: PoolOverloadMetrics;
  readonly errorBreakdown: Readonly<Record<string, number>>;
}

export interface ProdSeededAutoChaosReport {
  readonly schedule: ProdSeededFaultSchedule;
  readonly matrix: AutoChaosMatrixReport;
}

export interface HybridScheduleHookInput {
  readonly hotspots: readonly { readonly boundary?: string; readonly kind: string }[];
  readonly defaultModes: readonly ChaosFaultMode[];
  readonly maxProbes?: number;
}

export type HybridProdSeededScheduleFn = (
  req: HybridScheduleHookInput,
) => readonly ChaosFaultMode[];

const DEFAULT_IMPACT_WEIGHTS: Readonly<Record<ChaosFaultMode, number>> = {
  callback_hang: 1.0,
  http_429_retry_after: 0.95,
  stream_abort: 0.9,
  network_throw: 0.88,
  http_500: 0.85,
  http_401: 0.8,
  http_404: 0.55,
  empty_string: 0.45,
  clone_integrity_probe: 0.4,
};

const RETRY_AMPLIFYING_MODES: ReadonlySet<ChaosFaultMode> = new Set<ChaosFaultMode>([
  "http_429_retry_after",
  "http_500",
  "network_throw",
  "stream_abort",
  "callback_hang",
]);

const LAPLACE_PRIOR = 0.0001;

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function safeNonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function isProdWorldModel(input: AnonymizedProdProfile | ProdWorldModel): input is ProdWorldModel {
  return "parsedEvents" in input && "eventCounts" in input && "observedFaultBoundaries" in input;
}

function detectPoolSaturation(pool: AnonymizedPoolProfile | undefined): boolean {
  if (!pool) return false;
  const ratio = pool.maxConnections > 0 ? pool.maxPending / pool.maxConnections : 0;
  return pool.acquireP95Ms >= 100 || ratio >= 4 || pool.maxPending >= 50;
}

function normalizeRateMap(raw: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  const entries = Object.entries(raw).filter(
    ([, v]) => typeof v === "number" && Number.isFinite(v) && v > 0,
  );
  if (entries.length === 0) return out;
  const maxVal = Math.max(...entries.map(([, v]) => v));
  const sumVal = entries.reduce((acc, [, v]) => acc + v, 0);
  // If values are already probabilities <= 1, keep as-is; if counts > 1, normalize by total.
  const denom = maxVal > 1 ? Math.max(sumVal, 1) : 1;
  for (const [k, v] of entries) {
    out[k.toLowerCase()] = clamp01(v / denom);
  }
  return out;
}

/**
 * Extracts a strictly anonymized, privacy-safe AnonymizedProdProfile from a
 * calibrated ProdWorldModel (from .wingbox/prod-world.json or log-world-calibrator.ts).
 * Strips raw entity names and keeps only aggregate rates, latency curves, and pool stats.
 */
export function buildAnonymizedProdProfileFromWorld(
  prod: ProdWorldModel,
  overrides?: Partial<Omit<AnonymizedProdProfile, "version">>,
): AnonymizedProdProfile {
  const empirical: EmpiricalWorldProfile = exportEmpiricalProfile(prod);
  const totalEvents = Math.max(prod.parsedEvents, 1);

  const rawRates: Record<string, number> = {};
  const bumpRate = (key: string, count: number): void => {
    rawRates[key] = clamp01((rawRates[key] ?? 0) + count / totalEvents);
  };

  for (const [evKey, count] of Object.entries(prod.eventCounts)) {
    if (!Number.isFinite(count) || count <= 0) continue;
    const lower = evKey.toLowerCase();
    if (/(?:401|unauth)/.test(lower)) bumpRate("401", count);
    else if (/(?:403|forbid)/.test(lower)) bumpRate("403", count);
    else if (/(?:404|not_found|notfound)/.test(lower)) bumpRate("404", count);
    else if (/(?:429|rate_limit|ratelimit|throttl)/.test(lower)) bumpRate("429", count);
    else if (/(?:502|bad_gateway)/.test(lower)) bumpRate("502", count);
    else if (/(?:503|unavailable|overload)/.test(lower)) bumpRate("503", count);
    else if (/(?:504|gateway_timeout)/.test(lower)) bumpRate("504", count);
    else if (/(?:500|internal_error|server_error)/.test(lower)) bumpRate("500", count);
    else if (/(?:stream_abort|premature_close|aborted|idle_timeout|stall)/.test(lower)) {
      bumpRate("stream_abort", count);
    } else if (/(?:hang|callback_timeout|deadlock|pool_timeout|acquire_timeout)/.test(lower)) {
      bumpRate("callback_hang", count);
    } else if (/(?:econnreset|etimedout|network|socket|conn_refused|dns)/.test(lower)) {
      bumpRate("network_error", count);
    } else if (/(?:empty_body|empty_string|blank_input)/.test(lower)) {
      bumpRate("empty_payload", count);
    }
  }

  for (const [bndKey, faultCount] of Object.entries(prod.observedFaultBoundaries)) {
    if (!Number.isFinite(faultCount) || faultCount <= 0) continue;
    const lower = bndKey.toLowerCase();
    const prefix = lower.split(":")[0] ?? "";
    if (prefix === "db" || /(?:db|pool|sql|repo)/.test(lower)) {
      bumpRate("callback_hang", faultCount * 0.6);
      bumpRate("503", faultCount * 0.4);
    } else if (prefix === "mq" || /(?:stream|sse|socket|broker)/.test(lower)) {
      bumpRate("stream_abort", faultCount * 0.5);
      bumpRate("callback_hang", faultCount * 0.5);
    } else {
      bumpRate("network_error", faultCount * 0.5);
      bumpRate("500", faultCount * 0.5);
    }
  }

  const acquireUs = prod.tailLatenciesUs?.["acquire"];
  const stmtUs = prod.tailLatenciesUs?.["statement"];
  const allLatencies = Object.values(prod.tailLatenciesUs ?? {});
  const maxP50Ms =
    allLatencies.length > 0
      ? Math.max(...allLatencies.map((l) => (l.p50 ?? l.p95 * 0.35) / 1000))
      : 20;
  const maxP95Ms =
    allLatencies.length > 0
      ? Math.max(...allLatencies.map((l) => l.p95 / 1000))
      : 80;
  const maxP99Ms =
    allLatencies.length > 0
      ? Math.max(...allLatencies.map((l) => (l.p99 ?? l.max) / 1000))
      : 180;
  const maxPeakMs =
    allLatencies.length > 0
      ? Math.max(...allLatencies.map((l) => l.max / 1000))
      : 300;

  const pool: AnonymizedPoolProfile | undefined =
    empirical.poolMaxOpen !== undefined ||
    empirical.poolMaxPending !== undefined ||
    empirical.poolAcquireP95Ms !== undefined
      ? {
          maxConnections: Math.max(1, Math.round(empirical.poolMaxOpen ?? 8)),
          maxPending: Math.max(1, Math.round(empirical.poolMaxPending ?? 16)),
          acquireP50Ms: acquireUs?.p50 !== undefined ? Number((acquireUs.p50 / 1000).toFixed(2)) : undefined,
          acquireP95Ms: empirical.poolAcquireP95Ms ?? Number((maxP95Ms * 0.6).toFixed(2)),
          acquireP99Ms: empirical.poolAcquireP99Ms,
          statementP95Ms: empirical.poolStatementP95Ms ?? (stmtUs ? Number((stmtUs.p95 / 1000).toFixed(2)) : undefined),
          statementP99Ms: empirical.poolStatementP99Ms,
        }
      : undefined;

  const mergedRates: Record<string, number> = {
    ...rawRates,
    ...(overrides?.statusCodeRates ? normalizeRateMap(overrides.statusCodeRates) : {}),
  };

  return {
    version: "prod-chaos-profile-v1",
    statusCodeRates: mergedRates,
    latencyCurveMs: overrides?.latencyCurveMs ?? {
      p50: Number(maxP50Ms.toFixed(2)),
      p95: Number(maxP95Ms.toFixed(2)),
      p99: Number(maxP99Ms.toFixed(2)),
      max: Number(maxPeakMs.toFixed(2)),
    },
    ...(overrides?.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: overrides.defaultTimeoutMs } : {}),
    ...(overrides?.timeoutThresholdsMs ? { timeoutThresholdsMs: overrides.timeoutThresholdsMs } : {}),
    ...(overrides?.pool ?? pool ? { pool: overrides?.pool ?? pool } : {}),
    ...(overrides?.hotEndpoints ? { hotEndpoints: overrides.hotEndpoints } : {}),
    ...(overrides?.observedBoundaryFaultRates
      ? { observedBoundaryFaultRates: overrides.observedBoundaryFaultRates }
      : {}),
    ...(overrides?.largePayloadRisk ?? empirical.largePayloadRisk
      ? { largePayloadRisk: overrides?.largePayloadRisk ?? empirical.largePayloadRisk }
      : {}),
  };
}

function estimateModeProbability(
  mode: ChaosFaultMode,
  rates: Readonly<Record<string, number>>,
  latency: LatencyCurveMs,
  timeoutMs: number | undefined,
  pool: AnonymizedPoolProfile | undefined,
  largePayloadRisk: boolean,
  boundaryFaultRate: number,
  boundaryKind: BoundaryKind | undefined,
): { readonly probability: number; readonly reason: string } {
  const r = (key: string): number => rates[key] ?? 0;
  const r5xx = clamp01(r("500") + r("502") + r("503") + r("504"));
  const r502to504 = clamp01(r("502") + r("503") + r("504"));
  const poolSaturated = detectPoolSaturation(pool);
  const timeoutProximity =
    timeoutMs !== undefined && timeoutMs > 0
      ? clamp01(Math.max(0, (latency.p99 / timeoutMs - 0.65) / 0.35))
      : 0;
  const poolPressure = pool
    ? clamp01(
        Math.max(
          pool.acquireP95Ms / 250,
          pool.maxConnections > 0 ? pool.maxPending / (pool.maxConnections * 8) : 0,
        ),
      )
    : 0;

  let prob = LAPLACE_PRIOR;
  const reasons: string[] = [];

  switch (mode) {
    case "http_401": {
      prob = clamp01(r("401") + 0.45 * r("403") + LAPLACE_PRIOR);
      if (r("401") > 0 || r("403") > 0) {
        reasons.push(`auth_err_rate=${(r("401") + r("403")).toFixed(3)}`);
      }
      break;
    }
    case "http_429_retry_after": {
      const rateLimitBase = r("429") + (poolSaturated ? 0.12 * poolPressure : 0);
      prob = clamp01(rateLimitBase + LAPLACE_PRIOR);
      if (r("429") > 0) reasons.push(`http_429_rate=${r("429").toFixed(3)}`);
      if (poolSaturated) reasons.push("pool_saturation_throttle_risk");
      break;
    }
    case "http_500": {
      prob = clamp01(r5xx + 0.25 * boundaryFaultRate + LAPLACE_PRIOR);
      if (r5xx > 0) reasons.push(`http_5xx_rate=${r5xx.toFixed(3)}`);
      break;
    }
    case "http_404": {
      prob = clamp01(r("404") + LAPLACE_PRIOR);
      if (r("404") > 0) reasons.push(`http_404_rate=${r("404").toFixed(3)}`);
      break;
    }
    case "network_throw": {
      prob = clamp01(
        r("network_error") + 0.35 * r502to504 + 0.4 * boundaryFaultRate + LAPLACE_PRIOR,
      );
      if (r("network_error") > 0) reasons.push(`net_err_rate=${r("network_error").toFixed(3)}`);
      if (r502to504 > 0) reasons.push(`upstream_502_504=${r502to504.toFixed(3)}`);
      break;
    }
    case "stream_abort": {
      const streamBoost = boundaryKind === "stream" ? 0.18 : 0;
      prob = clamp01(
        r("stream_abort") + 0.45 * timeoutProximity + streamBoost + 0.2 * r("network_error") + LAPLACE_PRIOR,
      );
      if (r("stream_abort") > 0) reasons.push(`stream_abort_rate=${r("stream_abort").toFixed(3)}`);
      if (timeoutProximity > 0) reasons.push(`p99_near_timeout(${latency.p99}ms/${timeoutMs}ms)`);
      break;
    }
    case "callback_hang": {
      const cbBoost = boundaryKind === "callback" || boundaryKind === "db_pool" ? 0.15 : 0;
      prob = clamp01(
        r("callback_hang") +
          0.55 * timeoutProximity +
          (poolSaturated ? 0.4 * poolPressure : 0) +
          cbBoost +
          LAPLACE_PRIOR,
      );
      if (r("callback_hang") > 0) reasons.push(`hang_rate=${r("callback_hang").toFixed(3)}`);
      if (timeoutProximity > 0) reasons.push(`p99_timeout_pressure=${timeoutProximity.toFixed(2)}`);
      if (poolSaturated) reasons.push(`pool_pressure=${poolPressure.toFixed(2)}`);
      break;
    }
    case "empty_string": {
      prob = clamp01(r("empty_payload") + 0.005);
      if (r("empty_payload") > 0) reasons.push(`empty_payload_rate=${r("empty_payload").toFixed(3)}`);
      break;
    }
    case "clone_integrity_probe": {
      prob = clamp01((largePayloadRisk ? 0.06 : 0.004) + r("clone_error"));
      if (largePayloadRisk) reasons.push("large_payload_risk");
      break;
    }
  }

  if (reasons.length === 0) {
    reasons.push("prior_fallback");
  }
  return { probability: Number(prob.toFixed(6)), reason: reasons.join("; ") };
}

function buildRecommendedPoolConfig(
  profile: AnonymizedProdProfile,
  seed: number,
): PoolOverloadConfig {
  const pool = profile.pool;
  const rates = normalizeRateMap(profile.statusCodeRates);
  const transientRate = clamp01(
    Math.max(
      0.08,
      (rates["429"] ?? 0) + (rates["503"] ?? 0) + (rates["500"] ?? 0) + (rates["network_error"] ?? 0),
    ),
  );
  const dominantFailureMode: PoolTransientFailureMode =
    (rates["429"] ?? 0) >= Math.max(rates["503"] ?? 0, rates["500"] ?? 0, rates["network_error"] ?? 0) &&
    (rates["429"] ?? 0) > 0
      ? "429"
      : (rates["callback_hang"] ?? 0) > (rates["503"] ?? 0)
        ? "timeout"
        : "503";

  const maxConnections = Math.max(1, Math.round(pool?.maxConnections ?? 4));
  const maxPending = Math.max(maxConnections, Math.round(pool?.maxPending ?? maxConnections * 4));
  const p50 = safeNonNegative(pool?.statementP95Ms ? pool.statementP95Ms * 0.4 : profile.latencyCurveMs.p50, 20);
  const p95 = safeNonNegative(pool?.statementP95Ms ?? profile.latencyCurveMs.p95, 80);
  const p99 = safeNonNegative(pool?.statementP99Ms ?? profile.latencyCurveMs.p99, Math.max(p95 * 1.5, 150));
  const acquireTimeoutMs = Math.max(
    50,
    Math.round(pool?.acquireTimeoutMs ?? Math.max(profile.defaultTimeoutMs ?? 500, p95 * 2)),
  );
  const burstConcurrency = Math.min(64, Math.max(maxConnections * 4, Math.min(maxPending, 24)));

  return {
    maxConnections,
    maxPending,
    acquireTimeoutMs,
    serviceTimeP50Ms: Number(Math.max(1, p50).toFixed(2)),
    serviceTimeP95Ms: Number(Math.max(p50, p95).toFixed(2)),
    serviceTimeP99Ms: Number(Math.max(p95, p99).toFixed(2)),
    transientFailureRate: Number(Math.min(0.6, transientRate).toFixed(4)),
    transientFailureMode: dominantFailureMode,
    burstConcurrency,
    arrivalSpacingMs: 0,
    maxVirtualTimeMs: Math.max(30_000, acquireTimeoutMs * 20),
    seed,
  };
}

/**
 * Converts a ProdSeededFaultSchedule into a sil-twin-domain.ts compatible FaultSchedule.
 */
export function toSilFaultSchedule(schedule: ProdSeededFaultSchedule): FaultSchedule {
  const codeSet = new Set<number>();
  for (const probe of schedule.probes) {
    if (probe.mode === "http_401") codeSet.add(401);
    else if (probe.mode === "http_404") codeSet.add(404);
    else if (probe.mode === "http_429_retry_after") codeSet.add(429);
    else if (probe.mode === "http_500") codeSet.add(500);
    else if (probe.mode === "network_throw" || probe.mode === "stream_abort") codeSet.add(503);
    else if (probe.mode === "callback_hang") codeSet.add(504);
  }
  const codes = [...codeSet];
  const avgProb =
    schedule.probes.length > 0
      ? schedule.probes.reduce((acc, p) => acc + p.empiricalProbability, 0) / schedule.probes.length
      : 0;
  return {
    seed: schedule.seed,
    rate: Number(clamp01(avgProb).toFixed(4)),
    codes: codes.length > 0 ? codes : [429, 503],
  };
}

/**
 * Synthesizes a risk-prioritized FaultSchedule from an anonymized production profile
 * (or calibrated ProdWorldModel). Ranks (boundary, mode) chaos probes by:
 *   riskScore = empiricalProbability * impactWeight * endpointWeight * saturationMultiplier
 * and selects the top-K probes under fixed probeBudgetK.
 */
export function synthesizeProdSeededSchedule(
  inputProfile: AnonymizedProdProfile | ProdWorldModel,
  options: ProdSeededScheduleOptions = {},
): ProdSeededFaultSchedule {
  const profile = isProdWorldModel(inputProfile)
    ? buildAnonymizedProdProfileFromWorld(inputProfile)
    : inputProfile;
  const seed = options.seed ?? 42;
  const probeBudgetK = Math.max(1, Math.floor(options.probeBudgetK ?? 5));
  const candidateModes = options.candidateModes ?? DEFAULT_CHAOS_VOCABULARY;
  const baseRates = normalizeRateMap(profile.statusCodeRates);
  const poolSaturated = detectPoolSaturation(profile.pool);

  const endpointMap = new Map<string, AnonymizedEndpointProfile>();
  for (const ep of profile.hotEndpoints ?? []) {
    endpointMap.set(ep.endpointKey, ep);
  }

  const boundaries: readonly string[] =
    options.candidateBoundaries && options.candidateBoundaries.length > 0
      ? [...new Set(options.candidateBoundaries)].sort()
      : endpointMap.size > 0
        ? [...endpointMap.keys()].sort()
        : ["default"];

  interface CandidateProbe {
    readonly boundary: string;
    readonly mode: ChaosFaultMode;
    readonly riskScore: number;
    readonly empiricalProbability: number;
    readonly impactWeight: number;
    readonly endpointWeight: number;
    readonly saturationMultiplier: number;
    readonly retryAfterSeconds?: number;
    readonly rationale: string;
  }

  const candidates: CandidateProbe[] = [];

  for (const boundary of boundaries) {
    const ep = endpointMap.get(boundary);
    const mergedRates: Record<string, number> = { ...baseRates };
    if (ep?.statusCodeRates) {
      const epNorm = normalizeRateMap(ep.statusCodeRates);
      for (const [k, v] of Object.entries(epNorm)) {
        mergedRates[k] = clamp01(Math.max(mergedRates[k] ?? 0, v));
      }
    }
    const latency: LatencyCurveMs = {
      p50: profile.latencyCurveMs.p50,
      p95: ep?.p95Ms ?? profile.latencyCurveMs.p95,
      p99: ep?.p99Ms ?? profile.latencyCurveMs.p99,
      max: profile.latencyCurveMs.max,
    };
    const timeoutMs =
      ep?.timeoutMs ??
      profile.timeoutThresholdsMs?.[boundary] ??
      profile.defaultTimeoutMs;
    const endpointWeight = Number((1 + clamp01(ep?.trafficShare ?? 0)).toFixed(4));
    const boundaryFaultRate = clamp01(
      profile.observedBoundaryFaultRates?.[boundary] ?? ep?.errorRate ?? 0,
    );

    for (const mode of candidateModes) {
      const impactWeight = clamp01(
        options.impactWeights?.[mode] ?? DEFAULT_IMPACT_WEIGHTS[mode],
      );
      const { probability, reason } = estimateModeProbability(
        mode,
        mergedRates,
        latency,
        timeoutMs,
        profile.pool,
        Boolean(profile.largePayloadRisk),
        boundaryFaultRate,
        ep?.boundaryKind,
      );
      const saturationMultiplier =
        poolSaturated && RETRY_AMPLIFYING_MODES.has(mode) ? 1.35 : 1.0;
      const riskScore = Number(
        (probability * impactWeight * endpointWeight * saturationMultiplier).toFixed(6),
      );
      const retryAfterSeconds =
        mode === "http_429_retry_after"
          ? Math.max(1, Math.min(60, Math.round((latency.p99 || 1000) / 500)))
          : undefined;
      candidates.push({
        boundary,
        mode,
        riskScore,
        empiricalProbability: probability,
        impactWeight,
        endpointWeight,
        saturationMultiplier,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        rationale: reason,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    if (b.empiricalProbability !== a.empiricalProbability) {
      return b.empiricalProbability - a.empiricalProbability;
    }
    if (b.impactWeight !== a.impactWeight) return b.impactWeight - a.impactWeight;
    if (a.boundary !== b.boundary) return a.boundary.localeCompare(b.boundary);
    return a.mode.localeCompare(b.mode);
  });

  const selected: ProdSeededProbe[] = candidates.slice(0, probeBudgetK).map((c, idx) => ({
    rank: idx + 1,
    boundary: c.boundary,
    mode: c.mode,
    riskScore: c.riskScore,
    empiricalProbability: c.empiricalProbability,
    impactWeight: c.impactWeight,
    endpointWeight: c.endpointWeight,
    saturationMultiplier: c.saturationMultiplier,
    ...(c.retryAfterSeconds !== undefined ? { retryAfterSeconds: c.retryAfterSeconds } : {}),
    rationale: c.rationale,
  }));

  const rankedModes: ChaosFaultMode[] = [];
  for (const p of selected) {
    if (!rankedModes.includes(p.mode)) rankedModes.push(p.mode);
  }

  const recommendedPoolConfig = buildRecommendedPoolConfig(profile, seed);
  const poolOverloadRecommended =
    poolSaturated ||
    (baseRates["429"] ?? 0) >= 0.02 ||
    (baseRates["503"] ?? 0) >= 0.02 ||
    (baseRates["callback_hang"] ?? 0) >= 0.01;

  const partialSchedule: ProdSeededFaultSchedule = {
    version: "prod-seeded-schedule-v1",
    seed,
    probeBudgetK,
    totalCandidatesEvaluated: candidates.length,
    poolSaturated,
    probes: selected,
    rankedModes,
    silFaultSchedule: { seed, rate: 0, codes: [429, 503] },
    poolOverloadRecommended,
    recommendedPoolConfig,
  };

  return {
    ...partialSchedule,
    silFaultSchedule: toSilFaultSchedule(partialSchedule),
  };
}

/**
 * Creates a pluggable schedule hook compatible with HybridVerificationRequest.prodSeededSchedule,
 * prioritizing candidate ChaosFaultModes from an anonymized production profile.
 */
export function createHybridProdSeededHook(
  profile: AnonymizedProdProfile | ProdWorldModel,
  options?: Omit<ProdSeededScheduleOptions, "candidateModes" | "candidateBoundaries">,
): HybridProdSeededScheduleFn {
  return (req: HybridScheduleHookInput): readonly ChaosFaultMode[] => {
    const hotspotBoundaries = [
      ...new Set(
        req.hotspots
          .map((h) => h.boundary)
          .filter((b): b is string => typeof b === "string" && b.length > 0),
      ),
    ];
    const budget = req.maxProbes ?? options?.probeBudgetK ?? req.defaultModes.length;
    const schedule = synthesizeProdSeededSchedule(profile, {
      ...options,
      probeBudgetK: Math.max(1, budget),
      candidateModes: req.defaultModes.length > 0 ? req.defaultModes : DEFAULT_CHAOS_VOCABULARY,
      ...(hotspotBoundaries.length > 0 ? { candidateBoundaries: hotspotBoundaries } : {}),
    });
    return schedule.rankedModes;
  };
}

/**
 * Executes Auto-Chaos on a ZeroAdapterTargetSpec prioritized by a production-seeded
 * FaultSchedule under a fixed probe budget K.
 */
export async function runProdSeededAutoChaos(
  target: ZeroAdapterTargetSpec,
  profile: AnonymizedProdProfile | ProdWorldModel,
  options?: ProdSeededScheduleOptions & Omit<AutoChaosMatrixOptions, "faultModes">,
): Promise<ProdSeededAutoChaosReport> {
  const schedule = synthesizeProdSeededSchedule(profile, options);
  const matrix = await runAutoChaosMatrix(target, {
    faultModes: schedule.rankedModes,
    hangTimeoutMs: options?.hangTimeoutMs,
    fixedNowMs: options?.fixedNowMs,
    overrideModuleSource: options?.overrideModuleSource,
    overrideTestSource: options?.overrideTestSource,
    maxTests: options?.maxTests,
  });
  return { schedule, matrix };
}

function sampleServiceLatencyMs(
  rng: () => number,
  p50: number,
  p95: number,
  p99: number,
): number {
  const u = rng();
  if (u < 0.5) {
    return Math.max(1, Math.round(p50 * (0.5 + u)));
  }
  if (u < 0.95) {
    const t = (u - 0.5) / 0.45;
    return Math.max(1, Math.round(p50 + t * Math.max(0, p95 - p50)));
  }
  const t = (u - 0.95) / 0.05;
  return Math.max(1, Math.round(p95 + t * Math.max(0, p99 - p95)));
}

function percentile(values: readonly number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * pct)));
  return sorted[idx] ?? 0;
}

interface PoolWaiter {
  readonly requestId: number;
  readonly enqueuedAtMs: number;
  readonly label: string;
  settled: boolean;
  readonly resolve: (lease: VirtualPoolLease) => void;
  readonly reject: (err: Error) => void;
  readonly cancelTimer: () => void;
}

/**
 * Virtual-Time Pool Contention & Retry-Storm Simulator.
 * Runs concurrent burst traffic against a real async worker function using a
 * deterministic VirtualClock (from zero-adapter-runtime.ts) so multi-second
 * backoff, acquire timeouts, pool starvation, and retry storms replay in <50 ms
 * wall-clock time with 100% determinism.
 */
export async function simulateVirtualPoolOverload<T>(
  config: PoolOverloadConfig,
  operation: (ctx: VirtualPoolTaskContext) => Promise<T>,
): Promise<PoolOverloadReport> {
  const wallStart = performance.now();
  const seed = config.seed ?? 42;
  const rng = createMulberry32(seed);
  const maxConnections = Math.max(1, Math.floor(config.maxConnections));
  const maxPending = Math.max(0, Math.floor(config.maxPending));
  const acquireTimeoutMs = Math.max(0, Math.floor(config.acquireTimeoutMs));
  const burstConcurrency = Math.max(1, Math.floor(config.burstConcurrency));
  const arrivalSpacingMs = Math.max(0, Math.floor(config.arrivalSpacingMs ?? 0));
  const maxVirtualTimeMs = Math.max(1000, Math.floor(config.maxVirtualTimeMs ?? 120_000));
  const maxSteps = Math.max(64, Math.floor(config.maxSteps ?? 8192));
  const retryAmpThreshold = config.retryAmplificationThreshold ?? 2.0;
  const starvationFailRateThreshold = config.starvationFailureRateThreshold ?? 0.25;
  const retryAfterSeconds = config.retryAfterSeconds ?? 2;

  const clock = createVirtualClock({
    fixedNowMs: config.fixedNowMs ?? DEFAULT_FIXED_NOW_MS,
    autoFastForwardTimeouts: false,
  });

  let nextLeaseId = 1;
  let activeConnections = 0;
  let peakActiveConnections = 0;
  let peakQueueDepth = 0;
  let totalAcquireAttempts = 0;
  let totalLogicalRetries = 0;
  let poolOverflowRejections = 0;
  let acquireTimeoutCount = 0;
  let transientFaultsInjected = 0;
  let reentrantDeadlockCount = 0;
  let leakedConnections = 0;
  const acquireWaitSamples: number[] = [];
  const waitQueue: PoolWaiter[] = [];
  const activeLeasesByRequest = new Map<number, Set<number>>();
  const errorBreakdown: Record<string, number> = {};

  const bumpError = (code: string): void => {
    errorBreakdown[code] = (errorBreakdown[code] ?? 0) + 1;
  };

  const makeTransientError = (): VirtualPoolError => {
    transientFaultsInjected++;
    switch (config.transientFailureMode) {
      case "429":
        return new VirtualPoolError(
          "UPSTREAM_TRANSIENT_429",
          `HTTP 429 Too Many Requests (Retry-After: ${retryAfterSeconds}s)`,
          { statusCode: 429, retryAfterSeconds },
        );
      case "503":
        return new VirtualPoolError(
          "UPSTREAM_TRANSIENT_503",
          "HTTP 503 Service Unavailable",
          { statusCode: 503 },
        );
      case "timeout":
        return new VirtualPoolError(
          "UPSTREAM_TRANSIENT_TIMEOUT",
          "Upstream operation timed out",
          { statusCode: 504 },
        );
      case "pool_reset":
        return new VirtualPoolError(
          "UPSTREAM_POOL_RESET",
          "Connection reset by peer (ECONNRESET)",
        );
    }
  };

  const sleepVirtual = (ms: number): Promise<void> => {
    const safeMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
    if (safeMs === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      clock.setTimeout(() => resolve(), safeMs);
    });
  };

  const grantLease = (requestId: number, waitMs: number): VirtualPoolLease => {
    const leaseId = nextLeaseId++;
    activeConnections++;
    if (activeConnections > peakActiveConnections) {
      peakActiveConnections = activeConnections;
    }
    acquireWaitSamples.push(waitMs);
    let heldSet = activeLeasesByRequest.get(requestId);
    if (!heldSet) {
      heldSet = new Set<number>();
      activeLeasesByRequest.set(requestId, heldSet);
    }
    heldSet.add(leaseId);

    const acquiredAtVirtualMs = clock.now();
    const serviceDelayMs = sampleServiceLatencyMs(
      rng,
      config.serviceTimeP50Ms,
      config.serviceTimeP95Ms,
      config.serviceTimeP99Ms,
    );
    let released = false;

    const release = (): void => {
      if (released) return;
      released = true;
      activeConnections = Math.max(0, activeConnections - 1);
      activeLeasesByRequest.get(requestId)?.delete(leaseId);

      while (waitQueue.length > 0 && activeConnections < maxConnections) {
        const next = waitQueue.shift();
        if (!next || next.settled) continue;
        next.settled = true;
        next.cancelTimer();
        const waited = Math.max(0, clock.now() - next.enqueuedAtMs);
        next.resolve(grantLease(next.requestId, waited));
      }
    };

    return {
      leaseId,
      acquiredAtVirtualMs,
      acquireWaitMs: waitMs,
      serviceDelayMs,
      executeWork: async (overrideWorkMs?: number) => {
        const workMs = overrideWorkMs ?? serviceDelayMs;
        await sleepVirtual(workMs);
        if (rng() < clamp01(config.transientFailureRate)) {
          throw makeTransientError();
        }
        return { ok: true as const, latencyMs: workMs };
      },
      release,
      isReleased: () => released,
    };
  };

  const acquireForRequest = (requestId: number, label = "default"): Promise<VirtualPoolLease> => {
    totalAcquireAttempts++;
    const alreadyHeld = activeLeasesByRequest.get(requestId)?.size ?? 0;
    if (alreadyHeld > 0 && activeConnections >= maxConnections) {
      reentrantDeadlockCount++;
      const err = new VirtualPoolError(
        "POOL_REENTRANT_DEADLOCK",
        `Request ${requestId} attempted nested pool acquire (${label}) while holding ${alreadyHeld} lease(s) on a saturated pool`,
      );
      bumpError(err.code);
      return Promise.reject(err);
    }

    if (activeConnections < maxConnections) {
      return Promise.resolve(grantLease(requestId, 0));
    }

    if (waitQueue.length >= maxPending) {
      poolOverflowRejections++;
      const err = new VirtualPoolError(
        "POOL_EXHAUSTED_OVERFLOW",
        `Pool queue overflow (active=${activeConnections}/${maxConnections}, pending=${waitQueue.length}/${maxPending})`,
        { statusCode: 503 },
      );
      bumpError(err.code);
      return Promise.reject(err);
    }

    return new Promise<VirtualPoolLease>((resolve, reject) => {
      const enqueuedAtMs = clock.now();
      let timerHandle: ReturnType<VirtualClock["setTimeout"]> | undefined;
      const waiter: PoolWaiter = {
        requestId,
        enqueuedAtMs,
        label,
        settled: false,
        resolve,
        reject,
        cancelTimer: () => {
          if (timerHandle !== undefined) {
            clock.clearTimeout(timerHandle);
            timerHandle = undefined;
          }
        },
      };

      if (acquireTimeoutMs > 0) {
        timerHandle = clock.setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = waitQueue.indexOf(waiter);
          if (idx >= 0) waitQueue.splice(idx, 1);
          acquireTimeoutCount++;
          const waited = Math.max(0, clock.now() - enqueuedAtMs);
          acquireWaitSamples.push(waited);
          const err = new VirtualPoolError(
            "POOL_ACQUIRE_TIMEOUT",
            `Pool acquire timed out after ${waited}ms waiting for connection (${label})`,
            { statusCode: 503 },
          );
          bumpError(err.code);
          reject(err);
        }, acquireTimeoutMs);
      }

      waitQueue.push(waiter);
      if (waitQueue.length > peakQueueDepth) {
        peakQueueDepth = waitQueue.length;
      }
    });
  };

  let succeededRequests = 0;
  let failedRequests = 0;
  let settledCount = 0;

  const launchTask = (requestId: number): void => {
    const ctx: VirtualPoolTaskContext = {
      requestId,
      clock,
      config,
      sleep: sleepVirtual,
      nextRandom: rng,
      acquireConnection: (label?: string) => acquireForRequest(requestId, label),
      recordLogicalRetry: () => {
        totalLogicalRetries++;
      },
    };

    void Promise.resolve()
      .then(() => operation(ctx))
      .then(
        () => {
          succeededRequests++;
          const stillHeld = activeLeasesByRequest.get(requestId)?.size ?? 0;
          if (stillHeld > 0) leakedConnections += stillHeld;
          settledCount++;
        },
        (err: unknown) => {
          failedRequests++;
          const stillHeld = activeLeasesByRequest.get(requestId)?.size ?? 0;
          if (stillHeld > 0) leakedConnections += stillHeld;
          if (err instanceof VirtualPoolError) {
            bumpError(err.code);
          } else if (err instanceof Error) {
            bumpError(err.name || "Error");
          } else {
            bumpError("UnknownError");
          }
          settledCount++;
        },
      );
  };

  for (let i = 0; i < burstConcurrency; i++) {
    const reqId = i + 1;
    if (arrivalSpacingMs > 0 && i > 0) {
      clock.setTimeout(() => launchTask(reqId), arrivalSpacingMs * i);
    } else {
      launchTask(reqId);
    }
  }

  let steps = 0;
  while (settledCount < burstConcurrency && steps < maxSteps) {
    // Allow microtasks from launched/resumed async workers to settle or enqueue timers.
    for (let m = 0; m < 6; m++) {
      await Promise.resolve();
    }
    if (settledCount >= burstConcurrency) break;
    const remainingVirtualMs = maxVirtualTimeMs - clock.getVirtualElapsedMs();
    if (remainingVirtualMs <= 0) break;
    if (clock.pendingCount() === 0) {
      // Allow real async I/O / Web Streams (ReadableStream, EventStream) a few event-loop turns
      // to settle before concluding a true deadlock when no virtual timers remain.
      for (let turn = 0; turn < 4 && settledCount < burstConcurrency && clock.pendingCount() === 0; turn++) {
        await new Promise<void>((resolveImmediate) => {
          setImmediate(resolveImmediate);
        });
        for (let m = 0; m < 4; m++) {
          await Promise.resolve();
        }
      }
      if (settledCount >= burstConcurrency || clock.pendingCount() === 0) {
        break;
      }
    }
    const fired = await clock.flushPendingTimeouts(1, remainingVirtualMs);
    steps++;
    if (fired === 0) break;
  }

  // Final microtask drain after last timer
  for (let m = 0; m < 6; m++) {
    await Promise.resolve();
  }

  const virtualElapsedMs = clock.getVirtualElapsedMs();
  clock.clearAll();
  const wallClockMs = Number(Math.max(0.01, performance.now() - wallStart).toFixed(2));
  const speedupVsRealTime = Number((virtualElapsedMs / Math.max(wallClockMs, 0.05)).toFixed(1));
  const unsettledRequests = Math.max(0, burstConcurrency - settledCount);
  const retryAmplificationFactor = Number(
    (Math.max(totalAcquireAttempts, burstConcurrency + totalLogicalRetries) / burstConcurrency).toFixed(2),
  );
  const maxObservedAcquireWaitMs =
    acquireWaitSamples.length > 0 ? Math.max(...acquireWaitSamples) : 0;
  const p95AcquireWaitMs = Number(percentile(acquireWaitSamples, 0.95).toFixed(2));
  const failureRate = failedRequests / burstConcurrency;

  const anomalies: PoolOverloadAnomaly[] = [];
  if (reentrantDeadlockCount > 0) {
    anomalies.push({
      kind: "reentrant_pool_deadlock",
      severity: "high",
      detail: `Detected ${reentrantDeadlockCount} nested pool acquire deadlock(s) under saturated burst`,
      metricValue: reentrantDeadlockCount,
      threshold: 0,
    });
  }
  if (unsettledRequests > 0) {
    anomalies.push({
      kind: "unsettled_deadlock",
      severity: "high",
      detail: `${unsettledRequests}/${burstConcurrency} concurrent requests remained deadlocked/unsettled at virtual horizon (${virtualElapsedMs}ms)`,
      metricValue: unsettledRequests,
      threshold: 0,
    });
  }
  if (leakedConnections > 0) {
    anomalies.push({
      kind: "connection_leak",
      severity: "high",
      detail: `${leakedConnections} pool connection lease(s) were never released after task completion/error`,
      metricValue: leakedConnections,
      threshold: 0,
    });
  }

  const retryStormDetected =
    retryAmplificationFactor >= retryAmpThreshold &&
    (acquireTimeoutCount > 0 || poolOverflowRejections > 0 || peakQueueDepth >= maxConnections);
  if (retryStormDetected) {
    anomalies.push({
      kind: "retry_storm",
      severity: "high",
      detail: `Retry amplification reached ${retryAmplificationFactor}x (${totalAcquireAttempts} pool attempts for ${burstConcurrency} requests; peakQueue=${peakQueueDepth}, timeouts=${acquireTimeoutCount}, overflows=${poolOverflowRejections})`,
      metricValue: retryAmplificationFactor,
      threshold: retryAmpThreshold,
    });
  }

  const starvationDetected =
    reentrantDeadlockCount > 0 ||
    unsettledRequests > 0 ||
    leakedConnections > 0 ||
    (acquireTimeoutCount > 0 && failureRate >= starvationFailRateThreshold) ||
    (poolOverflowRejections > 0 && failureRate >= starvationFailRateThreshold);

  if (
    starvationDetected &&
    reentrantDeadlockCount === 0 &&
    unsettledRequests === 0 &&
    leakedConnections === 0
  ) {
    anomalies.push({
      kind: "pool_starvation",
      severity: "high",
      detail: `Pool starvation cascade: ${(failureRate * 100).toFixed(1)}% requests failed (${acquireTimeoutCount} acquire timeouts, ${poolOverflowRejections} queue overflows, p95Wait=${p95AcquireWaitMs}ms)`,
      metricValue: Number(failureRate.toFixed(4)),
      threshold: starvationFailRateThreshold,
    });
  }

  if (poolOverflowRejections > 0 && !starvationDetected && !retryStormDetected) {
    anomalies.push({
      kind: "queue_overflow",
      severity: "medium",
      detail: `${poolOverflowRejections} request(s) rejected by pool maxPending=${maxPending} under burst=${burstConcurrency}`,
      metricValue: poolOverflowRejections,
      threshold: 0,
    });
  }

  const deadlockDetected = reentrantDeadlockCount > 0 || unsettledRequests > 0;

  return {
    passed: anomalies.length === 0,
    retryStormDetected,
    starvationDetected,
    deadlockDetected,
    anomalies,
    metrics: {
      initialRequests: burstConcurrency,
      totalAcquireAttempts,
      totalLogicalRetries,
      retryAmplificationFactor,
      succeededRequests,
      failedRequests,
      unsettledRequests,
      poolOverflowRejections,
      acquireTimeoutCount,
      transientFaultsInjected,
      reentrantDeadlockCount,
      leakedConnections,
      peakActiveConnections,
      peakQueueDepth,
      maxObservedAcquireWaitMs,
      p95AcquireWaitMs,
      virtualElapsedMs,
      wallClockMs,
      speedupVsRealTime,
    },
    errorBreakdown,
  };
}
