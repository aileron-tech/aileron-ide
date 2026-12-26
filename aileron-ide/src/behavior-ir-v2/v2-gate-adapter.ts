// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * BehaviorIR v2 Pre-Write Gate Adapter (Cycle 25).
 *
 * Bridges v2 symbolic/concrete equivalence (`compareLoweredProcs`), 2-worker
 * cooperative race detection (`interleaveTwoWorkers`), and trace-level chaos
 * invariants (`analyzeChaosTrace` via `exploreProgramProfiles`) into the live
 * pre-write behavioral gate with:
 * - Unchanged-proc structural fast-path (`canonicalProcFingerprint`, ~0.01ms)
 * - Exact v1 false-positive suppression (`purePredicateVerified` + canonical `file_io` migrations)
 * - Concrete counterexample behavioral divergences (`severity: "warn"`)
 * - Delta-only 2-worker concurrency races (`severity: "block"`)
 * - Delta-only chaos invariants (`severity: "block"`)
 *
 * Pure, deterministic, ZERO target code execution, ZERO `any`, ASCII-only.
 */
import { performance } from "node:perf_hooks";
import type { ProdWorldModel } from "../log-world-calibrator.ts";
import {
  serializeValue,
  tLit,
  tRec,
  tStr,
  tSum,
  tUnit,
  vBool,
  vNum,
  vRec,
  vStr,
  type EffectPort,
  type IRValue,
  type PortRegistry,
} from "./algebra.ts";
import {
  DEFAULT_PORT_NORMALIZER,
  lowerV1ProcToFree,
  type LowerV1Options,
  type PortNormalizer,
  type V1IRModule,
  type V1IRProc,
  type V1IRProgram,
} from "./v1-to-v2-lower.ts";
import {
  interleaveTwoWorkers,
  type ConcurrencyRaceFinding,
  type ConcurrencyRaceKind,
} from "./v2-interleaver.ts";
import {
  classifyProductionDrift,
  compareLoweredProcs,
  composeHandlerRegistry,
  createCallTwinHandler,
  createClockHandler,
  createDbTwinHandler,
  createFileIoTwinHandler,
  createSymbolicGuardHandler,
  createTransportTwinHandler,
  equalSemanticTraces,
  exploreProgramProfiles,
  prodModelToObservedSkeleton,
  semanticTraceSignature,
  type ChaosTraceFinding,
  type ChaosTraceFindingKind,
  type ComposedHandlerRegistry,
  type ConcreteCounterexample,
  type DriftSpecModel,
  type ExploreProfilesResult,
  type ObservedPortProfileV2,
  type ObservedTwinSkeletonV2,
} from "./v2-twin-handlers.ts";

export type V2GateFindingKind =
  | "v2-behavioral-divergence"
  | "v2-concurrency-race"
  | "v2-chaos-invariant"
  | "v2-prod-drift";

export type V2GateSeverity = "warn" | "block";

export interface V2GateFinding {
  readonly kind: V2GateFindingKind;
  readonly severity: V2GateSeverity;
  readonly procKey: string;
  readonly v1ProcKey: string;
  readonly modId: string;
  readonly file: string;
  readonly owner: string;
  readonly procName: string;
  readonly reason: string;
  readonly ruleId?: string;
  readonly summary: string;
  readonly fix: string;
  readonly counterexample?: ConcreteCounterexample;
}

export interface V2GateStats {
  readonly procsChecked: number;
  readonly fastPathHits: number;
  readonly purePredicatesCleared: number;
  readonly wrapperMigrationsCleared: number;
  readonly v2Divergences: number;
  readonly newConcurrencyRaces: number;
  readonly newChaosFindings: number;
  readonly prodDriftFindings: number;
  readonly elapsedMs: number;
}

export interface V2GateDeltaResult {
  readonly findings: readonly V2GateFinding[];
  readonly suppressedV1ProcKeys: ReadonlySet<string>;
  readonly stats: V2GateStats;
}

export interface V2GateAdapterOptions {
  /** Optional set of `modId`s (`file::owner`) to scope evaluation. */
  readonly changedModuleIds?: ReadonlySet<string>;
  /** Optional set of proc keys (`modId::procName` or `modId.procName`) to scope evaluation. */
  readonly changedProcKeys?: ReadonlySet<string>;
  /** Maximum concrete literal probes per changed proc (default: 6). */
  readonly maxProbes?: number;
  /** Maximum exploration profiles per changed proc (default: 32). */
  readonly maxProfiles?: number;
  /** Maximum 2-worker interleaving schedules per candidate proc (default: 16). */
  readonly maxInterleaveSchedules?: number;
  /** Maximum concrete loop unrolling iterations (default: 4). */
  readonly maxLoopIters?: number;
  /** Additional lowering options forwarded to `lowerV1ProcToFree`. */
  readonly lowerOptions?: LowerV1Options;
  /** Optional pre-composed handler registry override. */
  readonly registry?: ComposedHandlerRegistry;
  /** Optional production telemetry model (converted to ObservedTwinSkeletonV2 when provided). */
  readonly prodWorld?: ProdWorldModel;
  /** Optional pre-built ObservedTwinSkeletonV2 (takes precedence over `prodWorld`). */
  readonly observedSkeleton?: ObservedTwinSkeletonV2;
  /** Optional explicit per-entity allowed port contract for governance drift checks. */
  readonly allowedPortsByEntity?: Readonly<Record<string, readonly string[]>>;
}

const V2_BLOCK_CHAOS_KINDS: ReadonlySet<ChaosTraceFindingKind> = new Set<ChaosTraceFindingKind>([
  "retry-loop-without-backoff",
  "tx-held-across-slow-network",
  "error-path-pool-amplification",
  "non-idempotent-retry-replay",
]);

const CHAOS_FIX_RECIPES: Readonly<Record<ChaosTraceFindingKind, string>> = {
  "retry-loop-without-backoff":
    "Add bounded exponential backoff with jitter (clock/sleep) between retry attempts.",
  "tx-held-across-slow-network":
    "Move remote HTTP/emit calls outside the DB transaction boundary (use an outbox pattern).",
  "error-path-pool-amplification":
    "Guard catch/error paths against pool/timeout faults before re-entering DB/HTTP pools.",
  "non-idempotent-retry-replay":
    "Guard retried writes/emits with an idempotencyKey, dedupe lookup, or conditional CAS upsert.",
};

const RACE_FIX_RECIPES: Readonly<Record<ConcurrencyRaceKind, string>> = {
  "lost-update-without-cas":
    "Wrap read-modify-write in a DB transaction/lock, add optimistic concurrency CAS (expectedVersion/WHERE version=?), or use atomic temp-file write + rename.",
  "concurrent-revoke-delivery-race":
    "Serialize revocation and delivery inside a shared transaction/lock or re-verify active status atomically before emitting.",
};

const REVOKE_OP_RE = /^(?:delete|deletemany|remove|revoke|deactivate|drop|purge|cancel|expire)$/i;
const TX_CONTROL_OP_RE = /^(?:begin|begintx|starttransaction|\$transaction|transaction|withtransaction|commit|rollback|abort)$/i;
const TIMEOUT_FIELD_RE =
  /^(?:timeout|timeoutms|timeout_ms|requesttimeout|connecttimeout|sockettimeout|statement_timeout|querytimeout|deadline|deadlinems)$/i;
const TIMEOUT_HINT_RE =
  /(?:AbortSignal\.timeout|WithTimeout|timeout)\(\s*(\d+(?:\.\d+)?)\s*\)/i;
const HTTP_WRITE_METHOD_RE = /^(?:POST|PUT|PATCH|DELETE)$/i;
const FILE_WRITE_OP_RE = /^(?:write|remove|rename|unlink|append|mkdir)$/i;

interface EffectiveObservedWorld {
  readonly skeleton: ObservedTwinSkeletonV2;
  readonly allowedPortsByEntity: Readonly<Record<string, readonly string[]>>;
}

interface ProcProdSurface {
  readonly ports: ReadonlySet<string>;
  readonly writePorts: ReadonlySet<string>;
  readonly opsByPort: ReadonlyMap<string, ReadonlySet<string>>;
  readonly minTimeoutMsByPort: ReadonlyMap<string, number>;
}

interface ProcDriftEntry {
  readonly key: string;
  readonly severity: V2GateSeverity;
  readonly ruleId: string;
  readonly summary: string;
  readonly fix: string;
  readonly timeoutMs?: number;
}

function isStringArray(val: unknown): val is readonly string[] {
  return Array.isArray(val) && val.every((x) => typeof x === "string");
}

function readExtraAllowedPortsFromProdWorld(
  prod: ProdWorldModel,
): Readonly<Record<string, readonly string[]>> {
  const out: Record<string, readonly string[]> = {};
  const raw = prod as unknown as Readonly<Record<string, unknown>>;
  const candidate = raw["entityAllowedPorts"] ?? raw["allowedPorts"];
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    for (const [k, v] of Object.entries(candidate as Readonly<Record<string, unknown>>)) {
      if (isStringArray(v)) {
        out[k] = v;
      }
    }
  }
  return out;
}

function mapTailLatencyKeyToPorts(key: string): readonly string[] {
  const lower = key.toLowerCase();
  if (lower === "db_read") return ["db_read"];
  if (lower === "db_write") return ["db_write"];
  if (/^(?:acquire|acquire_us|statement|statement_us|db|sql|prisma)$/i.test(lower)) {
    return ["db_read", "db_write"];
  }
  if (/^(?:http|ext:http|fetch|rpc|api|webhook)$/i.test(lower)) {
    return ["ext:http"];
  }
  if (/^(?:emit|bus|broker|queue|mq|kafka|nats|amqp)$/i.test(lower)) {
    return ["emit"];
  }
  if (/^(?:file_io|fs|disk|file)$/i.test(lower)) {
    return ["file_io"];
  }
  if (lower.startsWith("ext:")) {
    return [lower];
  }
  return [];
}

function classifyOutcomeBoundaryToPort(boundary: string): string {
  const lower = boundary.toLowerCase();
  if (/(?:http|fetch|axios|gateway|webhook|api|stripe|bank|rpc)/i.test(lower)) return "ext:http";
  if (/(?:bus|broker|mqtt|amqp|kafka|nats|queue|emit|publish)/i.test(lower)) return "emit";
  if (/(?:^fs\.|^fsp\.|filesystem|bun\.file|readfile|writefile)/i.test(lower)) return "file_io";
  if (/\.(?:insert|update|delete|upsert|save|create|commit|exec)$/i.test(lower)) return "db_write";
  if (/\.(?:select|find|get|load|query|read)$/i.test(lower)) return "db_read";
  return `ext:${boundary}`;
}

function makeFallbackPort(portId: string): EffectPort {
  return {
    id: portId,
    category:
      portId === "db_read" ||
      portId === "db_write" ||
      portId === "file_io" ||
      portId === "emit" ||
      portId === "clock" ||
      portId === "ext:http"
        ? portId
        : `ext:${portId.replace(/^ext:/, "")}`,
    requestType: tRec({ op: tStr() }),
    okType: tUnit(),
    faultType: tLit("UNOBSERVED_FAULT"),
  };
}

function buildEffectiveObservedWorld(
  prodWorld: ProdWorldModel | undefined,
  explicitSkeleton: ObservedTwinSkeletonV2 | undefined,
  explicitAllowed: Readonly<Record<string, readonly string[]>> | undefined,
): EffectiveObservedWorld | undefined {
  if (!prodWorld && !explicitSkeleton) return undefined;

  const base = explicitSkeleton ?? prodModelToObservedSkeleton(prodWorld!);
  const ports: Record<string, EffectPort> = { ...base.ports };
  const profiles: Record<string, ObservedPortProfileV2> = { ...base.profiles };
  const entityTopology: Record<string, readonly string[]> = { ...base.entityTopology };

  const upsertProfile = (
    portId: string,
    patch: {
      readonly p50Ms?: number;
      readonly p95Ms?: number;
      readonly p99Ms?: number;
      readonly maxPending?: number;
      readonly maxOpen?: number;
    },
  ): void => {
    const existing = profiles[portId];
    const port = ports[portId] ?? existing?.port ?? makeFallbackPort(portId);
    ports[portId] = port;
    profiles[portId] = {
      port,
      operations: existing?.operations ?? [],
      observedOperations: existing?.observedOperations ?? [],
      observedOkTags: existing?.observedOkTags ?? ["ok"],
      observedFaultTags: existing?.observedFaultTags ?? [],
      spanCount: existing?.spanCount ?? 1,
      faultRate: existing?.faultRate ?? 0,
      p50LatencyMs: Math.max(existing?.p50LatencyMs ?? 0, patch.p50Ms ?? 0),
      ...(patch.p95Ms !== undefined || existing?.p95LatencyMs !== undefined
        ? { p95LatencyMs: Math.max(existing?.p95LatencyMs ?? 0, patch.p95Ms ?? 0) }
        : {}),
      ...(patch.p99Ms !== undefined || existing?.p99LatencyMs !== undefined
        ? { p99LatencyMs: Math.max(existing?.p99LatencyMs ?? 0, patch.p99Ms ?? 0) }
        : {}),
      ...(patch.maxPending !== undefined || existing?.maxPending !== undefined
        ? { maxPending: Math.max(existing?.maxPending ?? 0, patch.maxPending ?? 0) }
        : {}),
      ...(patch.maxOpen !== undefined || existing?.maxOpen !== undefined
        ? { maxOpen: Math.max(existing?.maxOpen ?? 0, patch.maxOpen ?? 0) }
        : {}),
    };
  };

  if (prodWorld && !explicitSkeleton) {
    // Enrich port latency profiles from tailLatenciesUs (microseconds -> milliseconds)
    for (const [key, stats] of Object.entries(prodWorld.tailLatenciesUs ?? {})) {
      const targetPorts = mapTailLatencyKeyToPorts(key);
      if (targetPorts.length === 0) continue;
      const p50Ms = stats.p50 !== undefined ? Number((stats.p50 / 1000).toFixed(2)) : undefined;
      const p95Ms = stats.p95 !== undefined ? Number((stats.p95 / 1000).toFixed(2)) : undefined;
      const p99Ms = stats.p99 !== undefined ? Number((stats.p99 / 1000).toFixed(2)) : undefined;
      for (const pid of targetPorts) {
        upsertProfile(pid, { p50Ms, p95Ms, p99Ms });
      }
    }

    // Enrich DB saturation gauges (handles both camelCase and snake_case keys)
    const gauges = prodWorld.observedGauges ?? {};
    const maxPending = gauges["maxPending"] ?? gauges["max_pending_acquires"];
    const maxOpen = gauges["maxOpen"] ?? gauges["max_open_connections"];
    if (maxPending !== undefined || maxOpen !== undefined) {
      if (profiles["db_read"]) upsertProfile("db_read", { maxPending, maxOpen });
      if (profiles["db_write"]) upsertProfile("db_write", { maxPending, maxOpen });
    }

    // Enrich optional p99Ms on observedBoundaryOutcomes if present in persisted JSON
    for (const [boundary, outcome] of Object.entries(prodWorld.observedBoundaryOutcomes ?? {})) {
      const raw = outcome as unknown as Readonly<Record<string, unknown>>;
      const p99Ms = typeof raw["p99Ms"] === "number" ? raw["p99Ms"] : undefined;
      if (p99Ms !== undefined) {
        const pid = classifyOutcomeBoundaryToPort(boundary);
        upsertProfile(pid, { p99Ms });
      }
    }
  }

  const allowedPortsByEntity: Record<string, readonly string[]> = {
    ...entityTopology,
    ...(prodWorld ? readExtraAllowedPortsFromProdWorld(prodWorld) : {}),
    ...(explicitAllowed ?? {}),
  };

  return {
    skeleton: {
      status: "observed",
      ports,
      profiles,
      entityTopology,
    },
    allowedPortsByEntity,
  };
}

function extractTimeoutsFromIRValue(
  val: IRValue,
  isPythonFile: boolean,
  out: number[],
  depth = 0,
): void {
  if (depth > 5) return;
  if (val.kind === "unknown") {
    if (!val.hint) return;
    const m = TIMEOUT_HINT_RE.exec(val.hint);
    if (m && m[1]) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) {
        out.push(n);
      }
    }
    return;
  }
  if (val.kind === "list") {
    for (const item of val.items) {
      extractTimeoutsFromIRValue(item, isPythonFile, out, depth + 1);
    }
    return;
  }
  if (val.kind === "record") {
    for (const [k, v] of Object.entries(val.fields)) {
      if (TIMEOUT_FIELD_RE.test(k) && v.kind === "number" && Number.isFinite(v.value) && v.value > 0) {
        const ms =
          isPythonFile && k.toLowerCase() === "timeout" && v.value <= 10
            ? v.value * 1000
            : v.value;
        out.push(ms);
      } else {
        extractTimeoutsFromIRValue(v, isPythonFile, out, depth + 1);
      }
    }
  }
}

function isWriteStep(portId: string, operation: string, payload: IRValue): boolean {
  if (portId === "db_write") return !TX_CONTROL_OP_RE.test(operation);
  if (portId === "emit") return true;
  if (portId === "file_io") return FILE_WRITE_OP_RE.test(operation);
  if (portId === "ext:http") {
    if (HTTP_WRITE_METHOD_RE.test(operation)) return true;
    if (payload.kind === "record") {
      const meth = payload.fields["method"];
      if (meth?.kind === "string" && HTTP_WRITE_METHOD_RE.test(meth.value)) return true;
      const opts = payload.fields["options"];
      if (opts?.kind === "record") {
        const optMeth = opts.fields["method"];
        if (optMeth?.kind === "string" && HTTP_WRITE_METHOD_RE.test(optMeth.value)) return true;
      }
    }
    return false;
  }
  return false;
}

function extractProcProdSurface(
  explore: ExploreProfilesResult<IRValue>,
  file: string,
): ProcProdSurface {
  const ports = new Set<string>();
  const writePorts = new Set<string>();
  const opsByPort = new Map<string, Set<string>>();
  const minTimeoutMsByPort = new Map<string, number>();
  const isPythonFile = file.toLowerCase().endsWith(".py");

  for (const prof of explore.profiles) {
    for (const step of prof.run.trace) {
      const pid = step.portId;
      if (pid === "ext:symbolic_guard" || pid === "call_twin" || pid === "clock") {
        continue;
      }
      ports.add(pid);
      let ops = opsByPort.get(pid);
      if (!ops) {
        ops = new Set<string>();
        opsByPort.set(pid, ops);
      }
      ops.add(step.operation);
      if (isWriteStep(pid, step.operation, step.payload)) {
        writePorts.add(pid);
      }
      const timeouts: number[] = [];
      extractTimeoutsFromIRValue(step.payload, isPythonFile, timeouts);
      for (const ms of timeouts) {
        const cur = minTimeoutMsByPort.get(pid);
        if (cur === undefined || ms < cur) {
          minTimeoutMsByPort.set(pid, ms);
        }
      }
    }
  }

  return {
    ports,
    writePorts,
    opsByPort,
    minTimeoutMsByPort,
  };
}

function lookupObservedProfile(
  observed: ObservedTwinSkeletonV2,
  portId: string,
): ObservedPortProfileV2 | undefined {
  const direct = observed.profiles[portId];
  if (direct) return direct;
  if (portId === "db_write" && observed.profiles["db_read"]) {
    return observed.profiles["db_read"];
  }
  if (portId === "db_read" && observed.profiles["db_write"]) {
    return observed.profiles["db_write"];
  }
  return undefined;
}

function computeProcDriftEntries(
  modId: string,
  owner: string,
  procName: string,
  surface: ProcProdSurface,
  world: EffectiveObservedWorld,
): ReadonlyMap<string, ProcDriftEntry> {
  const out = new Map<string, ProcDriftEntry>();
  if (surface.ports.size === 0) return out;

  const observed = world.skeleton;
  const observedPortCount = Object.keys(observed.ports).length;

  // 1. Explicit timeout budget vs observed production p99 / p95 (`warn`)
  for (const [portId, timeoutMs] of surface.minTimeoutMsByPort.entries()) {
    const profile = lookupObservedProfile(observed, portId);
    if (!profile) continue;
    if (profile.p99LatencyMs !== undefined && timeoutMs < profile.p99LatencyMs) {
      const key = `timeout-below-prod-p99|${portId}`;
      const p95Part =
        profile.p95LatencyMs !== undefined ? `, p95=${profile.p95LatencyMs}ms` : "";
      out.set(key, {
        key,
        severity: "warn",
        ruleId: "timeout-below-prod-p99",
        timeoutMs,
        summary: `Port '${portId}' timeout ${timeoutMs}ms is below observed production p99=${profile.p99LatencyMs}ms${p95Part}`,
        fix: `Raise the '${portId}' timeout above observed production p99 (${profile.p99LatencyMs}ms) or add retries with backoff/circuit-breaking.`,
      });
    } else if (
      profile.p99LatencyMs === undefined &&
      profile.p95LatencyMs !== undefined &&
      timeoutMs < profile.p95LatencyMs
    ) {
      const key = `timeout-below-prod-p95|${portId}`;
      out.set(key, {
        key,
        severity: "warn",
        ruleId: "timeout-below-prod-p95",
        timeoutMs,
        summary: `Port '${portId}' timeout ${timeoutMs}ms is below observed production p95=${profile.p95LatencyMs}ms`,
        fix: `Raise the '${portId}' timeout above observed production p95 (${profile.p95LatencyMs}ms) to avoid tail-latency aborts.`,
      });
    }
  }

  // 2. Governance: unauthorized port vs entity contract (`block`) or unmodeled shadow write (`block`)
  const entityAllowed =
    world.allowedPortsByEntity[owner] ??
    world.allowedPortsByEntity[`${owner}.${procName}`] ??
    world.allowedPortsByEntity[modId] ??
    world.allowedPortsByEntity[procName];

  if (entityAllowed !== undefined) {
    const allowedSet = new Set<string>(entityAllowed);
    for (const portId of surface.ports) {
      if (!allowedSet.has(portId)) {
        const key = `unauthorized_port|${portId}`;
        out.set(key, {
          key,
          severity: "block",
          ruleId: "unauthorized_port",
          summary: `Entity '${owner}' introduced unauthorized port '${portId}' not in observed/allowed contract [${entityAllowed.join(", ")}]`,
          fix: `Route '${portId}' access through an authorized service boundary or update the approved port contract for '${owner}'.`,
        });
      }
    }
  } else if (observedPortCount > 0) {
    for (const writePort of surface.writePorts) {
      if (!Object.hasOwn(observed.ports, writePort)) {
        const key = `unmodeled_write|${writePort}`;
        const observedList = Object.keys(observed.ports).sort().join(", ");
        out.set(key, {
          key,
          severity: "block",
          ruleId: "unmodeled_write",
          summary: `Introduced shadow write on unmodeled port '${writePort}' absent from observed production skeleton [${observedList}]`,
          fix: `Declare and approve '${writePort}' in the service port contract before introducing new write side effects.`,
        });
      }
    }
  }

  // 3. Classify proc-scoped observed ports through `classifyProductionDrift` (SLO / epistemic / info)
  const scopedSpecPorts: Record<string, EffectPort> = {};
  const scopedObsPorts: Record<string, EffectPort> = {};
  const scopedObsProfiles: Record<string, ObservedPortProfileV2> = {};

  for (const portId of surface.ports) {
    const profile = observed.profiles[portId];
    if (!profile) continue;
    scopedObsPorts[portId] = profile.port;
    scopedObsProfiles[portId] = profile;
    scopedSpecPorts[portId] = {
      id: portId,
      category: profile.port.category,
      requestType: tRec({ op: tStr() }),
      okType: tSum({ ok: tUnit() }),
      faultType: tLit("NONE"),
    };
  }

  if (Object.keys(scopedObsProfiles).length > 0) {
    const scopedObserved: ObservedTwinSkeletonV2 = {
      status: "observed",
      ports: scopedObsPorts,
      profiles: scopedObsProfiles,
      entityTopology: {},
    };
    const spec: DriftSpecModel = {
      ports: scopedSpecPorts as PortRegistry,
      entityAllowedPorts: {},
    };
    const classified = classifyProductionDrift(spec, scopedObserved);
    for (const c of classified) {
      // Explicitly ignore benign `info` drift (ALLOW, 0 FP)
      if (c.tier === "info") continue;
      if (
        c.kind === "slo_latency_drift" ||
        c.kind === "slo_pool_saturation_drift" ||
        c.kind === "slo_error_rate_drift" ||
        c.kind === "unmodeled_outcome"
      ) {
        const key = `${c.kind}|${c.portId}`;
        if (out.has(key)) continue;
        const prof = scopedObsProfiles[c.portId];
        const metricBits: string[] = [];
        if (prof?.p95LatencyMs !== undefined) metricBits.push(`p95=${prof.p95LatencyMs}ms`);
        if (prof?.p99LatencyMs !== undefined) metricBits.push(`p99=${prof.p99LatencyMs}ms`);
        if (prof && prof.faultRate > 0) {
          metricBits.push(`errorRate=${(prof.faultRate * 100).toFixed(1)}%`);
        }
        if (prof?.maxPending !== undefined) metricBits.push(`maxPending=${prof.maxPending}`);
        const metricStr = metricBits.length > 0 ? ` (${metricBits.join(", ")})` : "";
        out.set(key, {
          key,
          severity: "warn",
          ruleId: c.kind,
          summary: `${c.detail}${metricStr}`,
          fix:
            c.kind === "slo_pool_saturation_drift"
              ? `Avoid adding calls to saturated port '${c.portId}'; batch reads, cache, or add circuit-breaking.`
              : c.kind === "slo_error_rate_drift"
                ? `Guard calls to high-error port '${c.portId}' with bounded retries, fallback, and error isolation.`
                : `Account for observed tail latency on '${c.portId}' with explicit timeout budget, caching, or async offload.`,
        });
      }
    }
  }

  return out;
}

function diffProcDriftEntries(
  beforeMap: ReadonlyMap<string, ProcDriftEntry>,
  afterMap: ReadonlyMap<string, ProcDriftEntry>,
): readonly ProcDriftEntry[] {
  const delta: ProcDriftEntry[] = [];
  for (const [key, afterEntry] of afterMap.entries()) {
    const beforeEntry = beforeMap.get(key);
    if (!beforeEntry) {
      delta.push(afterEntry);
    } else if (
      afterEntry.timeoutMs !== undefined &&
      beforeEntry.timeoutMs !== undefined &&
      afterEntry.timeoutMs < beforeEntry.timeoutMs
    ) {
      // Timeout tightened strictly further below observed production p99/p95
      delta.push(afterEntry);
    }
  }
  return delta;
}

export function toV2ProcKey(modId: string, procName: string): string {
  return `${modId}::${procName}`;
}

export function toV1ProcKey(modId: string, procName: string): string {
  return `${modId}.${procName}`;
}

/**
 * Check whether a v1 proc identifier (`file::owner.proc` or `file::owner::proc`)
 * matches any key in `suppressedV1ProcKeys`.
 */
export function matchesSuppressedProcKey(
  suppressed: ReadonlySet<string>,
  procId: string,
): boolean {
  if (suppressed.has(procId)) return true;
  const lastSep = procId.lastIndexOf("::");
  if (lastSep > 0) {
    const rest = procId.slice(lastSep + 2);
    const dot = rest.indexOf(".");
    if (dot > 0) {
      const modId = `${procId.slice(0, lastSep)}::${rest.slice(0, dot)}`;
      const procName = rest.slice(dot + 1);
      if (suppressed.has(toV2ProcKey(modId, procName))) return true;
    }
  }
  return false;
}

/**
 * Create a default pure in-memory `ComposedHandlerRegistry` covering all v2 ports.
 */
export function createDefaultV2GateRegistry(): ComposedHandlerRegistry {
  const composed = composeHandlerRegistry([
    createDbTwinHandler(),
    createFileIoTwinHandler(),
    createTransportTwinHandler(),
    createClockHandler(),
    createSymbolicGuardHandler(),
    createCallTwinHandler(),
  ]);
  if (composed.tag === "Err") {
    throw new Error(`Unexpected port conflict in default v2 registry: ${composed.error.portId}`);
  }
  return composed.value;
}

function hasFileIoSteps(explore: ExploreProfilesResult<IRValue>): boolean {
  for (const prof of explore.profiles) {
    for (const step of prof.run.trace) {
      if (step.portId === "file_io") return true;
    }
  }
  return false;
}

interface TraceEffectShape {
  readonly hasDbRead: boolean;
  readonly hasDbWrite: boolean;
  readonly hasFileRead: boolean;
  readonly hasFileWrite: boolean;
  readonly hasEmit: boolean;
  readonly dbTables: readonly string[];
  readonly filePaths: readonly string[];
}

function inspectTraceEffectShape(explore: ExploreProfilesResult<IRValue>): TraceEffectShape {
  let hasDbRead = false;
  let hasDbWrite = false;
  let hasFileRead = false;
  let hasFileWrite = false;
  let hasEmit = false;
  const dbTables = new Set<string>();
  const filePaths = new Set<string>();

  for (const prof of explore.profiles) {
    for (const step of prof.run.trace) {
      if (step.portId === "db_read") {
        hasDbRead = true;
        if (step.payload.kind === "record") {
          const tbl = step.payload.fields["table"] ?? step.payload.fields["entity"];
          if (tbl?.kind === "string" && tbl.value.length > 0) {
            dbTables.add(tbl.value.toLowerCase());
          }
        }
      } else if (step.portId === "db_write") {
        if (!TX_CONTROL_OP_RE.test(step.operation)) {
          hasDbWrite = true;
        }
        if (step.payload.kind === "record") {
          const tbl = step.payload.fields["table"] ?? step.payload.fields["entity"];
          if (tbl?.kind === "string" && tbl.value.length > 0) {
            dbTables.add(tbl.value.toLowerCase());
          }
        }
      } else if (step.portId === "file_io") {
        const opLower = step.operation.toLowerCase();
        if (opLower === "read") hasFileRead = true;
        if (opLower === "write") hasFileWrite = true;
        if (step.payload.kind === "record") {
          const pVal = step.payload.fields["path"];
          if (pVal?.kind === "string" && pVal.value.length > 0) {
            filePaths.add(pVal.value);
          }
        }
      } else if (step.portId === "emit") {
        hasEmit = true;
      }
    }
  }

  return {
    hasDbRead,
    hasDbWrite,
    hasFileRead,
    hasFileWrite,
    hasEmit,
    dbTables: Array.from(dbTables),
    filePaths: Array.from(filePaths),
  };
}

function isConcurrencyCandidate(shape: TraceEffectShape): boolean {
  return (
    (shape.hasDbRead && shape.hasDbWrite) ||
    (shape.hasFileRead && shape.hasFileWrite) ||
    (shape.hasDbRead && shape.hasEmit)
  );
}

function formatBindings(bindings: Readonly<Record<string, IRValue>>): string {
  const entries = Object.entries(bindings)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 4)
    .map(([k, v]) => `${k}=${serializeValue(v)}`);
  return entries.join(", ");
}

function summarizeDivergence(
  procKey: string,
  reason: string,
  beforeSymbolic: ExploreProfilesResult<IRValue>,
  afterSymbolic: ExploreProfilesResult<IRValue>,
  counterexample?: ConcreteCounterexample,
): { readonly summary: string; readonly fix: string } {
  if (counterexample) {
    const bindStr = formatBindings(counterexample.bindings);
    const detail =
      counterexample.reason === "effect-trace"
        ? `effects before=[${counterexample.beforeSteps.slice(0, 3).join("; ")}] vs after=[${counterexample.afterSteps.slice(0, 3).join("; ")}]`
        : `outcome before=${counterexample.beforeOutcome} vs after=${counterexample.afterOutcome}`;
    return {
      summary: `${procKey} diverged on concrete counterexample (${counterexample.probeId}${bindStr ? `, ${bindStr}` : ""}): ${detail}`,
      fix: `Verify the behavioral change on counterexample inputs (${bindStr || counterexample.probeId}) is intentional and update callers/tests if needed.`,
    };
  }

  const bById = new Map(beforeSymbolic.profiles.map((p) => [p.profileId, p]));
  const aById = new Map(afterSymbolic.profiles.map((p) => [p.profileId, p]));
  const allIds = Array.from(new Set([...bById.keys(), ...aById.keys()]));
  let diffDetail = reason;
  for (const pid of allIds) {
    const bp = bById.get(pid);
    const ap = aById.get(pid);
    if (!bp || !ap) {
      diffDetail = `profile '${pid}' present only in ${ap ? "after" : "before"}`;
      break;
    }
    const bReal = semanticTraceSignature(bp.run.trace, {
      excludeSymbolicGuards: true,
      stripLocationFields: true,
    });
    const aReal = semanticTraceSignature(ap.run.trace, {
      excludeSymbolicGuards: true,
      stripLocationFields: true,
    });
    if (!equalSemanticTraces(bReal, aReal)) {
      diffDetail = `profile '${pid}' effects before=[${bReal.slice(0, 3).join("; ")}] vs after=[${aReal.slice(0, 3).join("; ")}]`;
      break;
    }
    const bOut =
      bp.run.outcome.kind === "ok"
        ? `ok:${serializeValue(bp.run.outcome.value)}`
        : `fail:${bp.run.outcome.error.code}`;
    const aOut =
      ap.run.outcome.kind === "ok"
        ? `ok:${serializeValue(ap.run.outcome.value)}`
        : `fail:${ap.run.outcome.error.code}`;
    if (bOut !== aOut) {
      diffDetail = `profile '${pid}' outcome before=${bOut} vs after=${aOut}`;
      break;
    }
    if (!equalSemanticTraces(bp.semanticSteps, ap.semanticSteps)) {
      diffDetail = `profile '${pid}' guard/branch path changed`;
      break;
    }
  }

  const fix =
    reason === "symbolic-effect-diff"
      ? `Inspect the altered external effect sequence/payload in ${procKey} and confirm downstream contracts still hold.`
      : `Inspect the changed branch/return behavior in ${procKey} and verify callers handle the new path.`;

  return {
    summary: `${procKey} diverged (${reason}): ${diffDetail}`,
    fix,
  };
}

function buildConcreteInterleaveBindings(proc: V1IRProc): Readonly<Record<string, IRValue>> {
  const bindings: Record<string, IRValue> = {};
  for (const p of proc.params) {
    bindings[p] = vStr(`k_${p}`);
  }
  return bindings;
}

function makeInterleavePortNormalizer(
  baseNormalizer: PortNormalizer,
  primaryDbTable: string | undefined,
  concreteKeyValues: ReadonlySet<string>,
): PortNormalizer {
  return (node, ctx) => {
    const norm = baseNormalizer(node, ctx);
    if (norm.kind !== "effect") return norm;
    if (norm.effect.portId === "emit" && norm.effect.payload.kind === "record") {
      if (norm.effect.payload.fields["entityKey"] === undefined) {
        let matchedKey: string | undefined;
        for (const arg of ctx.evaluatedArgs) {
          if (arg.kind === "string" && concreteKeyValues.has(arg.value)) {
            matchedKey = arg.value;
            break;
          }
          if (arg.kind === "record") {
            for (const fVal of Object.values(arg.fields)) {
              if (fVal.kind === "string" && concreteKeyValues.has(fVal.value)) {
                matchedKey = fVal.value;
                break;
              }
            }
            if (matchedKey) break;
          }
        }
        if (matchedKey !== undefined) {
          const entityKey = primaryDbTable ? `${primaryDbTable}:${matchedKey}` : matchedKey;
          return {
            ...norm,
            effect: {
              ...norm.effect,
              payload: vRec({
                ...norm.effect.payload.fields,
                entityKey: vStr(entityKey),
              }),
            },
          };
        }
      }
    }
    return norm;
  };
}

function buildSeededInterleaveRegistry(
  shape: TraceEffectShape,
  concreteKeys: readonly string[],
  guardDefault: boolean,
): ComposedHandlerRegistry {
  const tables: Record<string, Record<string, Readonly<Record<string, IRValue>>>> = {};
  const seedKeys = concreteKeys.length > 0 ? concreteKeys : ["row-1"];
  const seedTables = shape.dbTables.length > 0 ? shape.dbTables : ["default"];
  for (const tbl of seedTables) {
    const rows: Record<string, Readonly<Record<string, IRValue>>> = {};
    for (const key of seedKeys) {
      rows[key] = {
        id: vStr(key),
        status: vStr("active"),
        active: vBool(true),
        balance: vNum(100),
      };
    }
    tables[tbl] = rows;
  }

  const initialFiles: Record<string, string> = {};
  for (const fp of shape.filePaths) {
    initialFiles[fp] = "{}";
  }
  for (const k of seedKeys) {
    initialFiles[k] = "{}";
  }

  const guardChoices = Array.from({ length: 16 }, () => guardDefault);
  const composed = composeHandlerRegistry([
    createDbTwinHandler({ tables }),
    createFileIoTwinHandler(initialFiles),
    createTransportTwinHandler(),
    createClockHandler(),
    createSymbolicGuardHandler(guardChoices),
    createCallTwinHandler(),
  ]);
  if (composed.tag === "Err") {
    throw new Error(`Unexpected port conflict in seeded interleave registry: ${composed.error.portId}`);
  }
  return composed.value;
}

function findSiblingRevokeProcs(
  mod: V1IRModule,
  excludeProcName: string,
): readonly string[] {
  const hits: string[] = [];
  for (const [pName, proc] of Object.entries(mod.procs)) {
    if (pName === excludeProcName) continue;
    let hasRevoke = REVOKE_OP_RE.test(pName);
    if (!hasRevoke) {
      for (const node of Object.values(proc.nodes)) {
        if (node.kind === "call_external" && REVOKE_OP_RE.test(node.method)) {
          hasRevoke = true;
          break;
        }
      }
    }
    if (hasRevoke) {
      hits.push(pName);
      if (hits.length >= 2) break;
    }
  }
  return hits;
}

function findConcurrencyRacesForProc(
  program: V1IRProgram,
  modId: string,
  procName: string,
  shape: TraceEffectShape,
  maxSchedules: number,
  lowerOptions?: LowerV1Options,
): readonly ConcurrencyRaceFinding[] {
  const mod = program.modules.get(modId);
  const proc = mod?.procs[procName];
  if (!mod || !proc) return [];

  const bindings = buildConcreteInterleaveBindings(proc);
  const keyVals = Object.values(bindings)
    .filter((v): v is Extract<IRValue, { readonly kind: "string" }> => v.kind === "string")
    .map((v) => v.value);
  const keyValSet = new Set<string>(keyVals);
  const primaryDbTable = shape.dbTables[0];
  const baseNorm = lowerOptions?.portNormalizer ?? DEFAULT_PORT_NORMALIZER;
  const interleaveNorm = makeInterleavePortNormalizer(baseNorm, primaryDbTable, keyValSet);

  const lowered = lowerV1ProcToFree(program, modId, procName, {
    ...lowerOptions,
    inputBindings: bindings,
    maxLoopIters: 2,
    portNormalizer: interleaveNorm,
  });
  if (lowered.tag === "Err") return [];

  const allRaces: ConcurrencyRaceFinding[] = [];
  const seenKinds = new Set<ConcurrencyRaceKind>();

  const runPair = (
    progA: typeof lowered.value,
    progB: typeof lowered.value,
  ): void => {
    for (const guardDefault of [false, true] as const) {
      const reg = buildSeededInterleaveRegistry(shape, keyVals, guardDefault);
      const res = interleaveTwoWorkers(progA, progB, reg, reg.initialWorld, {
        maxSchedules,
      });
      if (res.tag === "Ok") {
        for (const r of res.value.races) {
          if (!seenKinds.has(r.kind)) {
            seenKinds.add(r.kind);
            allRaces.push(r);
          }
        }
      }
      if (seenKinds.size >= 2) return;
    }
  };

  // 1. Same-procedure 2-worker concurrency (e.g. lost-update-without-cas on DB or file_io)
  runPair(lowered.value, lowered.value);

  // 2. Cross-procedure revoke-vs-delivery concurrency when proc reads DB + emits
  if (shape.hasDbRead && shape.hasEmit && !seenKinds.has("concurrent-revoke-delivery-race")) {
    const revokeProcs = findSiblingRevokeProcs(mod, procName);
    for (const revName of revokeProcs) {
      const revProc = mod.procs[revName];
      if (!revProc) continue;
      // Align first param of revoke proc with first key of delivery proc so both target the same entity
      const revBindings: Record<string, IRValue> = {};
      for (let i = 0; i < revProc.params.length; i++) {
        const rp = revProc.params[i]!;
        revBindings[rp] =
          i === 0 && keyVals[0] !== undefined ? vStr(keyVals[0]) : vStr(`k_${rp}`);
      }
      const revLowered = lowerV1ProcToFree(program, modId, revName, {
        ...lowerOptions,
        inputBindings: revBindings,
        maxLoopIters: 2,
        portNormalizer: interleaveNorm,
      });
      if (revLowered.tag === "Ok") {
        runPair(lowered.value, revLowered.value);
      }
      if (seenKinds.has("concurrent-revoke-delivery-race")) break;
    }
  }

  return allRaces;
}

function procInScope(
  modId: string,
  procName: string,
  options?: V2GateAdapterOptions,
): boolean {
  if (options?.changedModuleIds && !options.changedModuleIds.has(modId)) {
    return false;
  }
  if (options?.changedProcKeys) {
    const v2Key = toV2ProcKey(modId, procName);
    const v1Key = toV1ProcKey(modId, procName);
    if (!options.changedProcKeys.has(v2Key) && !options.changedProcKeys.has(v1Key)) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate BehaviorIR v2 behavioral delta, v1 FP suppression signals, delta-only
 * 2-worker concurrency races, and delta-only chaos invariants across two linked
 * `V1IRProgram`s (`beforeProgram` vs `afterProgram`).
 */
export function evaluateV2GateDelta(
  beforeProgram: V1IRProgram,
  afterProgram: V1IRProgram,
  options: V2GateAdapterOptions = {},
): V2GateDeltaResult {
  const t0 = performance.now();
  const registry = options.registry ?? createDefaultV2GateRegistry();
  const maxProbes = options.maxProbes ?? 6;
  const maxProfiles = options.maxProfiles ?? 32;
  const maxInterleaveSchedules = options.maxInterleaveSchedules ?? 16;
  const maxLoopIters = options.maxLoopIters ?? 4;

  const findings: V2GateFinding[] = [];
  const suppressedV1ProcKeys = new Set<string>();
  const observedWorld = buildEffectiveObservedWorld(
    options.prodWorld,
    options.observedSkeleton,
    options.allowedPortsByEntity,
  );

  let procsChecked = 0;
  let fastPathHits = 0;
  let purePredicatesCleared = 0;
  let wrapperMigrationsCleared = 0;
  let v2Divergences = 0;
  let newConcurrencyRaces = 0;
  let newChaosFindings = 0;
  let prodDriftFindings = 0;

  const sortedAfterModIds = Array.from(afterProgram.modules.keys()).sort();

  for (const modId of sortedAfterModIds) {
    const afterMod = afterProgram.modules.get(modId);
    if (!afterMod) continue;
    const beforeMod = beforeProgram.modules.get(modId);

    const sortedProcNames = Object.keys(afterMod.procs).sort();
    for (const procName of sortedProcNames) {
      if (!procInScope(modId, procName, options)) continue;

      const procKey = toV2ProcKey(modId, procName);
      const v1Key = toV1ProcKey(modId, procName);
      const hasBeforeProc = Boolean(beforeMod && Object.hasOwn(beforeMod.procs, procName));

      if (hasBeforeProc) {
        procsChecked += 1;
        const cmpRes = compareLoweredProcs(
          beforeProgram,
          modId,
          procName,
          afterProgram,
          modId,
          procName,
          registry,
          {
            maxProbes,
            maxProfiles,
            maxLoopIters,
            traceOptions: { excludeSymbolicGuards: false },
            lowerOptions: options.lowerOptions,
          },
        );
        if (cmpRes.tag === "Err") continue;
        const cmp = cmpRes.value;

        if (cmp.structuralFastPath) {
          fastPathHits += 1;
          continue;
        }

        // 2. Exact v1 FP suppression signals when v2 proves equivalence
        if (!cmp.diverged) {
          if (cmp.purePredicateVerified) {
            suppressedV1ProcKeys.add(procKey);
            purePredicatesCleared += 1;
          } else if (hasFileIoSteps(cmp.beforeSymbolic) && hasFileIoSteps(cmp.afterSymbolic)) {
            suppressedV1ProcKeys.add(procKey);
            wrapperMigrationsCleared += 1;
          }
        } else {
          // 3. New v2 behavioral divergence (`severity: "warn"`)
          // If symbolic exploration short-circuited before concrete probing, enrich with a
          // bounded concrete counterexample when the proc takes parameters (~1ms, diverging procs only).
          let enrichedCounterexample = cmp.counterexample;
          let enrichedReason: string = cmp.reason;
          const afterProcObj = afterMod.procs[procName];
          if (!enrichedCounterexample && afterProcObj && afterProcObj.params.length > 0 && maxProbes > 0) {
            const ceRes = compareLoweredProcs(
              beforeProgram,
              modId,
              procName,
              afterProgram,
              modId,
              procName,
              registry,
              {
                maxProbes,
                maxProfiles: Math.min(maxProfiles, 8),
                maxLoopIters,
                alwaysRunConcreteProbes: true,
                traceOptions: { excludeSymbolicGuards: false },
                lowerOptions: options.lowerOptions,
              },
            );
            if (ceRes.tag === "Ok" && ceRes.value.counterexample) {
              enrichedCounterexample = ceRes.value.counterexample;
              enrichedReason = ceRes.value.reason;
            }
          }
          const { summary, fix } = summarizeDivergence(
            procKey,
            enrichedReason,
            cmp.beforeSymbolic,
            cmp.afterSymbolic,
            enrichedCounterexample,
          );
          findings.push({
            kind: "v2-behavioral-divergence",
            severity: "warn",
            procKey,
            v1ProcKey: v1Key,
            modId,
            file: afterMod.file,
            owner: afterMod.owner,
            procName,
            reason: enrichedReason,
            summary,
            fix,
            ...(enrichedCounterexample ? { counterexample: enrichedCounterexample } : {}),
          });
          v2Divergences += 1;
        }

        // 4. Delta-only 2-worker concurrency races (`severity: "block"`)
        const afterShape = inspectTraceEffectShape(cmp.afterSymbolic);
        if (isConcurrencyCandidate(afterShape)) {
          const afterRaces = findConcurrencyRacesForProc(
            afterProgram,
            modId,
            procName,
            afterShape,
            maxInterleaveSchedules,
            options.lowerOptions,
          );
          if (afterRaces.length > 0) {
            const beforeShape = inspectTraceEffectShape(cmp.beforeSymbolic);
            const beforeRaces = isConcurrencyCandidate(beforeShape)
              ? findConcurrencyRacesForProc(
                  beforeProgram,
                  modId,
                  procName,
                  beforeShape,
                  maxInterleaveSchedules,
                  options.lowerOptions,
                )
              : [];
            const beforeRaceKinds = new Set<ConcurrencyRaceKind>(beforeRaces.map((r) => r.kind));
            for (const race of afterRaces) {
              if (beforeRaceKinds.has(race.kind)) continue;
              findings.push({
                kind: "v2-concurrency-race",
                severity: "block",
                procKey,
                v1ProcKey: v1Key,
                modId,
                file: afterMod.file,
                owner: afterMod.owner,
                procName,
                reason: race.kind,
                ruleId: race.kind,
                summary: `${race.kind} on '${race.entityKey}' (schedule ${race.schedule.join("")}): ${race.detail}`,
                fix: RACE_FIX_RECIPES[race.kind],
              });
              newConcurrencyRaces += 1;
            }
          }
        }

        // 5. Delta-only v2 chaos invariants (`severity: "block"`)
        const beforeChaosKeys = new Set<string>(
          cmp.beforeSymbolic.allChaosFindings.map(
            (f: ChaosTraceFinding) => `${f.kind}|${f.portId}|${f.operation}`,
          ),
        );
        for (const cf of cmp.afterSymbolic.allChaosFindings) {
          if (!V2_BLOCK_CHAOS_KINDS.has(cf.kind)) continue;
          const ck = `${cf.kind}|${cf.portId}|${cf.operation}`;
          if (beforeChaosKeys.has(ck)) continue;
          findings.push({
            kind: "v2-chaos-invariant",
            severity: "block",
            procKey,
            v1ProcKey: v1Key,
            modId,
            file: afterMod.file,
            owner: afterMod.owner,
            procName,
            reason: cf.kind,
            ruleId: cf.kind,
            summary: `${cf.kind} at ${cf.portId}.${cf.operation}: ${cf.detail}`,
            fix: CHAOS_FIX_RECIPES[cf.kind],
          });
          newChaosFindings += 1;
        }

        // 6. Strictly delta-only production OTel drift checks (`after \ before`)
        if (observedWorld) {
          const beforeSurface = extractProcProdSurface(cmp.beforeSymbolic, afterMod.file);
          const afterSurface = extractProcProdSurface(cmp.afterSymbolic, afterMod.file);
          const beforeDrift = computeProcDriftEntries(
            modId,
            afterMod.owner,
            procName,
            beforeSurface,
            observedWorld,
          );
          const afterDrift = computeProcDriftEntries(
            modId,
            afterMod.owner,
            procName,
            afterSurface,
            observedWorld,
          );
          for (const entry of diffProcDriftEntries(beforeDrift, afterDrift)) {
            findings.push({
              kind: "v2-prod-drift",
              severity: entry.severity,
              procKey,
              v1ProcKey: v1Key,
              modId,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              reason: entry.ruleId,
              ruleId: entry.ruleId,
              summary: entry.summary,
              fix: entry.fix,
            });
            prodDriftFindings += 1;
          }
        }
      } else {
        // Newly added proc: check strictly for NEW concurrency races and NEW chaos invariants
        procsChecked += 1;
        const loweredAfter = lowerV1ProcToFree(afterProgram, modId, procName, {
          ...options.lowerOptions,
          maxLoopIters,
        });
        if (loweredAfter.tag === "Err") continue;
        const exploredAfter = exploreProgramProfiles(
          loweredAfter.value,
          registry,
          registry.initialWorld,
          { maxProfiles, traceOptions: { excludeSymbolicGuards: false } },
        );
        if (exploredAfter.tag === "Err") continue;

        const afterShape = inspectTraceEffectShape(exploredAfter.value);
        if (isConcurrencyCandidate(afterShape)) {
          const afterRaces = findConcurrencyRacesForProc(
            afterProgram,
            modId,
            procName,
            afterShape,
            maxInterleaveSchedules,
            options.lowerOptions,
          );
          for (const race of afterRaces) {
            findings.push({
              kind: "v2-concurrency-race",
              severity: "block",
              procKey,
              v1ProcKey: v1Key,
              modId,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              reason: race.kind,
              ruleId: race.kind,
              summary: `${race.kind} on '${race.entityKey}' (schedule ${race.schedule.join("")}): ${race.detail}`,
              fix: RACE_FIX_RECIPES[race.kind],
            });
            newConcurrencyRaces += 1;
          }
        }

        for (const cf of exploredAfter.value.allChaosFindings) {
          if (!V2_BLOCK_CHAOS_KINDS.has(cf.kind)) continue;
          findings.push({
            kind: "v2-chaos-invariant",
            severity: "block",
            procKey,
            v1ProcKey: v1Key,
            modId,
            file: afterMod.file,
            owner: afterMod.owner,
            procName,
            reason: cf.kind,
            ruleId: cf.kind,
            summary: `${cf.kind} at ${cf.portId}.${cf.operation}: ${cf.detail}`,
            fix: CHAOS_FIX_RECIPES[cf.kind],
          });
          newChaosFindings += 1;
        }

        if (observedWorld) {
          const afterSurface = extractProcProdSurface(exploredAfter.value, afterMod.file);
          const afterDrift = computeProcDriftEntries(
            modId,
            afterMod.owner,
            procName,
            afterSurface,
            observedWorld,
          );
          for (const entry of afterDrift.values()) {
            findings.push({
              kind: "v2-prod-drift",
              severity: entry.severity,
              procKey,
              v1ProcKey: v1Key,
              modId,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              reason: entry.ruleId,
              ruleId: entry.ruleId,
              summary: entry.summary,
              fix: entry.fix,
            });
            prodDriftFindings += 1;
          }
        }
      }
    }
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  return {
    findings,
    suppressedV1ProcKeys,
    stats: {
      procsChecked,
      fastPathHits,
      purePredicatesCleared,
      wrapperMigrationsCleared,
      v2Divergences,
      newConcurrencyRaces,
      newChaosFindings,
      prodDriftFindings,
      elapsedMs,
    },
  };
}
