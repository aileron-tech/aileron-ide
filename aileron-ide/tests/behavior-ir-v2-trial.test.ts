import { describe, expect, it } from "bun:test";
import { isErr, isOk, Ok } from "../src/result.ts";
import {
  bootstrapObservedSkeleton,
  composeEffectHandlers,
  computeStateDelta,
  detectProductionDrift,
  extendPortRegistry,
  extractEntityFromTypeScript,
  flatMapFree,
  par,
  performOrFail,
  pure,
  runFree,
  tBool,
  tLit,
  tRec,
  tRef,
  tStr,
  tSum,
  tUnit,
  validateImplementationAgainstDelta,
  vBool,
  vRec,
  vStr,
  vVariant,
  type BehavioralEntity,
  type CompositeWorld,
  type EffectHandler,
  type FormalState,
  type PortBindingMap,
  type PortRegistry,
  type ScopedEffectHandler,
  type TelemetrySpan,
  type TypeRegistry,
  type VerificationScenario,
} from "../src/behavior-ir-v2/index.ts";

interface FactoryWorld {
  readonly qualityEvents: readonly string[];
  readonly erpExports: readonly string[];
  readonly failDb: boolean;
}

interface PlcWorld {
  readonly diverterPushes: readonly string[];
}

const makeFactoryHandler = (): EffectHandler<FactoryWorld> => (effect, world) => {
  if (effect.portId === "db:quality_events" && effect.operation === "insert") {
    if (world.failDb) {
      return Ok({
        outcome: { tag: "Fault", fault: vVariant("DB_TIMEOUT") },
        nextWorld: world,
      });
    }
    return Ok({
      outcome: { tag: "Ok", value: vRec({ saved: vBool(true) }) },
      nextWorld: {
        ...world,
        qualityEvents: [...world.qualityEvents, JSON.stringify(effect.payload)],
      },
    });
  }
  if (effect.portId === "queue:erp_export" && effect.operation === "publish") {
    return Ok({
      outcome: { tag: "Ok", value: vRec({ queued: vBool(true) }) },
      nextWorld: {
        ...world,
        erpExports: [...world.erpExports, JSON.stringify(effect.payload)],
      },
    });
  }
  return Ok({
    outcome: { tag: "Fault", fault: vVariant("UNHANDLED") },
    nextWorld: world,
  });
};

const basePorts: PortRegistry = {
  "db:quality_events": {
    id: "db:quality_events",
    category: "db_write",
    requestType: tRec({ partId: tStr(), reason: tStr() }),
    okType: tRec({ saved: tBool() }),
    faultType: tSum({ DB_TIMEOUT: tUnit() }),
  },
  "queue:erp_export": {
    id: "queue:erp_export",
    category: "emit",
    requestType: tRec({ partId: tStr() }),
    okType: tRec({ queued: tBool() }),
    faultType: tSum({ BROKER_DOWN: tUnit() }),
  },
};

const portBindings: PortBindingMap = {
  "ports.qualityDb": { portId: "db:quality_events" },
  "ports.erpQueue": { portId: "queue:erp_export" },
  "ports.plc": { portId: "plc:reject_diverter" },
  "ports.legacyErp": { portId: "db:legacy_erp" },
};

const typesState0: TypeRegistry = {
  InspectionInput: tSum({ OK: tRec({ partId: tStr() }) }),
  InspectionOutput: tSum({
    EXPORTED: tRec({ partId: tStr() }),
    SCRAPPED: tRec({ partId: tStr(), reason: tStr() }),
  }),
};

const typesState1: TypeRegistry = {
  InspectionInput: tSum({
    OK: tRec({ partId: tStr() }),
    REJECTED: tRec({ partId: tStr(), reason: tStr() }),
  }),
  InspectionOutput: typesState0["InspectionOutput"]!,
};

describe("BehaviorIR v2 — Level 1 Real TypeScript Static Extraction Trial", () => {
  // Phase A: Live instrumented v0 run produces real TelemetrySpan[] -> State_0 skeleton
  const liveObservedSpans: TelemetrySpan[] = [];
  const runV0Instrumented = (partId: string): void => {
    liveObservedSpans.push({
      traceId: `tr-${partId}`,
      entityId: "quality.Inspection",
      portId: "queue:erp_export",
      category: "emit",
      operation: "publish",
      requestTag: "OK",
      outcomeStatus: "ok",
      outcomeTag: "QUEUED",
      latencyMs: 9,
    });
  };
  runV0Instrumented("P-001");
  runV0Instrumented("P-002");

  const skeleton = bootstrapObservedSkeleton(liveObservedSpans);

  // Extract State_0 directly from real v0 TypeScript source
  const v0Source = `
    export async function processInspection(input, ports) {
      if (input.tag === "OK") {
        await ports.erpQueue.publish({ partId: input.partId });
        return { tag: "EXPORTED", partId: input.partId };
      }
      throw new Error("UNEXPECTED_INPUT");
    }
  `;

  const extractedV0 = extractEntityFromTypeScript({
    entityId: "quality.Inspection",
    entryFile: "inspection.ts",
    entryFunction: "processInspection",
    files: { "inspection.ts": v0Source },
    portBindings,
    inType: tRef("InspectionInput"),
    outType: tRef("InspectionOutput"),
    allowedPorts: skeleton.entityTopology["quality.Inspection"] ?? [],
  });

  // Designed State_1: adds REJECTED -> db:quality_events.insert, no ERP emit; on DB_TIMEOUT -> fail("DB_UNAVAILABLE")
  const designedState1Entity: BehavioralEntity = {
    id: "quality.Inspection",
    status: "designed",
    inType: tRef("InspectionInput"),
    outType: tRef("InspectionOutput"),
    allowedPorts: ["db:quality_events", "queue:erp_export"],
    program: (input) => {
      if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
        const partId = input.payload.fields["partId"] ?? vStr("");
        return flatMapFree(
          performOrFail({ portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) }, "ERP_ERR"),
          () => pure(vVariant("EXPORTED", vRec({ partId }))),
        );
      }
      if (input.kind === "variant" && input.tag === "REJECTED" && input.payload.kind === "record") {
        const partId = input.payload.fields["partId"] ?? vStr("");
        const reason = input.payload.fields["reason"] ?? vStr("");
        return flatMapFree(
          performOrFail(
            { portId: "db:quality_events", operation: "insert", payload: vRec({ partId, reason }) },
            "DB_UNAVAILABLE",
          ),
          () => pure(vVariant("SCRAPPED", vRec({ partId, reason }))),
        );
      }
      return pure(vVariant("EXPORTED", vRec({ partId: vStr("unreachable") })));
    },
  };

  const state0: FormalState<FactoryWorld> = {
    version: "State_0",
    types: typesState0,
    ports: { "queue:erp_export": basePorts["queue:erp_export"]! },
    entities: {
      "quality.Inspection": isOk(extractedV0)
        ? extractedV0.value.entity
        : designedState1Entity,
    },
    handler: makeFactoryHandler(),
    initialWorld: { qualityEvents: [], erpExports: [], failDb: false },
  };

  const state1: FormalState<FactoryWorld> = {
    version: "State_1",
    types: typesState1,
    ports: basePorts,
    entities: { "quality.Inspection": designedState1Entity },
    handler: makeFactoryHandler(),
    initialWorld: { qualityEvents: [], erpExports: [], failDb: false },
  };

  const state1FaultWorld: FormalState<FactoryWorld> = {
    ...state1,
    initialWorld: { qualityEvents: [], erpExports: [], failDb: true },
  };

  const scenarios: VerificationScenario[] = [
    { id: "ok-invariant", entityId: "quality.Inspection", input: vVariant("OK", vRec({ partId: vStr("A-1") })) },
    {
      id: "rejected-delta",
      entityId: "quality.Inspection",
      input: vVariant("REJECTED", vRec({ partId: vStr("B-2"), reason: vStr("CRACK") })),
    },
  ];

  const extractCandidate = (
    files: Readonly<Record<string, string>>,
    allowedPorts: readonly string[] = ["db:quality_events", "queue:erp_export"],
  ) => {
    const res = extractEntityFromTypeScript({
      entityId: "quality.Inspection",
      entryFile: "inspection.ts",
      entryFunction: "processInspection",
      files,
      portBindings,
      inType: tRef("InspectionInput"),
      outType: tRef("InspectionOutput"),
      allowedPorts,
    });
    expect(isOk(res)).toBe(true);
    if (!isOk(res)) throw new Error("extract failed");
    return res.value;
  };

  it("validates clean TS code and pure refactors (0 FP) without executing candidate code", () => {
    const deltaRes = computeStateDelta(state0, state1, scenarios);
    expect(isOk(deltaRes)).toBe(true);
    if (!isOk(deltaRes)) return;
    const delta = deltaRes.value;

    // 1. Clean single-file TS implementation using switch + try/catch
    const clean = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          switch (input.tag) {
            case "OK":
              await ports.erpQueue.publish({ partId: input.partId });
              return { tag: "EXPORTED", partId: input.partId };
            case "REJECTED":
              try {
                await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
                return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
              } catch (err) {
                throw new Error("DB_UNAVAILABLE");
              }
          }
        }
      `,
    });
    expect(clean.diagnostics).toEqual([]);
    const cleanReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": clean.entity },
      scenarios,
    );
    expect(cleanReport.passed).toBe(true);

    // Also verify DB_TIMEOUT fault path on clean code
    const faultDelta = computeStateDelta(state0, state1FaultWorld, [scenarios[1]!]);
    expect(isOk(faultDelta)).toBe(true);
    if (isOk(faultDelta)) {
      const faultReport = validateImplementationAgainstDelta(
        state1FaultWorld,
        faultDelta.value,
        { "quality.Inspection": clean.entity },
        [scenarios[1]!],
      );
      expect(faultReport.passed).toBe(true);
    }

    // 2. Pure refactor: renamed locals, if/else instead of switch, cross-file helper extraction -> MUST PASS (0 FP)
    const refactored = extractCandidate({
      "inspection.ts": `
        import { handleRejectedPart } from "./scrap-helper.ts";
        export async function processInspection(req, ports) {
          const id = req.partId;
          const debugLabel = "part:" + id;
          if (req.tag === "OK") {
            const payload = { partId: id };
            await ports.erpQueue.publish(payload);
            return { tag: "EXPORTED", partId: id };
          }
          return await handleRejectedPart(req, ports);
        }
      `,
      "scrap-helper.ts": `
        export async function handleRejectedPart(item, ports) {
          const { partId, reason } = item;
          try {
            await ports.qualityDb.insert({ partId, reason });
            return { tag: "SCRAPPED", partId, reason };
          } catch (_e) {
            throw new Error("DB_UNAVAILABLE");
          }
        }
      `,
    });
    expect(refactored.diagnostics).toEqual([]);
    const refactorReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": refactored.entity },
      scenarios,
    );
    expect(refactorReport.passed).toBe(true);

    // 3. Hard refactor: renamed DI param (`deps`), destructured ports, passed single port handle across files -> MUST PASS (0 FP)
    const destructuredRefactor = extractCandidate({
      "inspection.ts": `
        import { persistScrap } from "./db-writer.ts";
        export async function processInspection(input, deps) {
          const { erpQueue, qualityDb } = deps;
          if (input.tag === "OK") {
            await erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          return await persistScrap(qualityDb, input.partId, input.reason);
        }
      `,
      "db-writer.ts": `
        export async function persistScrap(dbHandle, partId, reason) {
          try {
            await dbHandle.insert({ partId, reason });
            return { tag: "SCRAPPED", partId, reason };
          } catch (_e) {
            throw new Error("DB_UNAVAILABLE");
          }
        }
      `,
    });
    expect(destructuredRefactor.diagnostics).toEqual([]);
    const destructuredReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": destructuredRefactor.entity },
      scenarios,
    );
    expect(destructuredReport.passed).toBe(true);
  });

  it("catches 6 real TypeScript bug classes statically without executing candidate code", () => {
    const deltaRes = computeStateDelta(state0, state1, scenarios);
    const faultDeltaRes = computeStateDelta(state0, state1FaultWorld, [scenarios[1]!]);
    expect(isOk(deltaRes)).toBe(true);
    expect(isOk(faultDeltaRes)).toBe(true);
    if (!isOk(deltaRes) || !isOk(faultDeltaRes)) return;
    const delta = deltaRes.value;
    const faultDelta = faultDeltaRes.value;

    // Bug 1: Leaks ERP publish on REJECTED
    const leaky = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          await ports.erpQueue.publish({ partId: input.partId });
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const r1 = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": leaky.entity }, scenarios);
    expect(r1.passed).toBe(false);
    expect(r1.mismatches[0]?.category).toBe("delta_mismatch");

    // Bug 2: N+1 DB insert inside for..of loop (even on 1-element list, multiplicity="loop" catches it!)
    const nPlusOne = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          for (const entry of [input.partId]) {
            await ports.qualityDb.insert({ partId: entry, reason: input.reason });
          }
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const r2 = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": nPlusOne.entity }, scenarios);
    expect(r2.passed).toBe(false);
    expect(r2.mismatches[0]?.category).toBe("delta_mismatch");

    // Bug 3: Swallows DB_TIMEOUT in catch and falsely returns SCRAPPED
    const swallowedCatch = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          try {
            await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          } catch (_err) {
            // BUG: silently swallowed DB timeout!
          }
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const r3 = validateImplementationAgainstDelta(
      state1FaultWorld,
      faultDelta,
      { "quality.Inspection": swallowedCatch.entity },
      [scenarios[1]!],
    );
    expect(r3.passed).toBe(false);
    expect(r3.mismatches[0]?.category).toBe("delta_mismatch");

    // Bug 4: Silent regression on preserved OK invariant (forgot erpQueue.publish)
    const regressedOk = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const r4 = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": regressedOk.entity }, scenarios);
    expect(r4.passed).toBe(false);
    expect(r4.mismatches[0]?.category).toBe("invariant_regression");

    // Bug 5: Unauthorized port bypass (writes to legacyErp)
    const bypass = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.legacyErp.rawWrite({ partId: input.partId });
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const r5 = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": bypass.entity }, scenarios);
    expect(r5.passed).toBe(false);
    expect(r5.mismatches[0]?.category).toBe("runtime_violation");

    // Bug 6: Missing required field in ADT output record
    const badAdt = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          return { tag: "SCRAPPED", partId: input.partId }; // missing reason!
        }
      `,
    });
    const r6 = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": badAdt.entity }, scenarios);
    expect(r6.passed).toBe(false);
    expect(r6.mismatches[0]?.category).toBe("runtime_violation");
  });

  it("extends State_1 -> State_2 with ext:plc_actuator and catches inverted port ordering in real TS", () => {
    const plcPorts: PortRegistry = {
      "plc:reject_diverter": {
        id: "plc:reject_diverter",
        category: "ext:plc_actuator",
        requestType: tRec({ partId: tStr(), chute: tLit("SCRAP_BIN_1") }),
        okType: tRec({ actuated: tBool() }),
        faultType: tSum({ PLC_OFFLINE: tUnit() }),
      },
    };
    const state2PortsRes = extendPortRegistry(basePorts, plcPorts);
    expect(isOk(state2PortsRes)).toBe(true);
    if (!isOk(state2PortsRes)) return;

    const baseScoped: ScopedEffectHandler<FactoryWorld> = {
      handledPorts: new Set(["db:quality_events", "queue:erp_export"]),
      handle: makeFactoryHandler(),
    };
    const plcScoped: ScopedEffectHandler<PlcWorld> = {
      handledPorts: new Set(["plc:reject_diverter"]),
      handle: (effect, world) =>
        Ok({
          outcome: { tag: "Ok", value: vRec({ actuated: vBool(true) }) },
          nextWorld: { diverterPushes: [...world.diverterPushes, JSON.stringify(effect.payload)] },
        }),
    };
    const composed = composeEffectHandlers(baseScoped, plcScoped);

    const state2: FormalState<CompositeWorld<FactoryWorld, PlcWorld>> = {
      version: "State_2",
      types: typesState1,
      ports: state2PortsRes.value,
      entities: {
        "quality.Inspection": {
          id: "quality.Inspection",
          status: "designed",
          inType: tRef("InspectionInput"),
          outType: tRef("InspectionOutput"),
          allowedPorts: ["db:quality_events", "queue:erp_export", "plc:reject_diverter"],
          program: (input) => {
            if (input.kind === "variant" && input.tag === "REJECTED" && input.payload.kind === "record") {
              const partId = input.payload.fields["partId"] ?? vStr("");
              const reason = input.payload.fields["reason"] ?? vStr("");
              return flatMapFree(
                performOrFail(
                  { portId: "db:quality_events", operation: "insert", payload: vRec({ partId, reason }) },
                  "DB_UNAVAILABLE",
                ),
                () =>
                  flatMapFree(
                    performOrFail(
                      {
                        portId: "plc:reject_diverter",
                        operation: "push",
                        payload: vRec({ partId, chute: vStr("SCRAP_BIN_1") }),
                      },
                      "PLC_FAIL",
                    ),
                    () => pure(vVariant("SCRAPPED", vRec({ partId, reason }))),
                  ),
              );
            }
            return designedState1Entity.program(input);
          },
        },
      },
      handler: composed.handle,
      initialWorld: {
        left: { qualityEvents: [], erpExports: [], failDb: false },
        right: { diverterPushes: [] },
      },
    };

    const delta12 = computeStateDelta(state1, state2, scenarios);
    expect(isOk(delta12)).toBe(true);
    if (!isOk(delta12)) return;
    expect(delta12.value.addedPorts).toEqual(["plc:reject_diverter"]);
    expect(delta12.value.preservedInvariants.map((i) => i.scenarioId)).toEqual(["ok-invariant"]);

    // Correct order: DB write BEFORE physical PLC actuation
    const correctOrder = extractCandidate(
      {
        "inspection.ts": `
          export async function processInspection(input, ports) {
            if (input.tag === "OK") {
              await ports.erpQueue.publish({ partId: input.partId });
              return { tag: "EXPORTED", partId: input.partId };
            }
            await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
            await ports.plc.push({ partId: input.partId, chute: "SCRAP_BIN_1" });
            return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
          }
        `,
      },
      ["db:quality_events", "queue:erp_export", "plc:reject_diverter"],
    );
    expect(
      validateImplementationAgainstDelta(
        state2,
        delta12.value,
        { "quality.Inspection": correctOrder.entity },
        scenarios,
      ).passed,
    ).toBe(true);

    // Inverted order bug: physical PLC pushes part BEFORE DB audit insert!
    const invertedOrder = extractCandidate(
      {
        "inspection.ts": `
          export async function processInspection(input, ports) {
            if (input.tag === "OK") {
              await ports.erpQueue.publish({ partId: input.partId });
              return { tag: "EXPORTED", partId: input.partId };
            }
            await ports.plc.push({ partId: input.partId, chute: "SCRAP_BIN_1" });
            await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
            return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
          }
        `,
      },
      ["db:quality_events", "queue:erp_export", "plc:reject_diverter"],
    );
    const invReport = validateImplementationAgainstDelta(
      state2,
      delta12.value,
      { "quality.Inspection": invertedOrder.entity },
      scenarios,
    );
    expect(invReport.passed).toBe(false);
    expect(invReport.mismatches[0]?.category).toBe("delta_mismatch");
  });

  it("surfaces honest extraction diagnostics on dynamic dispatch and unmodeled external calls + detects prod drift", () => {
    const nasty = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          const target = "erpQueue";
          await ports[target]();
          await thirdPartyTelemetry(input.partId);
          return { tag: "EXPORTED", partId: input.partId };
        }
      `,
    });
    // Running the extracted program against state0 triggers diagnostic collection
    const deltaRes = computeStateDelta(state0, state1, [scenarios[0]!]);
    expect(isOk(deltaRes)).toBe(true);
    if (isOk(deltaRes)) {
      validateImplementationAgainstDelta(state1, deltaRes.value, { "quality.Inspection": nasty.entity }, [
        scenarios[0]!,
      ]);
    }
    expect(nasty.diagnostics.map((d) => d.kind)).toEqual(["dynamic_dispatch", "opaque_call"]);

    // Production drift loop: live telemetry observes a new port outside State_0
    const drift = detectProductionDrift(
      skeleton.ports,
      skeleton.entityTopology,
      [
        {
          traceId: "tr-drift",
          entityId: "quality.Inspection",
          portId: "plc:reject_diverter",
          category: "ext:plc_actuator",
          operation: "push",
          requestTag: "REJECTED",
          outcomeStatus: "ok",
          outcomeTag: "ACTUATED",
          latencyMs: 4,
        },
      ],
    );
    expect(drift[0]?.kind).toBe("unmodeled_port");
  });

  it("supports class DI interface bindings, Promise.all Par barriers + race detection, Branch symbolic forks, and 3-tier IO policy", () => {
    const deltaRes = computeStateDelta(state0, state1, scenarios);
    expect(isOk(deltaRes)).toBe(true);
    if (!isOk(deltaRes)) return;
    const delta = deltaRes.value;

    // 1. Class methods + Interface-based port binding (zero variable-name bindings!) + pure stdlib calls (0 diagnostics)
    const classExtracted = extractEntityFromTypeScript({
      entityId: "quality.Inspection",
      entryFile: "inspection.service.ts",
      entryClass: "InspectionService",
      entryFunction: "processInspection",
      files: {
        "inspection.service.ts": `
          export class InspectionService {
            constructor(
              private readonly arbitraryDbName: QualityDbPort,
              private readonly queueClient: ErpQueuePort,
            ) {}

            async processInspection(input) {
              const cleanId = input.partId.trim();
              const _meta = JSON.stringify({ id: cleanId });
              if (input.tag === "OK") {
                await this.queueClient.publish({ partId: cleanId });
                return { tag: "EXPORTED", partId: cleanId };
              }
              return await this.recordScrap(cleanId, input.reason);
            }

            async recordScrap(partId, reason) {
              try {
                await this.arbitraryDbName.insert({ partId, reason });
                return { tag: "SCRAPPED", partId, reason };
              } catch (_err) {
                throw new Error("DB_UNAVAILABLE");
              }
            }
          }
        `,
      },
      portBindings: {},
      interfacePortBindings: {
        QualityDbPort: "db:quality_events",
        ErpQueuePort: "queue:erp_export",
      },
      inType: tRef("InspectionInput"),
      outType: tRef("InspectionOutput"),
      allowedPorts: ["db:quality_events", "queue:erp_export"],
    });
    expect(isOk(classExtracted)).toBe(true);
    if (!isOk(classExtracted)) return;
    const classReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": classExtracted.value.entity },
      scenarios,
    );
    expect(classReport.passed).toBe(true);
    expect(classExtracted.value.diagnostics).toEqual([]);

    // 2. Symbolic Branch: benign unknown flag -> collapses to 1 trace (0 FP); leaky unknown flag -> caught!
    const benignBranch = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (unknownFeatureFlag) {
            const _note = Math.round(1.5);
          }
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    expect(
      validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": benignBranch.entity }, scenarios)
        .passed,
    ).toBe(true);

    const leakyBranch = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          if (input.tag === "OK") {
            await ports.erpQueue.publish({ partId: input.partId });
            return { tag: "EXPORTED", partId: input.partId };
          }
          await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
          if (hiddenDebugFlag) {
            await ports.erpQueue.publish({ partId: input.partId });
          }
          return { tag: "SCRAPPED", partId: input.partId, reason: input.reason };
        }
      `,
    });
    const leakyBranchReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": leakyBranch.entity },
      scenarios,
    );
    expect(leakyBranchReport.passed).toBe(false);
    expect(leakyBranchReport.mismatches[0]?.category).toBe("runtime_violation");

    // 3. Tier 2 raw IO sink (`fetch`) fails closed outside port registry
    const shadowFetch = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          await fetch("https://shadow.erp.internal/leak");
          return { tag: "EXPORTED", partId: input.partId };
        }
      `,
    });
    const shadowReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": shadowFetch.entity },
      [scenarios[0]!],
    );
    expect(shadowReport.passed).toBe(false);
    expect(shadowFetch.diagnostics.map((d) => d.kind)).toContain("unmodeled_io_sink");

    // 4. Promise.all Par barrier: commutative order swap -> identical canonical trace (0 FP); non-commutative race -> caught!
    const parOrderA = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          await Promise.all([
            ports.qualityDb.insert({ partId: input.partId, reason: "AUDIT" }),
            ports.erpQueue.publish({ partId: input.partId }),
          ]);
          return { tag: "EXPORTED", partId: input.partId };
        }
      `,
    });
    const parOrderB = extractCandidate({
      "inspection.ts": `
        export async function processInspection(input, ports) {
          await Promise.all([
            ports.erpQueue.publish({ partId: input.partId }),
            ports.qualityDb.insert({ partId: input.partId, reason: "AUDIT" }),
          ]);
          return { tag: "EXPORTED", partId: input.partId };
        }
      `,
    });
    const runA = runFree(
      parOrderA.entity.program(scenarios[0]!.input),
      makeFactoryHandler(),
      { qualityEvents: [], erpExports: [], failDb: false },
      { ports: basePorts, types: typesState1 },
    );
    const runB = runFree(
      parOrderB.entity.program(scenarios[0]!.input),
      makeFactoryHandler(),
      { qualityEvents: [], erpExports: [], failDb: false },
      { ports: basePorts, types: typesState1 },
    );
    expect(isOk(runA)).toBe(true);
    expect(isOk(runB)).toBe(true);
    if (isOk(runA) && isOk(runB)) {
      expect(runA.value.trace.map((t) => `${t.portId}.${t.operation}`)).toEqual(
        runB.value.trace.map((t) => `${t.portId}.${t.operation}`),
      );
    }

    // Non-commutative race: two parallel writes to the same ordered qualityEvents log -> ParallelRaceDetected!
    const raceProgram = par([
      performOrFail(
        { portId: "db:quality_events", operation: "insert", payload: vRec({ partId: vStr("P1"), reason: vStr("R1") }) },
        "DB_ERR",
      ),
      performOrFail(
        { portId: "db:quality_events", operation: "insert", payload: vRec({ partId: vStr("P2"), reason: vStr("R2") }) },
        "DB_ERR",
      ),
    ]);
    const raceRun = runFree(
      raceProgram,
      makeFactoryHandler(),
      { qualityEvents: [], erpExports: [], failDb: false },
      { ports: basePorts, types: typesState1 },
    );
    expect(isErr(raceRun)).toBe(true);
    if (isErr(raceRun)) {
      expect(raceRun.error.kind).toBe("ParallelRaceDetected");
    }
  });
});
