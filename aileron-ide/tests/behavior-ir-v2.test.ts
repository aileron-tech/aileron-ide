import { describe, expect, it } from "bun:test";
import { isErr, isOk, Ok } from "../src/result.ts";
import {
  bootstrapObservedSkeleton,
  composeEffectHandlers,
  composeKleisli,
  computeStateDelta,
  detectProductionDrift,
  diffTypeRegistries,
  extendPortRegistry,
  extendTypeRegistry,
  flatMapFree,
  perform,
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
  validateValue,
  vBool,
  vRec,
  vStr,
  vUnit,
  vVariant,
  type BehavioralEntity,
  type CompositeWorld,
  type EffectHandler,
  type FormalState,
  type IRValue,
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

const initialWorld: FactoryWorld = {
  qualityEvents: [],
  erpExports: [],
  failDb: false,
};

const factoryHandler: EffectHandler<FactoryWorld> = (effect, world) => {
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

describe("BehaviorIR v2 — Free Monad Laws & ADT Algebra", () => {
  it("satisfies Free Monad associativity and Kleisli composition", () => {
    const f = (x: IRValue) =>
      flatMapFree(
        performOrFail(
          { portId: "db:quality_events", operation: "insert", payload: vRec({ partId: x, reason: vStr("LOG") }) },
          "DB_ERR",
        ),
        () => pure(x),
      );
    const g = (x: IRValue) =>
      flatMapFree(
        performOrFail({ portId: "queue:erp_export", operation: "publish", payload: vRec({ partId: x }) }, "Q_ERR"),
        () => pure(vRec({ exported: vBool(true), partId: x })),
      );

    const composed = composeKleisli(f, g);
    const leftAssoc = flatMapFree(flatMapFree(pure(vStr("P-1")), f), g);
    const rightAssoc = flatMapFree(pure(vStr("P-1")), composed);

    const r1 = runFree(leftAssoc, factoryHandler, initialWorld, { ports: basePorts });
    const r2 = runFree(rightAssoc, factoryHandler, initialWorld, { ports: basePorts });
    expect(isOk(r1)).toBe(true);
    expect(isOk(r2)).toBe(true);
    if (isOk(r1) && isOk(r2)) {
      expect(r1.value.outcome).toEqual(r2.value.outcome);
      expect(r1.value.trace).toEqual(r2.value.trace);
      expect(r1.value.finalWorld).toEqual(r2.value.finalWorld);
    }
  });

  it("validates strict ADT sums and computes Delta-Sigma type changes", () => {
    const prevTypes: TypeRegistry = {
      InspectionInput: tSum({ OK: tRec({ partId: tStr() }) }),
    };
    const nextTypes: TypeRegistry = {
      InspectionInput: tSum({
        OK: tRec({ partId: tStr() }),
        REJECTED: tRec({ partId: tStr(), reason: tStr() }),
      }),
    };

    const badInPrev = validateValue(
      vVariant("REJECTED", vRec({ partId: vStr("P-2"), reason: vStr("CRACK") })),
      tRef("InspectionInput"),
      prevTypes,
    );
    expect(isErr(badInPrev)).toBe(true);

    const okInNext = validateValue(
      vVariant("REJECTED", vRec({ partId: vStr("P-2"), reason: vStr("CRACK") })),
      tRef("InspectionInput"),
      nextTypes,
    );
    expect(isOk(okInNext)).toBe(true);

    const changes = diffTypeRegistries(prevTypes, nextTypes);
    expect(changes).toEqual([
      { typeName: "InspectionInput", kind: "variant_added", detail: "REJECTED" },
    ]);
  });
});

describe("BehaviorIR v2 — Telemetry Bootstrap (State_0) & Godel Drift", () => {
  it("reconstructs observed ports and detects unmodeled production drift", () => {
    const spans: TelemetrySpan[] = [
      {
        traceId: "t1",
        entityId: "quality.Inspection",
        portId: "queue:erp_export",
        category: "emit",
        operation: "publish",
        requestTag: "PART_OK",
        outcomeStatus: "ok",
        outcomeTag: "QUEUED",
        latencyMs: 12,
      },
      {
        traceId: "t2",
        entityId: "quality.Inspection",
        portId: "queue:erp_export",
        category: "emit",
        operation: "publish",
        requestTag: "PART_OK",
        outcomeStatus: "fault",
        outcomeTag: "BROKER_429",
        latencyMs: 45,
      },
    ];

    const skeleton = bootstrapObservedSkeleton(spans);
    expect(skeleton.status).toBe("observed");
    expect(skeleton.entityTopology["quality.Inspection"]).toEqual(["queue:erp_export"]);
    expect(skeleton.profiles["queue:erp_export"]?.faultRate).toBe(0.5);

    const drift = detectProductionDrift(
      skeleton.ports,
      skeleton.entityTopology,
      [
        {
          traceId: "t3",
          entityId: "quality.Inspection",
          portId: "db:legacy_erp",
          category: "db_write",
          operation: "raw_insert",
          requestTag: "BYPASS",
          outcomeStatus: "ok",
          outcomeTag: "OK",
          latencyMs: 8,
        },
        {
          traceId: "t4",
          entityId: "quality.Inspection",
          portId: "queue:erp_export",
          category: "emit",
          operation: "publish",
          requestTag: "PART_OK",
          outcomeStatus: "fault",
          outcomeTag: "QUOTA_EXCEEDED",
          latencyMs: 90,
        },
      ],
    );
    expect(drift.map((d) => d.kind)).toEqual(["unmodeled_port", "unmodeled_outcome"]);
  });
});

describe("BehaviorIR v2 — Design State_{n+1}, Compute Delta, Validate Implementation", () => {
  const outType = tSum({
    EXPORTED: tRec({ partId: tStr() }),
    SCRAPPED: tRec({ partId: tStr(), reason: tStr() }),
  });

  const state0: FormalState<FactoryWorld> = {
    version: "State_0",
    types: {
      InspectionInput: tSum({ OK: tRec({ partId: tStr() }) }),
      InspectionOutput: outType,
    },
    ports: { "queue:erp_export": basePorts["queue:erp_export"]! },
    entities: {
      "quality.Inspection": {
        id: "quality.Inspection",
        status: "observed",
        inType: tRef("InspectionInput"),
        outType: tRef("InspectionOutput"),
        allowedPorts: ["queue:erp_export"],
        program: (input) => {
          if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
            const partId = input.payload.fields["partId"] ?? vStr("");
            return flatMapFree(
              performOrFail(
                { portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) },
                "EXPORT_FAIL",
              ),
              () => pure(vVariant("EXPORTED", vRec({ partId }))),
            );
          }
          return pure(vVariant("EXPORTED", vRec({ partId: vStr("unknown") })));
        },
      },
    },
    handler: factoryHandler,
    initialWorld,
  };

  // Design State_1: new requirement introduces REJECTED(partId, reason) -> writes db:quality_events, NEVER emits to ERP
  const state1: FormalState<FactoryWorld> = {
    version: "State_1",
    types: {
      InspectionInput: tSum({
        OK: tRec({ partId: tStr() }),
        REJECTED: tRec({ partId: tStr(), reason: tStr() }),
      }),
      InspectionOutput: outType,
    },
    ports: basePorts,
    entities: {
      "quality.Inspection": {
        id: "quality.Inspection",
        status: "designed",
        inType: tRef("InspectionInput"),
        outType: tRef("InspectionOutput"),
        allowedPorts: ["db:quality_events", "queue:erp_export"],
        program: (input) => {
          if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
            const partId = input.payload.fields["partId"] ?? vStr("");
            return flatMapFree(
              performOrFail(
                { portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) },
                "EXPORT_FAIL",
              ),
              () => pure(vVariant("EXPORTED", vRec({ partId }))),
            );
          }
          if (input.kind === "variant" && input.tag === "REJECTED" && input.payload.kind === "record") {
            const partId = input.payload.fields["partId"] ?? vStr("");
            const reason = input.payload.fields["reason"] ?? vStr("");
            return flatMapFree(
              performOrFail(
                { portId: "db:quality_events", operation: "insert", payload: vRec({ partId, reason }) },
                "DB_FAIL",
              ),
              () => pure(vVariant("SCRAPPED", vRec({ partId, reason }))),
            );
          }
          return pure(vVariant("EXPORTED", vRec({ partId: vStr("unreachable") })));
        },
      },
    },
    handler: factoryHandler,
    initialWorld,
  };

  const scenarios: VerificationScenario[] = [
    { id: "sc-ok", entityId: "quality.Inspection", input: vVariant("OK", vRec({ partId: vStr("A-100") })) },
    {
      id: "sc-rejected",
      entityId: "quality.Inspection",
      input: vVariant("REJECTED", vRec({ partId: vStr("B-200"), reason: vStr("CRACK") })),
    },
  ];

  it("computes exact Delta (1 delta, 1 preserved invariant) and validates clean vs buggy implementations", () => {
    const deltaRes = computeStateDelta(state0, state1, scenarios);
    expect(isOk(deltaRes)).toBe(true);
    if (!isOk(deltaRes)) return;
    const delta = deltaRes.value;

    expect(delta.addedPorts).toEqual(["db:quality_events"]);
    expect(delta.requiredTraceDeltas.map((d) => d.scenarioId)).toEqual(["sc-rejected"]);
    expect(delta.preservedInvariants.map((i) => i.scenarioId)).toEqual(["sc-ok"]);

    // 1. Clean implementation passes
    const cleanReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": state1.entities["quality.Inspection"]! },
      scenarios,
    );
    expect(cleanReport.passed).toBe(true);

    // 2. Buggy implementation: emits rejected part to ERP as well -> delta_mismatch
    const leakyImpl: BehavioralEntity = {
      ...state1.entities["quality.Inspection"]!,
      status: "extracted",
      program: (input) => {
        if (input.kind === "variant" && input.tag === "REJECTED" && input.payload.kind === "record") {
          const partId = input.payload.fields["partId"] ?? vStr("");
          const reason = input.payload.fields["reason"] ?? vStr("");
          return flatMapFree(
            performOrFail({ portId: "db:quality_events", operation: "insert", payload: vRec({ partId, reason }) }, "DB_FAIL"),
            () =>
              flatMapFree(
                performOrFail({ portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) }, "Q_FAIL"),
                () => pure(vVariant("SCRAPPED", vRec({ partId, reason }))),
              ),
          );
        }
        return state1.entities["quality.Inspection"]!.program(input);
      },
    };
    const leakyReport = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": leakyImpl }, scenarios);
    expect(leakyReport.passed).toBe(false);
    expect(leakyReport.mismatches[0]?.category).toBe("delta_mismatch");

    // 3. Buggy implementation: N+1 loop multiplicity on db:quality_events -> caught even with same Out!
    const nPlusOneImpl: BehavioralEntity = {
      ...state1.entities["quality.Inspection"]!,
      status: "extracted",
      program: (input) => {
        if (input.kind === "variant" && input.tag === "REJECTED" && input.payload.kind === "record") {
          const partId = input.payload.fields["partId"] ?? vStr("");
          const reason = input.payload.fields["reason"] ?? vStr("");
          return flatMapFree(
            perform({ portId: "db:quality_events", operation: "insert", payload: vRec({ partId, reason }) }, "loop"),
            () => pure(vVariant("SCRAPPED", vRec({ partId, reason }))),
          );
        }
        return state1.entities["quality.Inspection"]!.program(input);
      },
    };
    const loopReport = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": nPlusOneImpl }, scenarios);
    expect(loopReport.passed).toBe(false);
    expect(loopReport.mismatches[0]?.category).toBe("delta_mismatch");

    // 4. Buggy implementation: breaks preserved OK invariant -> caught as invariant_regression!
    const regressedOkImpl: BehavioralEntity = {
      ...state1.entities["quality.Inspection"]!,
      status: "extracted",
      program: (input) => {
        if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
          const partId = input.payload.fields["partId"] ?? vStr("");
          return pure(vVariant("EXPORTED", vRec({ partId }))); // forgot queue:erp_export!
        }
        return state1.entities["quality.Inspection"]!.program(input);
      },
    };
    const regReport = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": regressedOkImpl }, scenarios);
    expect(regReport.passed).toBe(false);
    expect(regReport.mismatches[0]?.category).toBe("invariant_regression");

    // 5. Buggy implementation: calls unauthorized port -> caught as runtime_violation!
    const bypassImpl: BehavioralEntity = {
      ...state1.entities["quality.Inspection"]!,
      status: "extracted",
      allowedPorts: ["db:quality_events"], // queue:erp_export not authorized for this entity
    };
    const bypassReport = validateImplementationAgainstDelta(state1, delta, { "quality.Inspection": bypassImpl }, scenarios);
    expect(bypassReport.passed).toBe(false);
    expect(bypassReport.mismatches[0]?.category).toBe("runtime_violation");
  });

  it("extends effect algebras and handlers incrementally without rewriting existing entities", () => {
    interface PlcWorld {
      readonly diverterCommands: readonly string[];
    }

    const plcPorts: PortRegistry = {
      "plc:reject_diverter": {
        id: "plc:reject_diverter",
        category: "ext:plc_actuator",
        requestType: tRec({ partId: tStr(), chute: tLit("SCRAP_BIN_1") }),
        okType: tRec({ actuated: tBool() }),
        faultType: tSum({ PLC_OFFLINE: tUnit() }),
      },
    };

    const extendedPorts = extendPortRegistry(basePorts, plcPorts);
    expect(isOk(extendedPorts)).toBe(true);
    if (!isOk(extendedPorts)) return;

    // Collision guard rejects accidental port overwrite
    const collision = extendPortRegistry(basePorts, { "queue:erp_export": basePorts["queue:erp_export"]! });
    expect(isErr(collision)).toBe(true);

    const extendedTypes = extendTypeRegistry(state1.types, {
      PlcCommandAck: tRec({ actuated: tBool() }),
    });
    expect(isOk(extendedTypes)).toBe(true);
    if (!isOk(extendedTypes)) return;

    const baseScoped: ScopedEffectHandler<FactoryWorld> = {
      handledPorts: new Set(["db:quality_events", "queue:erp_export"]),
      handle: factoryHandler,
    };
    const plcScoped: ScopedEffectHandler<PlcWorld> = {
      handledPorts: new Set(["plc:reject_diverter"]),
      handle: (effect, world) =>
        Ok({
          outcome: { tag: "Ok", value: vRec({ actuated: vBool(true) }) },
          nextWorld: {
            diverterCommands: [...world.diverterCommands, JSON.stringify(effect.payload)],
          },
        }),
    };

    const composedHandler = composeEffectHandlers(baseScoped, plcScoped);
    const composedWorld: CompositeWorld<FactoryWorld, PlcWorld> = {
      left: initialWorld,
      right: { diverterCommands: [] },
    };

    // Existing State_1 entity runs completely untouched in State_2 composite world
    const untouchedRun = runFree(
      state1.entities["quality.Inspection"]!.program(vVariant("OK", vRec({ partId: vStr("A-100") }))),
      composedHandler.handle,
      composedWorld,
      {
        ports: extendedPorts.value,
        types: extendedTypes.value,
        allowedPorts: new Set(state1.entities["quality.Inspection"]!.allowedPorts),
      },
    );
    expect(isOk(untouchedRun)).toBe(true);
    if (isOk(untouchedRun)) {
      expect(untouchedRun.value.finalWorld.left.erpExports.length).toBe(1);
      expect(untouchedRun.value.finalWorld.right.diverterCommands.length).toBe(0);
    }

    // New State_2 entity composes existing db:quality_events with new ext:plc_actuator port
    const diverterProgram = flatMapFree(
      performOrFail(
        {
          portId: "db:quality_events",
          operation: "insert",
          payload: vRec({ partId: vStr("B-200"), reason: vStr("CRACK") }),
        },
        "DB_FAIL",
      ),
      () =>
        flatMapFree(
          performOrFail(
            {
              portId: "plc:reject_diverter",
              operation: "push",
              payload: vRec({ partId: vStr("B-200"), chute: vStr("SCRAP_BIN_1") }),
            },
            "PLC_FAIL",
          ),
          () => pure(vVariant("SCRAPPED", vRec({ partId: vStr("B-200"), reason: vStr("CRACK") }))),
        ),
    );

    const newRun = runFree(diverterProgram, composedHandler.handle, composedWorld, {
      ports: extendedPorts.value,
      types: extendedTypes.value,
      allowedPorts: new Set(["db:quality_events", "plc:reject_diverter"]),
    });
    expect(isOk(newRun)).toBe(true);
    if (isOk(newRun)) {
      expect(newRun.value.trace.map((t) => `${t.portId}.${t.operation}`)).toEqual([
        "db:quality_events.insert",
        "plc:reject_diverter.push",
      ]);
      expect(newRun.value.finalWorld.left.qualityEvents.length).toBe(1);
      expect(newRun.value.finalWorld.right.diverterCommands.length).toBe(1);
    }
  });
});
