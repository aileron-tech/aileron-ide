// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Declarative JSON Serializer, Rule-Based Effect Handler, Port-Trace Formatter,
 * and Built-In Demo Bundle for BehaviorIR v2 (FormalState, StateDelta, Drift).
 * Pure, zero-eval, deterministic, ASCII-only, zero TypeScript `any`, 100% local. */

import {
  bootstrapObservedSkeleton,
  computeStateDelta,
  detectProductionDrift,
  fail,
  flatMapFree,
  performOrFail,
  pure,
  serializeValue,
  tRec,
  tStr,
  tSum,
  tUnit,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vVariant,
  validateImplementationAgainstDelta,
  type BehavioralEntity,
  type ConformanceReport,
  type DriftSignal,
  type EffectCall,
  type EffectHandler,
  type EffectOutcome,
  type EffectPort,
  type EpistemicStatus,
  type FormalState,
  type FreeProgram,
  type IRType,
  type IRValue,
  type Multiplicity,
  type ObservedPortProfile,
  type ObservedTwinSkeleton,
  type PortRegistry,
  type StateDelta,
  type TelemetrySpan,
  type TypeRegistry,
  type VerificationScenario,
} from "./behavior-ir-v2/index.ts";
import {
  liftTsFileToBehaviorV2,
  liftTsSourceToBehavioralEntity,
  type EntityExtractionSpec,
  type ParallelGroupInfo,
  type PortCallBinding,
  type SequentialLoopEffectInfo,
} from "./behavior-v1-to-v2-bridge.ts";
import { Err, Ok, type Result } from "./result.ts";

export type { ParallelGroupInfo, SequentialLoopEffectInfo };

export interface ExtendedConformanceReport extends ConformanceReport {
  readonly parallelGroups: readonly ParallelGroupInfo[];
  readonly sequentialLoops: readonly SequentialLoopEffectInfo[];
  readonly autoBound: boolean;
}

export interface SerializedWorldHandlerRule {
  readonly portId: string;
  readonly operation?: string;
  readonly matchPayloadField?: {
    readonly field: string;
    readonly value: IRValue;
  };
  readonly stepIndex?: number;
  readonly outcome: EffectOutcome;
}

export interface DeclarativePortStep {
  readonly portId: string;
  readonly operation: string;
  readonly multiplicity?: Multiplicity;
  readonly payload?: IRValue;
  readonly payloadFromInput?: boolean;
  readonly faultCode?: string;
}

export interface DeclarativeBranchSpec {
  readonly steps: readonly DeclarativePortStep[];
  readonly returnValue?: IRValue;
  readonly fail?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface SerializedEntitySpec {
  readonly id: string;
  readonly status: EpistemicStatus;
  readonly inType: IRType;
  readonly outType: IRType;
  readonly allowedPorts: readonly string[];
  readonly procName: string;
  readonly portBindings: readonly PortCallBinding[];
  readonly variantField?: string;
  readonly okTagField?: string;
  readonly source?: string;
  readonly filePath?: string;
  readonly programByVariant?: Readonly<Record<string, DeclarativeBranchSpec>>;
  readonly parallelGroups?: readonly ParallelGroupInfo[];
  readonly sequentialLoops?: readonly SequentialLoopEffectInfo[];
}

export interface SerializedFormalState {
  readonly version: string;
  readonly types: TypeRegistry;
  readonly ports: PortRegistry;
  readonly entities: Readonly<Record<string, SerializedEntitySpec>>;
  readonly handlerRules: readonly SerializedWorldHandlerRule[];
  readonly observedProfiles?: Readonly<Record<string, ObservedPortProfile>>;
}

export interface SerializedDeltaBundle {
  readonly stateNextVersion: string;
  readonly delta: StateDelta;
  readonly scenarios: readonly VerificationScenario[];
}

export interface RuleWorldState {
  readonly recordedEffects: readonly EffectCall[];
}

function defaultValueForType(type: IRType, types: TypeRegistry = {}, depth = 0): IRValue {
  if (depth > 6) return vUnit();
  switch (type.kind) {
    case "unit":
      return vUnit();
    case "bool":
      return vBool(true);
    case "number":
      return vNum(1);
    case "string":
      return vStr("ok");
    case "literal":
      if (typeof type.value === "boolean") return vBool(type.value);
      if (typeof type.value === "number") return vNum(type.value);
      return vStr(type.value);
    case "list":
      return vList([]);
    case "record": {
      const fields: Record<string, IRValue> = {};
      for (const [k, ft] of Object.entries(type.fields)) {
        fields[k] = defaultValueForType(ft, types, depth + 1);
      }
      return vRec(fields);
    }
    case "sum": {
      const tags = Object.keys(type.variants).sort();
      const first = tags[0];
      if (!first) return vUnit();
      return vVariant(first, defaultValueForType(type.variants[first]!, types, depth + 1));
    }
    case "ref": {
      const resolved = types[type.name];
      return resolved ? defaultValueForType(resolved, types, depth + 1) : vUnit();
    }
  }
}

function matchesRulePayload(
  payload: IRValue,
  match: { readonly field: string; readonly value: IRValue },
): boolean {
  if (payload.kind === "record") {
    const fieldVal = payload.fields[match.field];
    return fieldVal !== undefined && serializeValue(fieldVal) === serializeValue(match.value);
  }
  if (payload.kind === "variant" && payload.payload.kind === "record") {
    const fieldVal = payload.payload.fields[match.field];
    return fieldVal !== undefined && serializeValue(fieldVal) === serializeValue(match.value);
  }
  return false;
}

/**
 * Pure deterministic rule-based EffectHandler interpreter (zero eval, zero I/O).
 * Evaluates explicit rules in order; if no rule matches a registered port, falls back
 * to a type-valid `Ok` outcome synthesized from `ports[portId].okType`.
 */
export function createRuleBasedEffectHandler(
  rules: readonly SerializedWorldHandlerRule[],
  ports: PortRegistry = {},
  types: TypeRegistry = {},
): EffectHandler<RuleWorldState> {
  return (effect, world, stepIndex) => {
    const nextWorld: RuleWorldState = {
      recordedEffects: [...world.recordedEffects, effect],
    };
    for (const rule of rules) {
      if (rule.portId !== effect.portId) continue;
      if (rule.operation !== undefined && rule.operation !== effect.operation) continue;
      if (rule.stepIndex !== undefined && rule.stepIndex !== stepIndex) continue;
      if (
        rule.matchPayloadField !== undefined &&
        !matchesRulePayload(effect.payload, rule.matchPayloadField)
      ) {
        continue;
      }
      return Ok({ outcome: rule.outcome, nextWorld });
    }
    const port = ports[effect.portId];
    const fallbackVal = port ? defaultValueForType(port.okType, types) : vUnit();
    return Ok({
      outcome: { tag: "Ok", value: fallbackVal },
      nextWorld,
    });
  };
}

function buildDeclarativeProgram(
  spec: SerializedEntitySpec,
): (input: IRValue) => FreeProgram<IRValue> {
  const branches = spec.programByVariant ?? {};
  return (input: IRValue): FreeProgram<IRValue> => {
    const tag =
      input.kind === "variant"
        ? input.tag
        : input.kind === "record" &&
            spec.variantField &&
            input.fields[spec.variantField]?.kind === "string"
          ? (input.fields[spec.variantField] as { readonly kind: "string"; readonly value: string }).value
          : "default";

    const branch = branches[tag] ?? branches["*"];
    if (!branch) {
      return fail("UNHANDLED_VARIANT", `No declarative branch for tag '${tag}' on ${spec.id}`);
    }

    const inputPayload = input.kind === "variant" ? input.payload : input;
    const buildFromIndex = (idx: number): FreeProgram<IRValue> => {
      if (idx >= branch.steps.length) {
        if (branch.fail) {
          return fail(branch.fail.code, branch.fail.message);
        }
        return pure(branch.returnValue ?? vUnit());
      }
      const step = branch.steps[idx]!;
      const payload = step.payloadFromInput ? inputPayload : (step.payload ?? vUnit());
      const mult: Multiplicity = step.multiplicity ?? "once";
      const faultCode = step.faultCode ?? `${step.portId}_fault`;
      return flatMapFree(
        performOrFail(
          { portId: step.portId, operation: step.operation, payload },
          faultCode,
          mult,
        ),
        () => buildFromIndex(idx + 1),
      );
    };
    return buildFromIndex(0);
  };
}

export function materializeEntityFromSpec(
  spec: SerializedEntitySpec,
): Result<string, BehavioralEntity> {
  if (spec.source !== undefined && spec.source.trim().length > 0) {
    const extractionSpec: EntityExtractionSpec = {
      entityId: spec.id,
      procName: spec.procName,
      inType: spec.inType,
      outType: spec.outType,
      allowedPorts: spec.allowedPorts,
      portBindings: spec.portBindings,
      ...(spec.variantField !== undefined ? { variantField: spec.variantField } : {}),
      ...(spec.okTagField !== undefined ? { okTagField: spec.okTagField } : {}),
    };
    const lifted = liftTsSourceToBehavioralEntity(
      spec.source,
      spec.filePath ?? `${spec.id}.ts`,
      extractionSpec,
    );
    if (lifted.tag === "Err") return lifted;
    return Ok({
      ...lifted.value,
      status: spec.status,
    });
  }
  return Ok({
    id: spec.id,
    status: spec.status,
    inType: spec.inType,
    outType: spec.outType,
    allowedPorts: spec.allowedPorts,
    program: buildDeclarativeProgram(spec),
  });
}

export function materializeFormalState(
  serialized: SerializedFormalState,
): Result<string, FormalState<RuleWorldState>> {
  const entities: Record<string, BehavioralEntity> = {};
  for (const [id, spec] of Object.entries(serialized.entities)) {
    const entRes = materializeEntityFromSpec(spec);
    if (entRes.tag === "Err") {
      return Err(`Failed to materialize entity '${id}': ${entRes.error}`);
    }
    entities[id] = entRes.value;
  }
  const handler = createRuleBasedEffectHandler(
    serialized.handlerRules,
    serialized.ports,
    serialized.types,
  );
  return Ok({
    version: serialized.version,
    types: serialized.types,
    ports: serialized.ports,
    entities,
    handler,
    initialWorld: { recordedEffects: [] },
  });
}

export function deserializeFormalState(
  rawJson: string,
): Result<string, SerializedFormalState> {
  try {
    const parsed = JSON.parse(rawJson) as Partial<SerializedFormalState>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.version !== "string" ||
      !parsed.ports ||
      !parsed.entities
    ) {
      return Err("Invalid SerializedFormalState JSON: missing version, ports, or entities.");
    }
    return Ok({
      version: parsed.version,
      types: parsed.types ?? {},
      ports: parsed.ports,
      entities: parsed.entities,
      handlerRules: parsed.handlerRules ?? [],
      ...(parsed.observedProfiles ? { observedProfiles: parsed.observedProfiles } : {}),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err(`Invalid JSON for SerializedFormalState: ${msg}`);
  }
}

export function serializeFormalState(state: SerializedFormalState): string {
  return JSON.stringify(state, null, 2) + "\n";
}

export function parseTelemetrySpans(
  rawText: string,
): Result<string, readonly TelemetrySpan[]> {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return Ok([]);
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return Ok(parsed as readonly TelemetrySpan[]);
      }
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { readonly spans?: unknown }).spans)
      ) {
        return Ok((parsed as { readonly spans: readonly TelemetrySpan[] }).spans);
      }
      return Err("Expected JSON array of TelemetrySpan or { spans: [...] }.");
    } catch {
      // Fall through to JSONL parsing when multiple top-level `{...}\n{...}` objects exist
    }
  }
  const spans: TelemetrySpan[] = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      spans.push(JSON.parse(line) as TelemetrySpan);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err(`Invalid telemetry JSONL at line ${i + 1}: ${msg}`);
    }
  }
  return Ok(spans);
}

/**
 * Converts an observed skeleton from OTel telemetry spans into a serializable State_0 JSON.
 */
export function buildSerializedState0FromSpans(
  spans: readonly TelemetrySpan[],
  version = "State_0",
): { readonly skeleton: ObservedTwinSkeleton; readonly state: SerializedFormalState } {
  const skeleton = bootstrapObservedSkeleton(spans);
  const entities: Record<string, SerializedEntitySpec> = {};
  const handlerRules: SerializedWorldHandlerRule[] = [];

  for (const [portId, prof] of Object.entries(skeleton.profiles)) {
    const firstOk = prof.observedOkTags[0];
    handlerRules.push({
      portId,
      outcome: {
        tag: "Ok",
        value: firstOk ? vVariant(firstOk, vUnit()) : vUnit(),
      },
    });
  }

  const byEntity = new Map<string, TelemetrySpan[]>();
  for (const sp of spans) {
    const list = byEntity.get(sp.entityId) ?? [];
    list.push(sp);
    byEntity.set(sp.entityId, list);
  }

  for (const [entityId, allowedPorts] of Object.entries(skeleton.entityTopology)) {
    const eSpans = byEntity.get(entityId) ?? [];
    const reqTags = [...new Set(eSpans.map((s) => s.requestTag))].sort();
    const variants: Record<string, IRType> = {};
    const programByVariant: Record<string, DeclarativeBranchSpec> = {};

    for (const tag of reqTags) {
      variants[tag] = tUnit();
      const seenStep = new Set<string>();
      const steps: DeclarativePortStep[] = [];
      for (const sp of eSpans) {
        if (sp.requestTag !== tag) continue;
        const key = `${sp.portId}.${sp.operation}`;
        if (seenStep.has(key)) continue;
        seenStep.add(key);
        steps.push({
          portId: sp.portId,
          operation: sp.operation,
          multiplicity: "once",
          payload: vRec({ tag: vVariant(tag, vUnit()) }),
        });
      }
      programByVariant[tag] = { steps, returnValue: vStr("ok") };
    }

    entities[entityId] = {
      id: entityId,
      status: "observed",
      inType: tSum(variants),
      outType: tStr(),
      allowedPorts,
      procName: entityId.split(".").pop() ?? entityId,
      portBindings: [],
      programByVariant,
    };
  }

  return {
    skeleton,
    state: {
      version,
      types: {},
      ports: skeleton.ports,
      entities,
      handlerRules,
      observedProfiles: skeleton.profiles,
    },
  };
}

export function validateTsFileAgainstDelta(
  stateNext: SerializedFormalState,
  delta: StateDelta,
  scenarios: readonly VerificationScenario[],
  candidateSource: string,
  candidateFilePath: string,
  entityId?: string,
): Result<string, ExtendedConformanceReport> {
  const matNext = materializeFormalState(stateNext);
  if (matNext.tag === "Err") return matNext;

  const targetEntityId =
    entityId ??
    delta.requiredTraceDeltas[0]?.entityId ??
    Object.keys(stateNext.entities)[0];
  if (!targetEntityId) {
    return Err("No target entity found in State_{n+1} or delta.");
  }
  const entSpec = stateNext.entities[targetEntityId];
  if (!entSpec) {
    return Err(`Entity '${targetEntityId}' not found in State '${stateNext.version}'.`);
  }

  const lifted = liftTsFileToBehaviorV2(candidateSource, candidateFilePath, {
    entityId: entSpec.id,
    procName: entSpec.procName,
    inType: entSpec.inType,
    outType: entSpec.outType,
    allowedPorts: entSpec.allowedPorts,
    ...(entSpec.portBindings.length > 0 ? { portBindings: entSpec.portBindings } : {}),
    ...(entSpec.variantField !== undefined ? { variantField: entSpec.variantField } : {}),
    ...(entSpec.okTagField !== undefined ? { okTagField: entSpec.okTagField } : {}),
  });
  if (lifted.tag === "Err") return lifted;

  const report = validateImplementationAgainstDelta(
    matNext.value,
    delta,
    { [targetEntityId]: lifted.value.entity },
    scenarios,
  );
  return Ok({
    ...report,
    parallelGroups: lifted.value.parallelGroups,
    sequentialLoops: lifted.value.sequentialLoops,
    autoBound: lifted.value.autoBound,
  });
}

export function checkSerializedStateDrift(
  state: SerializedFormalState,
  liveSpans: readonly TelemetrySpan[],
): readonly DriftSignal[] {
  const allowedByEntity: Record<string, readonly string[]> = {};
  for (const [id, spec] of Object.entries(state.entities)) {
    allowedByEntity[id] = spec.allowedPorts;
  }
  return detectProductionDrift(state.ports, allowedByEntity, liveSpans);
}

/**
 * Crisp ASCII-only terminal Port-Trace Card formatter for `state design` and `delta validate`.
 */
export function formatPortTraceCard(
  delta: StateDelta,
  conformance?: ConformanceReport | ExtendedConformanceReport,
): string {
  const lines: string[] = [];
  lines.push(`=== PORT-TRACE CARD: ${delta.fromVersion} -> ${delta.toVersion} ===`);
  if (delta.typeChanges.length > 0) {
    lines.push("Type Changes:");
    for (const tc of delta.typeChanges) {
      lines.push(`  [${tc.kind}] ${tc.typeName}: ${tc.detail}`);
    }
  }
  if (delta.addedPorts.length > 0 || delta.removedPorts.length > 0) {
    lines.push(
      `Ports: +[${delta.addedPorts.join(", ")}] -[${delta.removedPorts.join(", ")}]`,
    );
  }
  lines.push(`Required Deltas (${delta.requiredTraceDeltas.length}):`);
  for (const d of delta.requiredTraceDeltas) {
    lines.push(`  [DELTA] ${d.scenarioId} (${d.entityId})`);
    for (const st of d.after.steps) {
      lines.push(`    -> ${st}`);
    }
    lines.push(`    => ${d.after.outcome}`);
  }
  lines.push(`Locked Invariants (${delta.preservedInvariants.length}):`);
  for (const inv of delta.preservedInvariants) {
    lines.push(`  [LOCKED INV] ${inv.scenarioId} (${inv.entityId})`);
    for (const st of inv.expected.steps) {
      lines.push(`    -> ${st}`);
    }
    lines.push(`    => ${inv.expected.outcome}`);
  }
  if (conformance) {
    lines.push(
      `Conformance Verdict: ${conformance.passed ? "PASS" : "FAIL"} (deltas=${conformance.checkedDeltas}, invariants=${conformance.checkedInvariants}, mismatches=${conformance.mismatches.length})`,
    );
    if ("parallelGroups" in conformance && conformance.parallelGroups.length > 0) {
      lines.push(`Parallel Groups (${conformance.parallelGroups.length}):`);
      for (const pg of conformance.parallelGroups) {
        lines.push(
          `  [${pg.kind}] line=${pg.line} fanout=${pg.fanoutOverCollection} nestedLoop=${pg.hasNestedSequentialLoop} ports=[${pg.ports.join(", ")}]`,
        );
      }
    }
    if ("sequentialLoops" in conformance && conformance.sequentialLoops.length > 0) {
      lines.push(`Sequential Loop Effects (${conformance.sequentialLoops.length}):`);
      for (const sl of conformance.sequentialLoops) {
        lines.push(
          `  [${sl.loopKind}/${sl.multiplicity}] line=${sl.line} insideParallel=${sl.insideParallel} ${sl.portId}.${sl.operation}`,
        );
      }
    }
    for (const m of conformance.mismatches) {
      lines.push(`  [${m.category.toUpperCase()}] ${m.scenarioId} (${m.entityId}): ${m.reason}`);
      if (m.expected) {
        lines.push(`    expected: ${m.expected.steps.join(" -> ") || "(no effects)"} => ${m.expected.outcome}`);
      }
      if (m.actual) {
        lines.push(`    actual:   ${m.actual.steps.join(" -> ") || "(no effects)"} => ${m.actual.outcome}`);
      }
    }
  }
  return lines.join("\n");
}

/* =========================================================================
 * Built-In Industrial Quality Inspection Demo Bundle (Single Source of Truth)
 * Shared by twin-cli.ts, ailerond.ts, and twin-ui-server.ts!
 * ========================================================================= */

export interface DemoCandidatePreset {
  readonly id: string;
  readonly label: string;
  readonly expectedCategory: "pass" | "delta_mismatch" | "invariant_regression" | "runtime_violation";
  readonly source: string;
}

export interface ImagineCupDemoBundle {
  readonly title: string;
  readonly entityId: string;
  readonly filePath: string;
  readonly state0Spans: readonly TelemetrySpan[];
  readonly state0: SerializedFormalState;
  readonly state1: SerializedFormalState;
  readonly scenarios: readonly VerificationScenario[];
  readonly delta: StateDelta;
  readonly candidates: {
    readonly clean: DemoCandidatePreset;
    readonly leakyErp: DemoCandidatePreset;
    readonly nPlusOneLoop: DemoCandidatePreset;
    readonly brokenOkInvariant: DemoCandidatePreset;
    readonly unauthorizedPort: DemoCandidatePreset;
  };
  readonly driftSpans: readonly TelemetrySpan[];
}

export function buildImagineCupDemoBundle(): ImagineCupDemoBundle {
  const entityId = "quality.Inspection";
  const filePath = "src/quality-inspection.ts";

  const inspectionPayloadType = tRec({ partId: tStr() });
  const inputTypeState0 = tSum({ OK: inspectionPayloadType });
  const inputTypeState1 = tSum({
    OK: inspectionPayloadType,
    REJECTED: inspectionPayloadType,
  });
  const outputType = tSum({
    EXPORTED: tUnit(),
    DIVERTED: tUnit(),
  });

  const erpPort: EffectPort = {
    id: "queue:erp_export",
    category: "emit",
    requestType: inspectionPayloadType,
    okType: tSum({ ACK: tUnit() }),
    faultType: tSum({ QUEUE_UNAVAILABLE: tUnit() }),
  };
  const qualityEventsPort: EffectPort = {
    id: "db:quality_events",
    category: "db_write",
    requestType: inspectionPayloadType,
    okType: tSum({ INSERTED: tUnit() }),
    faultType: tSum({ DB_TIMEOUT: tUnit() }),
  };
  const rejectDiverterPort: EffectPort = {
    id: "plc:reject_diverter",
    category: "ext:plc",
    requestType: inspectionPayloadType,
    okType: tSum({ ACTUATED: tUnit() }),
    faultType: tSum({ PLC_OFFLINE: tUnit() }),
  };

  const portBindings: readonly PortCallBinding[] = [
    { match: "erpExport.emit", portId: "queue:erp_export", operation: "emit", payloadFields: ["partId"] },
    { match: "qualityEvents.insert", portId: "db:quality_events", operation: "insert", payloadFields: ["partId"] },
    { match: "rejectDiverter.push", portId: "plc:reject_diverter", operation: "push", payloadFields: ["partId"] },
    { match: "legacyErp.write", portId: "db:legacy_erp", operation: "write", payloadFields: ["partId"] },
  ];

  const handlerRules: readonly SerializedWorldHandlerRule[] = [
    { portId: "queue:erp_export", operation: "emit", outcome: { tag: "Ok", value: vVariant("ACK", vUnit()) } },
    { portId: "db:quality_events", operation: "insert", outcome: { tag: "Ok", value: vVariant("INSERTED", vUnit()) } },
    { portId: "plc:reject_diverter", operation: "push", outcome: { tag: "Ok", value: vVariant("ACTUATED", vUnit()) } },
  ];

  const state0Spans: readonly TelemetrySpan[] = [
    {
      traceId: "tr-001",
      entityId,
      portId: "queue:erp_export",
      category: "emit",
      operation: "emit",
      requestTag: "OK",
      outcomeStatus: "ok",
      outcomeTag: "ACK",
      latencyMs: 14,
    },
    {
      traceId: "tr-002",
      entityId,
      portId: "queue:erp_export",
      category: "emit",
      operation: "emit",
      requestTag: "OK",
      outcomeStatus: "ok",
      outcomeTag: "ACK",
      latencyMs: 19,
    },
    {
      traceId: "tr-003",
      entityId,
      portId: "queue:erp_export",
      category: "emit",
      operation: "emit",
      requestTag: "OK",
      outcomeStatus: "ok",
      outcomeTag: "ACK",
      latencyMs: 22,
    },
  ];

  const skeleton0 = bootstrapObservedSkeleton(state0Spans);

  const state0: SerializedFormalState = {
    version: "State_0",
    types: { InspectionInput: inputTypeState0, InspectionResult: outputType },
    ports: { "queue:erp_export": erpPort },
    entities: {
      [entityId]: {
        id: entityId,
        status: "observed",
        inType: inputTypeState0,
        outType: outputType,
        allowedPorts: ["queue:erp_export"],
        procName: "routeInspection",
        portBindings,
        variantField: "tag",
        programByVariant: {
          OK: {
            steps: [
              {
                portId: "queue:erp_export",
                operation: "emit",
                multiplicity: "once",
                payloadFromInput: true,
              },
            ],
            returnValue: vVariant("EXPORTED", vUnit()),
          },
        },
      },
    },
    handlerRules,
    observedProfiles: skeleton0.profiles,
  };

  const state1: SerializedFormalState = {
    version: "State_1",
    types: { InspectionInput: inputTypeState1, InspectionResult: outputType },
    ports: {
      "queue:erp_export": erpPort,
      "db:quality_events": qualityEventsPort,
      "plc:reject_diverter": rejectDiverterPort,
    },
    entities: {
      [entityId]: {
        id: entityId,
        status: "designed",
        inType: inputTypeState1,
        outType: outputType,
        allowedPorts: ["queue:erp_export", "db:quality_events", "plc:reject_diverter"],
        procName: "routeInspection",
        portBindings,
        variantField: "tag",
        programByVariant: {
          OK: {
            steps: [
              {
                portId: "queue:erp_export",
                operation: "emit",
                multiplicity: "once",
                payloadFromInput: true,
              },
            ],
            returnValue: vVariant("EXPORTED", vUnit()),
          },
          REJECTED: {
            steps: [
              {
                portId: "db:quality_events",
                operation: "insert",
                multiplicity: "once",
                payloadFromInput: true,
              },
              {
                portId: "plc:reject_diverter",
                operation: "push",
                multiplicity: "once",
                payloadFromInput: true,
              },
            ],
            returnValue: vVariant("DIVERTED", vUnit()),
          },
        },
      },
    },
    handlerRules,
    observedProfiles: skeleton0.profiles,
  };

  const scenarios: readonly VerificationScenario[] = [
    {
      id: "sc-ok-inv0",
      entityId,
      input: vVariant("OK", vRec({ partId: vStr("PART-100") })),
    },
    {
      id: "sc-rejected-delta",
      entityId,
      input: vVariant("REJECTED", vRec({ partId: vStr("PART-404") })),
    },
  ];

  const mat0 = materializeFormalState(state0);
  const mat1 = materializeFormalState(state1);
  if (mat0.tag === "Err" || mat1.tag === "Err") {
    throw new Error("Built-in demo bundle failed to materialize formal states.");
  }
  const deltaRes = computeStateDelta(mat0.value, mat1.value, scenarios);
  if (deltaRes.tag === "Err") {
    throw new Error(`Built-in demo bundle delta failed: ${JSON.stringify(deltaRes.error)}`);
  }

  const candidates = {
    clean: {
      id: "clean",
      label: "Clean Conformant",
      expectedCategory: "pass" as const,
      source: `export async function routeInspection(input: { tag: "OK" | "REJECTED"; partId: string }, deps: Record<string, Record<string, (p: { partId: string }) => Promise<unknown>>>) {
  if (input.tag === "OK") {
    await deps.erpExport.emit({ partId: input.partId });
    return { tag: "EXPORTED" };
  }
  if (input.tag === "REJECTED") {
    await deps.qualityEvents.insert({ partId: input.partId });
    await deps.rejectDiverter.push({ partId: input.partId });
    return { tag: "DIVERTED" };
  }
  throw new Error("UNKNOWN_TAG");
}
`,
    },
    leakyErp: {
      id: "leakyErp",
      label: "Leaky ERP Emit",
      expectedCategory: "delta_mismatch" as const,
      source: `export async function routeInspection(input: { tag: "OK" | "REJECTED"; partId: string }, deps: Record<string, Record<string, (p: { partId: string }) => Promise<unknown>>>) {
  if (input.tag === "OK") {
    await deps.erpExport.emit({ partId: input.partId });
    return { tag: "EXPORTED" };
  }
  if (input.tag === "REJECTED") {
    await deps.qualityEvents.insert({ partId: input.partId });
    await deps.rejectDiverter.push({ partId: input.partId });
    await deps.erpExport.emit({ partId: input.partId });
    return { tag: "DIVERTED" };
  }
  throw new Error("UNKNOWN_TAG");
}
`,
    },
    nPlusOneLoop: {
      id: "nPlusOneLoop",
      label: "N+1 Loop Diverter",
      expectedCategory: "delta_mismatch" as const,
      source: `export async function routeInspection(input: { tag: "OK" | "REJECTED"; partId: string }, deps: Record<string, Record<string, (p: { partId: string }) => Promise<unknown>>>) {
  if (input.tag === "OK") {
    await deps.erpExport.emit({ partId: input.partId });
    return { tag: "EXPORTED" };
  }
  if (input.tag === "REJECTED") {
    await deps.qualityEvents.insert({ partId: input.partId });
    for (let i = 0; i < 3; i++) {
      await deps.rejectDiverter.push({ partId: input.partId });
    }
    return { tag: "DIVERTED" };
  }
  throw new Error("UNKNOWN_TAG");
}
`,
    },
    brokenOkInvariant: {
      id: "brokenOkInvariant",
      label: "Broken OK Invariant",
      expectedCategory: "invariant_regression" as const,
      source: `export async function routeInspection(input: { tag: "OK" | "REJECTED"; partId: string }, deps: Record<string, Record<string, (p: { partId: string }) => Promise<unknown>>>) {
  if (input.tag === "OK") {
    return { tag: "EXPORTED" };
  }
  if (input.tag === "REJECTED") {
    await deps.qualityEvents.insert({ partId: input.partId });
    await deps.rejectDiverter.push({ partId: input.partId });
    return { tag: "DIVERTED" };
  }
  throw new Error("UNKNOWN_TAG");
}
`,
    },
    unauthorizedPort: {
      id: "unauthorizedPort",
      label: "Unauthorized Legacy Port",
      expectedCategory: "runtime_violation" as const,
      source: `export async function routeInspection(input: { tag: "OK" | "REJECTED"; partId: string }, deps: Record<string, Record<string, (p: { partId: string }) => Promise<unknown>>>) {
  if (input.tag === "OK") {
    await deps.erpExport.emit({ partId: input.partId });
    return { tag: "EXPORTED" };
  }
  if (input.tag === "REJECTED") {
    await deps.legacyErp.write({ partId: input.partId });
    await deps.qualityEvents.insert({ partId: input.partId });
    await deps.rejectDiverter.push({ partId: input.partId });
    return { tag: "DIVERTED" };
  }
  throw new Error("UNKNOWN_TAG");
}
`,
    },
  };

  const driftSpans: readonly TelemetrySpan[] = [
    {
      traceId: "tr-live-901",
      entityId,
      portId: "db:legacy_erp",
      category: "db_write",
      operation: "write",
      requestTag: "REJECTED",
      outcomeStatus: "ok",
      outcomeTag: "WRITTEN",
      latencyMs: 85,
    },
    {
      traceId: "tr-live-902",
      entityId,
      portId: "queue:erp_export",
      category: "emit",
      operation: "emit",
      requestTag: "OK",
      outcomeStatus: "fault",
      outcomeTag: "QUOTA_EXCEEDED",
      latencyMs: 310,
    },
  ];

  return {
    title: "Industrial Quality Inspection & PLC Reject Routing",
    entityId,
    filePath,
    state0Spans,
    state0,
    state1,
    scenarios,
    delta: deltaRes.value,
    candidates,
    driftSpans,
  };
}
