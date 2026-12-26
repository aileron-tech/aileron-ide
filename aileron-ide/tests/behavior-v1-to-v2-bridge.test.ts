import { describe, expect, test } from "bun:test";
import { Ok, isOk } from "../src/result.ts";
import {
  computeStateDelta,
  flatMapFree,
  performOrFail,
  pure,
  tBool,
  tRec,
  tStr,
  tSum,
  tUnit,
  validateImplementationAgainstDelta,
  vBool,
  vRec,
  vStr,
  vVariant,
  type EffectHandler,
  type FormalState,
  type PortRegistry,
  type VerificationScenario,
} from "../src/behavior-ir-v2/index.ts";
import {
  analyzeConcurrencyInSource,
  extractPortBindingsFromSource,
  liftTsFileToBehaviorV2,
  liftTsSourceToBehavioralEntity,
  type EntityExtractionSpec,
} from "../src/behavior-v1-to-v2-bridge.ts";
import {
  formatPortTraceCard,
  materializeFormalState,
  validateTsFileAgainstDelta,
  type SerializedFormalState,
} from "../src/v2-state-serializer.ts";

interface LineWorld {
  readonly log: readonly string[];
}

const worldHandler: EffectHandler<LineWorld> = (effect, world) =>
  Ok({
    outcome: { tag: "Ok", value: vRec({ ok: vBool(true) }) },
    nextWorld: { log: [...world.log, `${effect.portId}.${effect.operation}`] },
  });

const inTypeV0 = tSum({
  OK: tRec({ partId: tStr() }),
});

const inTypeV1 = tSum({
  OK: tRec({ partId: tStr() }),
  REJECTED: tRec({ partId: tStr(), reason: tStr() }),
});

const outType = tSum({
  EXPORTED: tRec({ partId: tStr() }),
  DIVERTED: tRec({ partId: tStr() }),
});

const portsV0: PortRegistry = {
  "queue:erp_export": {
    id: "queue:erp_export",
    category: "emit",
    requestType: tRec({ partId: tStr() }),
    okType: tRec({ ok: tBool() }),
    faultType: tSum({ BROKER_DOWN: tUnit() }),
  },
};

const portsV1: PortRegistry = {
  ...portsV0,
  "db:quality_events": {
    id: "db:quality_events",
    category: "db_write",
    requestType: tRec({ partId: tStr(), reason: tStr() }),
    okType: tRec({ ok: tBool() }),
    faultType: tSum({ DB_DOWN: tUnit() }),
  },
  "plc:reject_diverter": {
    id: "plc:reject_diverter",
    category: "ext:plc",
    requestType: tRec({ partId: tStr() }),
    okType: tRec({ ok: tBool() }),
    faultType: tSum({ PLC_OFFLINE: tUnit() }),
  },
  "db:legacy_erp": {
    id: "db:legacy_erp",
    category: "db_write",
    requestType: tRec({ partId: tStr() }),
    okType: tRec({ ok: tBool() }),
    faultType: tSum({ LEGACY_DOWN: tUnit() }),
  },
};

const state0: FormalState<LineWorld> = {
  version: "State_0",
  types: {},
  ports: portsV0,
  initialWorld: { log: [] },
  handler: worldHandler,
  entities: {
    "quality.Inspection": {
      id: "quality.Inspection",
      status: "observed",
      inType: inTypeV0,
      outType,
      allowedPorts: ["queue:erp_export"],
      program: (input) => {
        if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
          const partId = input.payload.fields["partId"] ?? vStr("");
          return flatMapFree(
            performOrFail(
              { portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) },
              "ERP_ERR",
            ),
            () => pure(vVariant("EXPORTED", vRec({ partId }))),
          );
        }
        return pure(vVariant("EXPORTED", vRec({ partId: vStr("") })));
      },
    },
  },
};

const state1: FormalState<LineWorld> = {
  version: "State_1",
  types: {},
  ports: portsV1,
  initialWorld: { log: [] },
  handler: worldHandler,
  entities: {
    "quality.Inspection": {
      id: "quality.Inspection",
      status: "designed",
      inType: inTypeV1,
      outType,
      allowedPorts: ["queue:erp_export", "db:quality_events", "plc:reject_diverter"],
      program: (input) => {
        if (input.kind === "variant" && input.tag === "OK" && input.payload.kind === "record") {
          const partId = input.payload.fields["partId"] ?? vStr("");
          return flatMapFree(
            performOrFail(
              { portId: "queue:erp_export", operation: "publish", payload: vRec({ partId }) },
              "ERP_ERR",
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
              "DB_ERR",
            ),
            () =>
              flatMapFree(
                performOrFail(
                  { portId: "plc:reject_diverter", operation: "push", payload: vRec({ partId }) },
                  "PLC_ERR",
                ),
                () => pure(vVariant("DIVERTED", vRec({ partId }))),
              ),
          );
        }
        return pure(vVariant("EXPORTED", vRec({ partId: vStr("") })));
      },
    },
  },
};

const scenarios: readonly VerificationScenario[] = [
  { id: "sc-ok", entityId: "quality.Inspection", input: vVariant("OK", vRec({ partId: vStr("P-100") })) },
  {
    id: "sc-rej",
    entityId: "quality.Inspection",
    input: vVariant("REJECTED", vRec({ partId: vStr("P-200"), reason: vStr("CRACK") })),
  },
];

const spec: EntityExtractionSpec = {
  entityId: "quality.Inspection",
  procName: "handleInspection",
  inType: inTypeV1,
  outType,
  allowedPorts: ["queue:erp_export", "db:quality_events", "plc:reject_diverter"],
  portBindings: [
    { match: "erpQueue.publish", portId: "queue:erp_export", operation: "publish" },
    { match: "qualityDb.insert", portId: "db:quality_events", operation: "insert" },
    { match: "rejectDiverter.push", portId: "plc:reject_diverter", operation: "push" },
    { match: "legacyErp.write", portId: "db:legacy_erp", operation: "write" },
  ],
};

function computeBaselineDelta() {
  const res = computeStateDelta(state0, state1, scenarios);
  if (!isOk(res)) throw new Error(`Delta failed: ${JSON.stringify(res.error)}`);
  return res.value;
}

describe("behavior-v1-to-v2-bridge: static zero-execution TS -> BehaviorIR v2 lifter", () => {
  /* REQ-V2BR-001: Clean conformant TypeScript implementation lifts statically and passes validateImplementationAgainstDelta with 0 mismatches. */
  test("clean conformant TypeScript passes State_1 delta and Inv_0 invariant", () => {
    const delta = computeBaselineDelta();
    const cleanTs = `
export async function handleInspection(
  input: { tag: "OK"; partId: string } | { tag: "REJECTED"; partId: string; reason: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  await ports.qualityDb.insert({ partId: input.partId, reason: input.reason });
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const lifted = liftTsSourceToBehavioralEntity(cleanTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(true);
    expect(report.checkedDeltas).toBe(1);
    expect(report.checkedInvariants).toBe(1);
    expect(report.mismatches).toHaveLength(0);
  });

  /* REQ-V2BR-002: Leaky extra port call on REJECTED branch fails with delta_mismatch. */
  test("detects leaky extra port call (ERP emit on REJECTED) as delta_mismatch", () => {
    const delta = computeBaselineDelta();
    const leakyTs = `
export async function handleInspection(input: { tag: string; partId: string; reason?: string }, ports: any) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  await ports.qualityDb.insert({ partId: input.partId, reason: input.reason ?? "" });
  await ports.rejectDiverter.push({ partId: input.partId });
  await ports.erpQueue.publish({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`.replace(": any", ": Record<string, Record<string, (p: unknown) => Promise<void>>>");
    const lifted = liftTsSourceToBehavioralEntity(leakyTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0]?.category).toBe("delta_mismatch");
    expect(report.mismatches[0]?.scenarioId).toBe("sc-rej");
  });

  /* REQ-V2BR-003: Ordering inversion (diverter push before quality DB insert) fails with delta_mismatch. */
  test("detects ordering inversion (PLC push before DB insert) as delta_mismatch", () => {
    const delta = computeBaselineDelta();
    const invertedTs = `
export async function handleInspection(
  input: { tag: string; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  switch (input.tag) {
    case "OK":
      await ports.erpQueue.publish({ partId: input.partId });
      return { tag: "EXPORTED", partId: input.partId };
    case "REJECTED":
      await ports.rejectDiverter.push({ partId: input.partId });
      await ports.qualityDb.insert({ partId: input.partId, reason: input.reason ?? "" });
      return { tag: "DIVERTED", partId: input.partId };
  }
}
`;
    const lifted = liftTsSourceToBehavioralEntity(invertedTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches[0]?.category).toBe("delta_mismatch");
    expect(report.mismatches[0]?.actual?.steps[0]).toContain("plc:reject_diverter.push[once]");
  });

  /* REQ-V2BR-004: N+1 loop / retry_loop multiplicity on a [once] port fails with delta_mismatch. */
  test("detects N+1 loop and retry_loop multiplicity as delta_mismatch", () => {
    const delta = computeBaselineDelta();
    const loopTs = `
export async function handleInspection(
  input: { tag: string; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ports.qualityDb.insert({ partId: input.partId, reason: input.reason ?? "" });
    } catch {
      // retry
    }
  }
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const lifted = liftTsSourceToBehavioralEntity(loopTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches[0]?.category).toBe("delta_mismatch");
    expect(report.mismatches[0]?.actual?.steps[0]).toContain("[retry_loop]");
  });

  /* REQ-V2BR-005: Regression on untouched Inv_0 branch fails with invariant_regression. */
  test("detects broken Inv_0 untouched branch as invariant_regression", () => {
    const delta = computeBaselineDelta();
    const brokenInvTs = `
export async function handleInspection(
  input: { tag: string; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    // Regression: forgot to emit to erpQueue on OK!
    return { tag: "EXPORTED", partId: input.partId };
  }
  await ports.qualityDb.insert({ partId: input.partId, reason: input.reason ?? "" });
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const lifted = liftTsSourceToBehavioralEntity(brokenInvTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches[0]?.category).toBe("invariant_regression");
    expect(report.mismatches[0]?.scenarioId).toBe("sc-ok");
  });

  /* REQ-V2BR-006: Unauthorized port call fails with runtime_violation (UnauthorizedPort) and extractPortBindingsFromSource auto-suggests bindings cleanly. */
  test("detects unauthorized port call as runtime_violation and extracts suggested port bindings", () => {
    const delta = computeBaselineDelta();
    const unauthorizedTs = `
export async function handleInspection(
  input: { tag: string; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
    legacyErp: { write(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  await ports.qualityDb.insert({ partId: input.partId, reason: input.reason ?? "" });
  await ports.legacyErp.write({ partId: input.partId });
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const lifted = liftTsSourceToBehavioralEntity(unauthorizedTs, "src/inspection.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches[0]?.category).toBe("runtime_violation");
    expect(report.mismatches[0]?.reason).toContain("UnauthorizedPort");

    const suggestions = extractPortBindingsFromSource(unauthorizedTs, "src/inspection.ts");
    const matches = suggestions.map((s) => s.match);
    expect(matches).toContain("erpQueue.publish");
    expect(matches).toContain("qualityDb.insert");
    expect(matches).toContain("rejectDiverter.push");
    expect(matches).toContain("legacyErp.write");
  });

  /* REQ-V2BR-007: All four Par combinators (Promise.all, Promise.allSettled, Promise.race, Promise.any) and deferred promise arrays lift as parallel effects with zero false sequential loops. */
  test("detects Promise.all, Promise.allSettled, Promise.race, Promise.any and deferred arrays as parallel groups", () => {
    const parallelTs = `
export async function syncAll(
  input: { tag: "OK"; partId: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  const p1 = ports.qualityDb.insert({ partId: input.partId });
  const p2 = ports.rejectDiverter.push({ partId: input.partId });
  await Promise.all([p1, p2]);
  await Promise.allSettled([ports.erpQueue.publish({ partId: input.partId })]);
  await Promise.race([ports.qualityDb.insert({ partId: input.partId }), ports.erpQueue.publish({ partId: input.partId })]);
  await Promise.any([ports.rejectDiverter.push({ partId: input.partId })]);
  return { tag: "EXPORTED", partId: input.partId };
}
`;
    const analysis = analyzeConcurrencyInSource(parallelTs, "src/parallel.ts", {
      portBindings: spec.portBindings,
      allowedPorts: spec.allowedPorts,
      procName: "syncAll",
    });

    expect(analysis.parallelGroups).toHaveLength(4);
    expect(analysis.parallelGroups.map((g) => g.kind)).toEqual([
      "Promise.all",
      "Promise.allSettled",
      "Promise.race",
      "Promise.any",
    ]);
    expect(analysis.parallelGroups[0]?.ports).toEqual([
      "db:quality_events",
      "plc:reject_diverter",
    ]);
    expect(analysis.parallelGroups[0]?.fanoutOverCollection).toBe(false);
    expect(analysis.parallelGroups[0]?.hasNestedSequentialLoop).toBe(false);
    expect(analysis.sequentialLoops).toHaveLength(0);
    expect(analysis.effects.every((e) => e.concurrency === "parallel" && e.multiplicity === "parallel")).toBe(true);
  });

  /* REQ-V2BR-008: Promise.all(xs.map(...)) concurrent fan-out does NOT trigger sequential N+1 loop violation, whereas for..await, while..await, and .reduce(async ...) MUST trigger sequential loop detection and delta_mismatch. */
  test("discriminates Promise.all(xs.map(...)) concurrent fan-out from sequential for..await, while..await, and .reduce(async ...) N+1 loops", () => {
    const delta = computeBaselineDelta();

    // 1. Concurrent fan-out via Promise.all(items.map(...)) -> passes State_1 [once] contract with 0 sequential loops!
    const parFanoutTs = `
export async function handleInspection(
  input: { tag: "OK" | "REJECTED"; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  const items = [input.partId];
  await Promise.all(items.map(async (pid) => {
    await ports.qualityDb.insert({ partId: pid, reason: input.reason ?? "" });
  }));
  const diverterTasks = items.map((pid) => ports.rejectDiverter.push({ partId: pid }));
  await Promise.allSettled(diverterTasks);
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const parLifted = liftTsFileToBehaviorV2(parFanoutTs, "src/par-fanout.ts", spec);
    expect(isOk(parLifted)).toBe(true);
    if (!isOk(parLifted)) return;

    expect(parLifted.value.parallelGroups).toHaveLength(2);
    expect(parLifted.value.parallelGroups[0]?.kind).toBe("Promise.all");
    expect(parLifted.value.parallelGroups[0]?.fanoutOverCollection).toBe(true);
    expect(parLifted.value.parallelGroups[0]?.hasNestedSequentialLoop).toBe(false);
    expect(parLifted.value.parallelGroups[1]?.kind).toBe("Promise.allSettled");
    expect(parLifted.value.parallelGroups[1]?.fanoutOverCollection).toBe(true);
    expect(parLifted.value.sequentialLoops).toHaveLength(0);

    const parReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": parLifted.value.entity },
      scenarios,
    );
    expect(parReport.passed).toBe(true);
    expect(parReport.mismatches).toHaveLength(0);

    // 2. Sequential N+1 via for..of await -> caught!
    const seqForOfTs = `
export async function handleInspection(
  input: { tag: "OK" | "REJECTED"; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  for (const pid of [input.partId]) {
    await ports.qualityDb.insert({ partId: pid, reason: input.reason ?? "" });
  }
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const seqLifted = liftTsFileToBehaviorV2(seqForOfTs, "src/seq-forof.ts", spec);
    expect(isOk(seqLifted)).toBe(true);
    if (!isOk(seqLifted)) return;
    expect(seqLifted.value.parallelGroups).toHaveLength(0);
    expect(seqLifted.value.sequentialLoops).toHaveLength(1);
    expect(seqLifted.value.sequentialLoops[0]?.loopKind).toBe("for_of");
    expect(seqLifted.value.sequentialLoops[0]?.multiplicity).toBe("loop");
    const seqReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": seqLifted.value.entity },
      scenarios,
    );
    expect(seqReport.passed).toBe(false);
    expect(seqReport.mismatches[0]?.category).toBe("delta_mismatch");
    expect(seqReport.mismatches[0]?.actual?.steps[0]).toContain("[loop]");

    // 3. Sequential N+1 via .reduce(async ...) -> caught!
    const seqReduceTs = `
export async function handleInspection(
  input: { tag: "OK" | "REJECTED"; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  await [input.partId].reduce(async (acc, pid) => {
    await acc;
    await ports.qualityDb.insert({ partId: pid, reason: input.reason ?? "" });
  }, Promise.resolve());
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const redLifted = liftTsFileToBehaviorV2(seqReduceTs, "src/seq-reduce.ts", spec);
    expect(isOk(redLifted)).toBe(true);
    if (!isOk(redLifted)) return;
    expect(redLifted.value.sequentialLoops).toHaveLength(1);
    expect(redLifted.value.sequentialLoops[0]?.loopKind).toBe("reduce_async");
    const redReport = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": redLifted.value.entity },
      scenarios,
    );
    expect(redReport.passed).toBe(false);
    expect(redReport.mismatches[0]?.actual?.steps[0]).toContain("[loop]");
  });

  /* REQ-V2BR-009: Nested sequential loop inside Promise.all callback flags hasNestedSequentialLoop=true and fails delta validation, while pure CPU loops emit zero false alarms. */
  test("flags nested sequential loop inside Promise.all callback while ignoring pure CPU loops", () => {
    const delta = computeBaselineDelta();
    const nestedLoopTs = `
export async function handleInspection(
  input: { tag: "OK" | "REJECTED"; partId: string; reason?: string },
  ports: {
    erpQueue: { publish(p: { partId: string }): Promise<void> };
    qualityDb: { insert(p: { partId: string; reason: string }): Promise<void> };
    rejectDiverter: { push(p: { partId: string }): Promise<void> };
  },
) {
  let checksum = 0;
  for (let i = 0; i < 4; i++) {
    checksum += i;
  }
  if (input.tag === "OK") {
    await ports.erpQueue.publish({ partId: input.partId });
    return { tag: "EXPORTED", partId: input.partId };
  }
  await Promise.all([input.partId].map(async (pid) => {
    for (const sub of [pid]) {
      await ports.qualityDb.insert({ partId: sub, reason: input.reason ?? "" });
    }
  }));
  await ports.rejectDiverter.push({ partId: input.partId });
  return { tag: "DIVERTED", partId: input.partId };
}
`;
    const lifted = liftTsFileToBehaviorV2(nestedLoopTs, "src/nested-par-loop.ts", spec);
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    expect(lifted.value.parallelGroups).toHaveLength(1);
    expect(lifted.value.parallelGroups[0]?.fanoutOverCollection).toBe(true);
    expect(lifted.value.parallelGroups[0]?.hasNestedSequentialLoop).toBe(true);
    expect(lifted.value.sequentialLoops).toHaveLength(1);
    expect(lifted.value.sequentialLoops[0]?.insideParallel).toBe(true);
    expect(lifted.value.sequentialLoops[0]?.loopKind).toBe("for_of");

    const report = validateImplementationAgainstDelta(
      state1,
      delta,
      { "quality.Inspection": lifted.value.entity },
      scenarios,
    );
    expect(report.passed).toBe(false);
    expect(report.mismatches[0]?.category).toBe("delta_mismatch");
    expect(report.mismatches[0]?.actual?.steps[0]).toContain("[loop]");
  });

  /* REQ-V2BR-010: Zero-config auto-port binding fallback lifts Prisma/fetch/fs/DI code automatically when portBindings is omitted or empty, and validateTsFileAgainstDelta surfaces parallelGroups and sequentialLoops. */
  test("auto-binds ports with zero manual config in liftTsFileToBehaviorV2 and validateTsFileAgainstDelta", () => {
    const zeroConfigTs = `
import { PrismaClient } from "@prisma/client";
import { writeFile } from "node:fs/promises";

const prisma = new PrismaClient();

export async function syncOrders(input: { tag: "SYNC"; orderId: string }) {
  const ids = [input.orderId];
  await Promise.all(ids.map(async (id) => {
    await prisma.order.create({ data: { id } });
  }));
  await fetch("https://api.example.internal/hook", { method: "POST" });
  await writeFile("/tmp/audit.log", input.orderId);
  return { tag: "DONE" };
}
`;
    const lifted = liftTsFileToBehaviorV2(zeroConfigTs, "src/sync-orders.ts", {
      entityId: "orders.Sync",
      procName: "syncOrders",
      inType: tSum({ SYNC: tRec({ orderId: tStr() }) }),
      outType: tSum({ DONE: tUnit() }),
      allowedPorts: ["db:prisma_order", "http:fetch", "fs:fs"],
      // portBindings intentionally omitted -> zero-config auto-binder!
    });
    expect(isOk(lifted)).toBe(true);
    if (!isOk(lifted)) return;

    expect(lifted.value.autoBound).toBe(true);
    expect(lifted.value.usedBindings.length).toBeGreaterThanOrEqual(3);
    expect(lifted.value.parallelGroups).toHaveLength(1);
    expect(lifted.value.parallelGroups[0]?.fanoutOverCollection).toBe(true);
    expect(lifted.value.parallelGroups[0]?.ports).toContain("db:prisma_order");
    expect(lifted.value.sequentialLoops).toHaveLength(0);

    // Also verify validateTsFileAgainstDelta with empty portBindings + formatPortTraceCard
    const serState0: SerializedFormalState = {
      version: "State_0",
      types: {},
      ports: {
        "http:fetch": {
          id: "http:fetch",
          category: "call_twin",
          requestType: tRec({}),
          okType: tUnit(),
          faultType: tSum({ HTTP_FAIL: tUnit() }),
        },
      },
      entities: {
        "orders.Sync": {
          id: "orders.Sync",
          status: "observed",
          inType: tSum({ PING: tRec({ orderId: tStr() }) }),
          outType: tSum({ DONE: tUnit() }),
          allowedPorts: ["http:fetch"],
          procName: "syncOrders",
          portBindings: [],
          programByVariant: {
            PING: {
              steps: [{ portId: "http:fetch", operation: "fetch", multiplicity: "once", payload: vRec({}) }],
              returnValue: vVariant("DONE"),
            },
          },
        },
      },
      handlerRules: [],
    };
    const serState1: SerializedFormalState = {
      version: "State_1",
      types: {},
      ports: {
        ...serState0.ports,
        "db:prisma_order": {
          id: "db:prisma_order",
          category: "db_write",
          requestType: tRec({}),
          okType: tUnit(),
          faultType: tSum({ DB_FAIL: tUnit() }),
        },
        "fs:fs": {
          id: "fs:fs",
          category: "file_io",
          requestType: tRec({}),
          okType: tUnit(),
          faultType: tSum({ FS_FAIL: tUnit() }),
        },
      },
      entities: {
        "orders.Sync": {
          id: "orders.Sync",
          status: "designed",
          inType: tSum({ SYNC: tRec({ orderId: tStr() }) }),
          outType: tSum({ DONE: tUnit() }),
          allowedPorts: ["db:prisma_order", "http:fetch", "fs:fs"],
          procName: "syncOrders",
          portBindings: [], // ZERO manual bindings!
          programByVariant: {
            SYNC: {
              steps: [
                {
                  portId: "db:prisma_order",
                  operation: "create",
                  multiplicity: "once",
                  payload: vRec({ data: vRec({ id: vStr("ORD-1") }) }),
                },
                {
                  portId: "http:fetch",
                  operation: "fetch",
                  multiplicity: "once",
                  payload: vRec({
                    arg0: vStr("https://api.example.internal/hook"),
                    arg1: vRec({ method: vStr("POST") }),
                  }),
                },
                {
                  portId: "fs:fs",
                  operation: "writeFile",
                  multiplicity: "once",
                  payload: vRec({
                    arg0: vStr("/tmp/audit.log"),
                    arg1: vStr("ORD-1"),
                  }),
                },
              ],
              returnValue: vVariant("DONE"),
            },
          },
        },
      },
      handlerRules: [],
    };

    const syncScenarios: readonly VerificationScenario[] = [
      { id: "sc-sync", entityId: "orders.Sync", input: vVariant("SYNC", vRec({ orderId: vStr("ORD-1") })) },
    ];
    const mat0 = materializeFormalState(serState0);
    const mat1 = materializeFormalState(serState1);
    expect(isOk(mat0)).toBe(true);
    expect(isOk(mat1)).toBe(true);
    if (!isOk(mat0) || !isOk(mat1)) return;

    const deltaRes = computeStateDelta(mat0.value, mat1.value, syncScenarios);
    expect(isOk(deltaRes)).toBe(true);
    if (!isOk(deltaRes)) return;

    const valRes = validateTsFileAgainstDelta(
      serState1,
      deltaRes.value,
      syncScenarios,
      zeroConfigTs,
      "src/sync-orders.ts",
    );
    expect(isOk(valRes)).toBe(true);
    if (!isOk(valRes)) return;
    expect(valRes.value.passed).toBe(true);
    expect(valRes.value.autoBound).toBe(true);
    expect(valRes.value.parallelGroups).toHaveLength(1);
    expect(valRes.value.sequentialLoops).toHaveLength(0);

    const card = formatPortTraceCard(deltaRes.value, valRes.value);
    expect(card).toContain("Parallel Groups (1):");
    expect(card).toContain("Promise.all");
  });
});
