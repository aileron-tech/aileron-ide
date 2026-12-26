// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Unified Production World Profile (`ProdWorldProfile`) Loader, OTel Span Aggregator,
 * and Delta-Only Drift Detector for BehaviorIR v3.
 *
 * Canonical disk resolution order:
 *   1. `<workspaceRoot>/.aileron/prod-world.json` (primary)
 *   2. `<workspaceRoot>/.wingbox/prod-world.json` (read-only fallback)
 *
 * Filesystem/JSON exceptions are isolated to `loadProdWorldProfile` and returned as
 * `Result<V3Error, ProdWorldProfile | null>`. All drift checks are strictly pure,
 * delta-only (`after \ before`), ZERO `any`, 100% ASCII.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ProdWorldModel } from "../log-world-calibrator.ts";
import { Err, Ok, type Result } from "../result.ts";
import {
  tLit,
  tRec,
  tStr,
  tUnit,
  v3ModuleKey,
  v3ProcKey,
  type EffectCategory,
  type ProdWorldProfile,
  type V3ColdStartSlaBudget,
  type V3EffectPort,
  type V3Error,
  type V3Expr,
  type V3GateFinding,
  type V3Module,
  type V3PortRegistry,
  type V3PortSloProfile,
  type V3Proc,
  type V3Program,
} from "./types.ts";

export interface V3OtelSpan {
  readonly portId: string;
  readonly operation: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly tag?: string;
  readonly entityId?: string;
}

const TIMEOUT_FIELD_RE =
  /^(?:timeout|timeoutms|timeout_ms|requesttimeout|connecttimeout|sockettimeout|statement_timeout|querytimeout|deadline|deadlinems)$/i;
const TIMEOUT_HINT_RE =
  /(?:AbortSignal\.timeout|WithTimeout|timeout)\(\s*(\d+(?:\.\d+)?)\s*\)/i;
const TX_CONTROL_RE =
  /^(?:begin|begintx|starttransaction|\$transaction|transaction|withtransaction|commit|rollback|abort)$/i;
const HTTP_WRITE_RE = /^(?:POST|PUT|PATCH|DELETE)$/i;
const FILE_WRITE_RE = /^(?:write|writefile|writefilesync|writejson|writetext|writestream|remove|unlink|rm|rename|append|appendfile|truncate)$/i;
const COLD_START_BOUNDARY_RE = /(?:http|fetch|grpc|rpc|lambda|worker|docker|container|spawn|exec|connect|init)/i;

function isRecord(val: unknown): val is Readonly<Record<string, unknown>> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isStringArray(val: unknown): val is readonly string[] {
  return Array.isArray(val) && val.every((x) => typeof x === "string");
}

function categoryForPortId(portId: string): EffectCategory {
  if (
    portId === "db_read" ||
    portId === "db_write" ||
    portId === "file_io" ||
    portId === "emit" ||
    portId === "clock" ||
    portId === "call_twin"
  ) {
    return portId;
  }
  return portId.startsWith("ext:") ? (portId as `ext:${string}`) : `ext:${portId}`;
}

function makeDefaultPort(portId: string): V3EffectPort {
  return {
    id: portId,
    category: categoryForPortId(portId),
    requestType: tRec({ op: tStr() }),
    okType: tUnit(),
    faultType: tLit("FAULT"),
  };
}

function mapTailLatencyKeyToPorts(key: string): readonly string[] {
  const lower = key.toLowerCase();
  if (lower === "db_read") return ["db_read"];
  if (lower === "db_write") return ["db_write"];
  if (/^(?:acquire|acquire_us|statement|statement_us|db|sql|prisma)$/i.test(lower)) {
    return ["db_read", "db_write"];
  }
  if (/^(?:http|ext:http|fetch|rpc|api|webhook)$/i.test(lower)) return ["ext:http"];
  if (/^(?:emit|bus|broker|queue|mq|kafka|nats|amqp)$/i.test(lower)) return ["emit"];
  if (/^(?:file_io|fs|disk|file)$/i.test(lower)) return ["file_io"];
  if (lower.startsWith("ext:")) return [lower];
  return [];
}

function classifyBoundaryToPortId(boundary: string, semanticHint?: string): string {
  if (semanticHint === "db_read") return "db_read";
  if (semanticHint === "db_write" || semanticHint === "db_delete") return "db_write";
  if (semanticHint === "fs_read" || semanticHint === "fs_write" || semanticHint === "fs_delete") {
    return "file_io";
  }
  if (semanticHint === "mq_publish" || semanticHint === "mq_subscribe") return "emit";
  if (semanticHint === "http_call") return "ext:http";
  if (semanticHint === "sleep" || semanticHint === "clock") return "clock";

  const lower = boundary.toLowerCase();
  if (/(?:http|fetch|axios|gateway|webhook|api|stripe|rpc|client\.post|client\.get)/i.test(lower)) {
    return "ext:http";
  }
  if (/(?:bus|broker|mqtt|amqp|kafka|nats|queue|emit|publish)/i.test(lower)) return "emit";
  if (/(?:^fs\.|^fsp\.|filesystem|bun\.file|bun\.write|readfile|writefile|stat)/i.test(lower)) {
    return "file_io";
  }
  if (/\.(?:insert|update|delete|upsert|save|create|commit|exec|execute)$/i.test(lower)) {
    return "db_write";
  }
  if (/\.(?:select|find|findunique|findfirst|findmany|get|load|query|read)$/i.test(lower)) {
    return "db_read";
  }
  return `ext:${boundary}`;
}

/**
 * Upgrade a legacy `ProdWorldModel` (`prod-world-v1`) into a canonical `ProdWorldProfile`.
 */
export function upgradeLegacyProdWorld(
  legacy: ProdWorldModel,
  sourcePath?: string,
): ProdWorldProfile {
  const ports: Record<string, V3EffectPort> = {};
  const profiles: Record<string, V3PortSloProfile> = {};

  const upsert = (
    portId: string,
    patch: {
      readonly p50Ms?: number;
      readonly p95Ms?: number;
      readonly p99Ms?: number;
      readonly maxPending?: number;
      readonly maxOpen?: number;
      readonly faultRate?: number;
      readonly op?: string;
    },
  ): void => {
    const existing = profiles[portId];
    const port = ports[portId] ?? existing?.port ?? makeDefaultPort(portId);
    ports[portId] = port;
    const ops = new Set<string>(existing?.observedOperations ?? []);
    if (patch.op) ops.add(patch.op);
    profiles[portId] = {
      port,
      observedOperations: [...ops].sort(),
      observedOkTags: existing?.observedOkTags ?? ["ok"],
      observedFaultTags: existing?.observedFaultTags ?? [],
      spanCount: (existing?.spanCount ?? 0) + 1,
      faultRate: Math.max(existing?.faultRate ?? 0, patch.faultRate ?? 0),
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

  for (const [key, stats] of Object.entries(legacy.tailLatenciesUs ?? {})) {
    const targetPorts = mapTailLatencyKeyToPorts(key);
    const p50Ms = stats.p50 !== undefined ? Number((stats.p50 / 1000).toFixed(2)) : undefined;
    const p95Ms = Number((stats.p95 / 1000).toFixed(2));
    const p99Ms = stats.p99 !== undefined ? Number((stats.p99 / 1000).toFixed(2)) : undefined;
    for (const pid of targetPorts) {
      upsert(pid, { p50Ms, p95Ms, p99Ms });
    }
  }

  for (const [boundary, outcome] of Object.entries(legacy.observedBoundaryOutcomes ?? {})) {
    const pid = classifyBoundaryToPortId(boundary);
    const raw = outcome as unknown as Readonly<Record<string, unknown>>;
    const p95Ms = typeof outcome.p95Ms === "number" ? outcome.p95Ms : undefined;
    const p99Ms = typeof raw["p99Ms"] === "number" ? raw["p99Ms"] : undefined;
    const total = outcome.okValues.length + outcome.errorCount;
    const faultRate = total > 0 ? outcome.errorCount / total : 0;
    upsert(pid, { p95Ms, p99Ms, faultRate, op: boundary });
  }

  const gauges = legacy.observedGauges ?? {};
  const maxPending = gauges["maxPending"] ?? gauges["max_pending_acquires"];
  const maxOpen = gauges["maxOpen"] ?? gauges["max_open_connections"];
  if (maxPending !== undefined || maxOpen !== undefined) {
    if (profiles["db_read"]) upsert("db_read", { maxPending, maxOpen });
    if (profiles["db_write"]) upsert("db_write", { maxPending, maxOpen });
  }

  const rawLegacy = legacy as unknown as Readonly<Record<string, unknown>>;
  const entityAllowedPorts: Record<string, readonly string[]> = {};
  const rawAllowed = rawLegacy["entityAllowedPorts"] ?? rawLegacy["allowedPorts"];
  if (isRecord(rawAllowed)) {
    for (const [k, v] of Object.entries(rawAllowed)) {
      if (isStringArray(v)) entityAllowedPorts[k] = v;
    }
  }

  let coldStartSla: V3ColdStartSlaBudget | undefined;
  const rawCold = rawLegacy["coldStartSla"];
  if (isRecord(rawCold) && typeof rawCold["clientDeadlineMs"] === "number") {
    coldStartSla = {
      clientDeadlineMs: rawCold["clientDeadlineMs"],
      ...(typeof rawCold["observedColdStartP95Ms"] === "number"
        ? { observedColdStartP95Ms: rawCold["observedColdStartP95Ms"] }
        : {}),
      ...(typeof rawCold["maxRestartRecoveryMs"] === "number"
        ? { maxRestartRecoveryMs: rawCold["maxRestartRecoveryMs"] }
        : {}),
    };
  }

  return {
    schemaVersion: "prod-world-v3",
    status: "observed",
    ...(sourcePath ? { sourcePath } : {}),
    ports,
    profiles,
    entityAllowedPorts,
    observedFieldValues: legacy.observedFieldValues ?? {},
    observedFaultBoundaries: legacy.observedFaultBoundaries ?? {},
    ...(coldStartSla ? { coldStartSla } : {}),
  };
}

/**
 * Parse a raw JSON object representing either `prod-world-v3` or legacy `prod-world-v1`.
 */
export function parseProdWorldJson(
  raw: unknown,
  sourcePath?: string,
): Result<V3Error, ProdWorldProfile> {
  if (!isRecord(raw)) {
    return Err({
      kind: "InvalidWirePayload",
      detail: "prodProfile must be a JSON object",
    });
  }
  if (raw["schemaVersion"] === "prod-world-v3") {
    const rawPorts = isRecord(raw["ports"]) ? raw["ports"] : {};
    const rawProfiles = isRecord(raw["profiles"]) ? raw["profiles"] : {};
    const ports: Record<string, V3EffectPort> = {};
    const profiles: Record<string, V3PortSloProfile> = {};

    for (const [pid, pVal] of Object.entries(rawPorts)) {
      if (isRecord(pVal) && typeof pVal["id"] === "string") {
        ports[pid] = pVal as unknown as V3EffectPort;
      } else {
        ports[pid] = makeDefaultPort(pid);
      }
    }

    for (const [pid, profVal] of Object.entries(rawProfiles)) {
      if (!isRecord(profVal)) continue;
      const port =
        ports[pid] ??
        (isRecord(profVal["port"]) && typeof profVal["port"]["id"] === "string"
          ? (profVal["port"] as unknown as V3EffectPort)
          : makeDefaultPort(pid));
      ports[pid] = port;
      profiles[pid] = {
        port,
        observedOperations: isStringArray(profVal["observedOperations"])
          ? profVal["observedOperations"]
          : [],
        observedOkTags: isStringArray(profVal["observedOkTags"])
          ? profVal["observedOkTags"]
          : ["ok"],
        observedFaultTags: isStringArray(profVal["observedFaultTags"])
          ? profVal["observedFaultTags"]
          : [],
        spanCount: typeof profVal["spanCount"] === "number" ? profVal["spanCount"] : 1,
        faultRate: typeof profVal["faultRate"] === "number" ? profVal["faultRate"] : 0,
        p50LatencyMs: typeof profVal["p50LatencyMs"] === "number" ? profVal["p50LatencyMs"] : 0,
        ...(typeof profVal["p95LatencyMs"] === "number"
          ? { p95LatencyMs: profVal["p95LatencyMs"] }
          : {}),
        ...(typeof profVal["p99LatencyMs"] === "number"
          ? { p99LatencyMs: profVal["p99LatencyMs"] }
          : {}),
        ...(typeof profVal["maxPending"] === "number"
          ? { maxPending: profVal["maxPending"] }
          : {}),
        ...(typeof profVal["maxOpen"] === "number" ? { maxOpen: profVal["maxOpen"] } : {}),
      };
    }

    const entityAllowedPorts: Record<string, readonly string[]> = {};
    if (isRecord(raw["entityAllowedPorts"])) {
      for (const [k, v] of Object.entries(raw["entityAllowedPorts"])) {
        if (isStringArray(v)) entityAllowedPorts[k] = v;
      }
    }

    const observedFieldValues: Record<string, readonly string[]> = {};
    if (isRecord(raw["observedFieldValues"])) {
      for (const [k, v] of Object.entries(raw["observedFieldValues"])) {
        if (isStringArray(v)) observedFieldValues[k] = v;
      }
    }

    const observedFaultBoundaries: Record<string, number> = {};
    if (isRecord(raw["observedFaultBoundaries"])) {
      for (const [k, v] of Object.entries(raw["observedFaultBoundaries"])) {
        if (typeof v === "number") observedFaultBoundaries[k] = v;
      }
    }

    let coldStartSla: V3ColdStartSlaBudget | undefined;
    if (isRecord(raw["coldStartSla"]) && typeof raw["coldStartSla"]["clientDeadlineMs"] === "number") {
      coldStartSla = {
        clientDeadlineMs: raw["coldStartSla"]["clientDeadlineMs"],
        ...(typeof raw["coldStartSla"]["observedColdStartP95Ms"] === "number"
          ? { observedColdStartP95Ms: raw["coldStartSla"]["observedColdStartP95Ms"] }
          : {}),
        ...(typeof raw["coldStartSla"]["maxRestartRecoveryMs"] === "number"
          ? { maxRestartRecoveryMs: raw["coldStartSla"]["maxRestartRecoveryMs"] }
          : {}),
      };
    }

    return Ok({
      schemaVersion: "prod-world-v3",
      status: "observed",
      ...(sourcePath ?? (typeof raw["sourcePath"] === "string" ? raw["sourcePath"] : undefined)
        ? { sourcePath: sourcePath ?? String(raw["sourcePath"]) }
        : {}),
      ports,
      profiles,
      entityAllowedPorts,
      observedFieldValues,
      observedFaultBoundaries,
      ...(coldStartSla ? { coldStartSla } : {}),
      ...(typeof raw["maxPayloadBytes"] === "number"
        ? { maxPayloadBytes: raw["maxPayloadBytes"] }
        : {}),
    });
  }

  return Ok(upgradeLegacyProdWorld(raw as unknown as ProdWorldModel, sourcePath));
}

/**
 * Load unified `ProdWorldProfile` from workspace disk:
 * Primary: `.aileron/prod-world.json`
 * Fallback: `.wingbox/prod-world.json`
 */
export function loadProdWorldProfile(
  workspaceRoot: string,
): Result<V3Error, ProdWorldProfile | null> {
  const rootAbs = resolve(workspaceRoot);
  const candidates = [
    join(rootAbs, ".aileron", "prod-world.json"),
    join(rootAbs, ".wingbox", "prod-world.json"),
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const text = readFileSync(filePath, "utf8");
      const parsed: unknown = JSON.parse(text);
      return parseProdWorldJson(parsed, filePath);
    } catch (err) {
      return Err({
        kind: "ProfileReadError",
        path: filePath,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return Ok(null);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

/**
 * Pure OTel span aggregator building a calibrated `ProdWorldProfile`.
 */
export function bootstrapProdWorldFromSpans(
  spans: readonly V3OtelSpan[],
  coldStartSla?: V3ColdStartSlaBudget,
): ProdWorldProfile {
  const byPort = new Map<string, V3OtelSpan[]>();
  const entityPorts = new Map<string, Set<string>>();

  for (const span of spans) {
    let bucket = byPort.get(span.portId);
    if (!bucket) {
      bucket = [];
      byPort.set(span.portId, bucket);
    }
    bucket.push(span);
    if (span.entityId) {
      let set = entityPorts.get(span.entityId);
      if (!set) {
        set = new Set<string>();
        entityPorts.set(span.entityId, set);
      }
      set.add(span.portId);
    }
  }

  const ports: Record<string, V3EffectPort> = {};
  const profiles: Record<string, V3PortSloProfile> = {};

  for (const [portId, list] of byPort.entries()) {
    const port = makeDefaultPort(portId);
    ports[portId] = port;
    const durations = list.map((s) => s.durationMs).sort((a, b) => a - b);
    const faults = list.filter((s) => !s.ok);
    const ops = [...new Set(list.map((s) => s.operation))].sort();
    const okTags = [...new Set(list.filter((s) => s.ok).map((s) => s.tag ?? "ok"))].sort();
    const faultTags = [...new Set(faults.map((s) => s.tag ?? "error"))].sort();
    profiles[portId] = {
      port,
      observedOperations: ops,
      observedOkTags: okTags,
      observedFaultTags: faultTags,
      spanCount: list.length,
      faultRate: list.length > 0 ? Number((faults.length / list.length).toFixed(4)) : 0,
      p50LatencyMs: percentile(durations, 0.5),
      p95LatencyMs: percentile(durations, 0.95),
      p99LatencyMs: percentile(durations, 0.99),
    };
  }

  const entityAllowedPorts: Record<string, readonly string[]> = {};
  for (const [entity, set] of entityPorts.entries()) {
    entityAllowedPorts[entity] = [...set].sort();
  }

  return {
    schemaVersion: "prod-world-v3",
    status: "observed",
    ports: ports as V3PortRegistry,
    profiles,
    entityAllowedPorts,
    observedFieldValues: {},
    observedFaultBoundaries: {},
    ...(coldStartSla ? { coldStartSla } : {}),
  };
}

interface ProcProdSurface {
  readonly ports: ReadonlySet<string>;
  readonly writePorts: ReadonlySet<string>;
  readonly coldStartBoundaries: ReadonlySet<string>;
  readonly minTimeoutMsByPort: ReadonlyMap<string, number>;
}

function extractTimeoutsFromExpr(expr: V3Expr, isPython: boolean, out: number[]): void {
  switch (expr.op) {
    case "obj":
      for (const [k, v] of Object.entries(expr.fields)) {
        if (TIMEOUT_FIELD_RE.test(k) && v.op === "lit" && typeof v.value === "number" && v.value > 0) {
          out.push(isPython && k.toLowerCase() === "timeout" && v.value <= 10 ? v.value * 1000 : v.value);
        } else {
          extractTimeoutsFromExpr(v, isPython, out);
        }
      }
      break;
    case "arr":
      for (const item of expr.items) extractTimeoutsFromExpr(item, isPython, out);
      break;
    case "str_op":
      if (expr.method === "call:timeout" && expr.args[0]?.op === "lit" && typeof expr.args[0].value === "number") {
        out.push(expr.args[0].value);
      }
      for (const a of expr.args) extractTimeoutsFromExpr(a, isPython, out);
      break;
    case "construct":
      for (const a of expr.args) extractTimeoutsFromExpr(a, isPython, out);
      break;
    default:
      break;
  }
}

function isWriteCall(portId: string, method: string, args: readonly V3Expr[]): boolean {
  if (portId === "db_write") return !TX_CONTROL_RE.test(method);
  if (portId === "emit") return true;
  if (portId === "file_io") return FILE_WRITE_RE.test(method.toLowerCase());
  if (portId === "ext:http") {
    if (HTTP_WRITE_RE.test(method)) return true;
    for (const a of args) {
      if (a.op === "obj") {
        const m = a.fields["method"];
        if (m?.op === "lit" && typeof m.value === "string" && HTTP_WRITE_RE.test(m.value)) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractProcProdSurface(mod: V3Module, proc: V3Proc): ProcProdSurface {
  const ports = new Set<string>();
  const writePorts = new Set<string>();
  const coldStartBoundaries = new Set<string>();
  const minTimeoutMsByPort = new Map<string, number>();
  const isPython = mod.language === "py";

  for (const node of Object.values(proc.nodes)) {
    if (node.kind !== "effect_call") continue;
    if (node.boundary.startsWith("call_twin.")) continue;
    const portId = classifyBoundaryToPortId(node.boundary, node.semanticHint);
    if (portId === "clock") continue;
    ports.add(portId);
    if (isWriteCall(portId, node.method, node.args)) {
      writePorts.add(portId);
    }
    if (COLD_START_BOUNDARY_RE.test(node.boundary)) {
      coldStartBoundaries.add(node.boundary);
    }

    const timeouts: number[] = [];
    for (const arg of node.args) {
      extractTimeoutsFromExpr(arg, isPython, timeouts);
    }
    if (node.argHint) {
      const m = TIMEOUT_HINT_RE.exec(node.argHint);
      if (m && m[1]) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) timeouts.push(n);
      }
    }
    for (const ms of timeouts) {
      const cur = minTimeoutMsByPort.get(portId);
      if (cur === undefined || ms < cur) {
        minTimeoutMsByPort.set(portId, ms);
      }
    }
  }

  return { ports, writePorts, coldStartBoundaries, minTimeoutMsByPort };
}

function lookupSloProfile(
  profile: ProdWorldProfile,
  portId: string,
): V3PortSloProfile | undefined {
  return (
    profile.profiles[portId] ??
    (portId === "db_write" ? profile.profiles["db_read"] : undefined) ??
    (portId === "db_read" ? profile.profiles["db_write"] : undefined)
  );
}

/**
 * Strictly delta-only (`after \ before`) production drift evaluation against `ProdWorldProfile`:
 * - OTel p99 / p95 timeout budget drift (`PROD_DRIFT`)
 * - Saturated DB/port pool drift (`PROD_DRIFT`)
 * - Cold-start SLA breach on newly added synchronous dependency (`PROD_DRIFT`)
 * - Unauthorized port vs entity contract (`HARD_BLOCK`)
 * - Shadow write on unmodeled port absent from observed production skeleton (`HARD_BLOCK`)
 */
export function evaluateProdDriftDelta(
  beforeProgram: V3Program,
  afterProgram: V3Program,
  profile: ProdWorldProfile,
  scopeModIds?: ReadonlySet<string>,
): readonly V3GateFinding[] {
  const findings: V3GateFinding[] = [];
  const observedPortCount = Object.keys(profile.ports).length;

  for (const [modId, afterMod] of afterProgram.modules.entries()) {
    if (scopeModIds && !scopeModIds.has(modId)) continue;
    const beforeMod = beforeProgram.modules.get(modId);

    for (const procName of Object.keys(afterMod.procs).sort()) {
      const afterProc = afterMod.procs[procName]!;
      const beforeProc = beforeMod?.procs[procName];
      const procKey = v3ProcKey(modId, procName);

      const beforeSurface: ProcProdSurface = beforeProc
        ? extractProcProdSurface(beforeMod!, beforeProc)
        : {
            ports: new Set(),
            writePorts: new Set(),
            coldStartBoundaries: new Set(),
            minTimeoutMsByPort: new Map(),
          };
      const afterSurface = extractProcProdSurface(afterMod, afterProc);

      // 1. Timeout below observed p99 / p95 (strictly new or tightened strictly lower)
      for (const [portId, afterTimeoutMs] of afterSurface.minTimeoutMsByPort.entries()) {
        const beforeTimeoutMs = beforeSurface.minTimeoutMsByPort.get(portId);
        const slo = lookupSloProfile(profile, portId);
        if (!slo) continue;

        if (slo.p99LatencyMs !== undefined && afterTimeoutMs < slo.p99LatencyMs) {
          const alreadyViolated =
            beforeTimeoutMs !== undefined &&
            beforeTimeoutMs < slo.p99LatencyMs &&
            afterTimeoutMs >= beforeTimeoutMs;
          if (!alreadyViolated) {
            findings.push({
              tier: "PROD_DRIFT",
              category: "prod_drift_latency",
              ruleId: "timeout-below-prod-p99",
              procKey,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              summary: `Port '${portId}' timeout ${afterTimeoutMs}ms is below observed production p99=${slo.p99LatencyMs}ms`,
              fix: `Raise '${portId}' timeout above observed production p99 (${slo.p99LatencyMs}ms) or add bounded retries/circuit-breaking.`,
              metrics: {
                timeoutMs: afterTimeoutMs,
                p99LatencyMs: slo.p99LatencyMs,
                ...(slo.p95LatencyMs !== undefined ? { p95LatencyMs: slo.p95LatencyMs } : {}),
              },
            });
          }
        } else if (
          slo.p99LatencyMs === undefined &&
          slo.p95LatencyMs !== undefined &&
          afterTimeoutMs < slo.p95LatencyMs
        ) {
          const alreadyViolated =
            beforeTimeoutMs !== undefined &&
            beforeTimeoutMs < slo.p95LatencyMs &&
            afterTimeoutMs >= beforeTimeoutMs;
          if (!alreadyViolated) {
            findings.push({
              tier: "PROD_DRIFT",
              category: "prod_drift_latency",
              ruleId: "timeout-below-prod-p95",
              procKey,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              summary: `Port '${portId}' timeout ${afterTimeoutMs}ms is below observed production p95=${slo.p95LatencyMs}ms`,
              fix: `Raise '${portId}' timeout above observed production p95 (${slo.p95LatencyMs}ms).`,
              metrics: {
                timeoutMs: afterTimeoutMs,
                p95LatencyMs: slo.p95LatencyMs,
              },
            });
          }
        }
      }

      // 2. Unauthorized port vs entity contract (`HARD_BLOCK`)
      const allowedPorts =
        profile.entityAllowedPorts[afterMod.owner] ??
        profile.entityAllowedPorts[`${afterMod.owner}.${procName}`] ??
        profile.entityAllowedPorts[modId] ??
        profile.entityAllowedPorts[procName];

      if (allowedPorts !== undefined) {
        const allowedSet = new Set(allowedPorts);
        for (const portId of afterSurface.ports) {
          if (!beforeSurface.ports.has(portId) && !allowedSet.has(portId)) {
            findings.push({
              tier: "HARD_BLOCK",
              category: "capability_unauthorized_port",
              ruleId: "unauthorized-port",
              procKey,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              summary: `Entity '${afterMod.owner}' introduced unauthorized port '${portId}' outside allowed contract [${allowedPorts.join(", ")}]`,
              fix: `Route '${portId}' access through an authorized service boundary or update the approved entity port contract.`,
            });
          }
        }
      } else if (observedPortCount > 0) {
        // 3. Shadow write on unmodeled port (`HARD_BLOCK`)
        for (const writePort of afterSurface.writePorts) {
          if (!beforeSurface.writePorts.has(writePort) && !Object.hasOwn(profile.ports, writePort)) {
            findings.push({
              tier: "HARD_BLOCK",
              category: "prod_drift_shadow_write",
              ruleId: "shadow-write-unmodeled-port",
              procKey,
              file: afterMod.file,
              owner: afterMod.owner,
              procName,
              summary: `Introduced shadow write on unmodeled port '${writePort}' absent from observed production profile [${Object.keys(profile.ports).sort().join(", ")}]`,
              fix: `Declare and approve '${writePort}' in the production world / delta contract before adding new write side effects.`,
            });
          }
        }
      }

      // 4. Pool saturation drift on newly introduced port call (`PROD_DRIFT`)
      for (const portId of afterSurface.ports) {
        if (beforeSurface.ports.has(portId)) continue;
        const slo = lookupSloProfile(profile, portId);
        if (!slo) continue;
        const saturated =
          slo.maxPending !== undefined &&
          (slo.maxPending >= 5 || (slo.maxOpen !== undefined && slo.maxPending > slo.maxOpen));
        if (saturated) {
          findings.push({
            tier: "PROD_DRIFT",
            category: "prod_drift_saturation",
            ruleId: "slo-pool-saturation-drift",
            procKey,
            file: afterMod.file,
            owner: afterMod.owner,
            procName,
            summary: `Added call to saturated port '${portId}' (maxPending=${slo.maxPending}${slo.maxOpen !== undefined ? `, maxOpen=${slo.maxOpen}` : ""})`,
            fix: `Batch reads, cache, or add backpressure before adding round-trips on saturated port '${portId}'.`,
            metrics: {
              maxPending: slo.maxPending ?? 0,
              ...(slo.maxOpen !== undefined ? { maxOpen: slo.maxOpen } : {}),
            },
          });
        }
      }

      // 5. Cold-start SLA drift (`PROD_DRIFT`)
      if (
        profile.coldStartSla &&
        profile.coldStartSla.observedColdStartP95Ms !== undefined &&
        profile.coldStartSla.observedColdStartP95Ms > profile.coldStartSla.clientDeadlineMs
      ) {
        for (const boundary of afterSurface.coldStartBoundaries) {
          if (beforeSurface.coldStartBoundaries.has(boundary)) continue;
          findings.push({
            tier: "PROD_DRIFT",
            category: "prod_drift_cold_start_sla",
            ruleId: "cold-start-sla-exceeded",
            procKey,
            file: afterMod.file,
            owner: afterMod.owner,
            procName,
            summary: `Added synchronous dependency '${boundary}' while observed cold-start p95=${profile.coldStartSla.observedColdStartP95Ms}ms exceeds client deadline ${profile.coldStartSla.clientDeadlineMs}ms`,
            fix: `Defer cold-start initialization asynchronously, keep warm pools, or raise clientDeadlineMs above ${profile.coldStartSla.observedColdStartP95Ms}ms.`,
            metrics: {
              observedColdStartP95Ms: profile.coldStartSla.observedColdStartP95Ms,
              clientDeadlineMs: profile.coldStartSla.clientDeadlineMs,
            },
          });
          break;
        }
      }
    }
  }

  return findings;
}
