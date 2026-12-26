import { afterAll, expect, test } from "bun:test";
import { shutdownBehaviorIRWorker } from "../src/behavior-engine.ts";
import { lowerSourceFilesToFree } from "../src/behavior-ir-v2/v1-to-v2-lower.ts";
import {
  tLit,
  tRec,
  tStr,
  tSum,
  tUnit,
  vNum,
  vRec,
  vStr,
  vUnit,
  type EffectPort,
  type IRValue,
  type PortRegistry,
} from "../src/behavior-ir-v2/algebra.ts";
import {
  fail,
  flatMapFree,
  perform,
  performOrFail,
  pure,
  type FreeProgram,
} from "../src/behavior-ir-v2/free-monad.ts";
import { interleaveTwoWorkers } from "../src/behavior-ir-v2/v2-interleaver.ts";
import {
  classifyProductionDrift,
  compareLoweredProcs,
  composeHandlerRegistry,
  createCallTwinHandler,
  createClockHandler,
  createDbTwinHandler,
  createFileIoTwinHandler,
  createSchemaGuardFromModel,
  createSymbolicGuardHandler,
  createTransportTwinHandler,
  DB_STATE_KEY,
  equalSemanticTraces,
  exploreProgramProfiles,
  exploreWithLiteralProbes,
  FILE_IO_STATE_KEY,
  interpretWithRegistry,
  prodModelToObservedSkeleton,
  semanticTraceSignature,
  TRANSPORT_STATE_KEY,
  withChaosMiddleware,
  type DbTwinState,
  type FileIoTwinState,
  type TransportTwinState,
} from "../src/behavior-ir-v2/v2-twin-handlers.ts";
import { calibrateFromProductionLogs } from "../src/log-world-calibrator.ts";
import { parseSqlDdl } from "../src/schema-world.ts";

/* REQ-BEH-100: composeHandlerRegistry rejects duplicate port ownership with PortConflictError; composable DbTwin (with SchemaGuard), FileIoTwin, TransportTwin, ClockHandler, SymbolicGuardHandler, withChaosMiddleware (4 invariants), and prodModelToObservedSkeleton + 3-tier classifyProductionDrift execute purely without target code execution. */
test("v2 handler registry, twins, schema guard, chaos middleware (4 invariants), and 3-tier production drift classification", () => {
  // 1. Port conflict detection (fixes left-wins shadowing)
  const dupRes = composeHandlerRegistry([createDbTwinHandler(), createDbTwinHandler()]);
  expect(dupRes.tag).toBe("Err");
  if (dupRes.tag === "Err") {
    expect(dupRes.error.kind).toBe("DuplicatePortId");
    expect(dupRes.error.portId).toBe("db_read");
  }

  // 2. Composable twins + SchemaGuard (PK, UNIQUE, FK, NOT NULL)
  const schemaModel = parseSqlDdl(`
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL
);
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  code TEXT UNIQUE NOT NULL
);
`);
  const schemaGuard = createSchemaGuardFromModel(schemaModel, {
    accounts: ["id", "email"],
    orders: ["id", "account_id", "code"],
  });

  const regRes = composeHandlerRegistry([
    createDbTwinHandler(
      {
        tables: {
          accounts: {
            "acc-1": { id: vStr("acc-1"), email: vStr("a@example.invalid") },
          },
        },
      },
      schemaGuard,
    ),
    createFileIoTwinHandler({ "/state/config.json": '{"mode":"v1"}' }),
    createTransportTwinHandler(),
    createClockHandler(1000),
    createSymbolicGuardHandler({ guard_allow: true }),
  ]);
  expect(regRes.tag).toBe("Ok");
  if (regRes.tag !== "Ok") return;
  const registry = regRes.value;

  // Happy path across all 5 twins
  const happyProg: FreeProgram<IRValue> = flatMapFree(
    performOrFail(
      {
        portId: "ext:symbolic_guard",
        operation: "guard_allow",
        payload: vRec({ guard: vStr("guard_allow") }),
      },
      "GUARD_FAIL",
    ),
    () =>
      flatMapFree(
        performOrFail(
          {
            portId: "db_write",
            operation: "insert",
            payload: vRec({
              table: vStr("orders"),
              key: vStr("ord-1"),
              data: vRec({
                id: vStr("ord-1"),
                account_id: vStr("acc-1"),
                code: vStr("C-100"),
              }),
            }),
          },
          "DB_FAIL",
        ),
        () =>
          flatMapFree(
            performOrFail(
              {
                portId: "file_io",
                operation: "write",
                payload: vRec({ path: vStr("/state/config.json"), content: vStr('{"mode":"v2"}') }),
              },
              "FS_FAIL",
            ),
            () =>
              flatMapFree(
                performOrFail(
                  { portId: "clock", operation: "sleep", payload: vRec({ ms: vNum(250) }) },
                  "CLK_FAIL",
                ),
                () =>
                  performOrFail(
                    {
                      portId: "emit",
                      operation: "publish",
                      payload: vRec({ topic: vStr("orders.created"), id: vStr("ord-1") }),
                    },
                    "EMIT_FAIL",
                  ),
              ),
          ),
      ),
  );

  const happyRun = interpretWithRegistry(happyProg, registry);
  expect(happyRun.tag).toBe("Ok");
  if (happyRun.tag !== "Ok") return;
  expect(happyRun.value.outcome.kind).toBe("ok");
  expect(happyRun.value.trace.length).toBe(5);
  const finalDb = happyRun.value.finalWorld.get(DB_STATE_KEY) as DbTwinState;
  const finalFs = happyRun.value.finalWorld.get(FILE_IO_STATE_KEY) as FileIoTwinState;
  const finalTr = happyRun.value.finalWorld.get(TRANSPORT_STATE_KEY) as TransportTwinState;
  expect(finalDb.tables.get("orders")?.has("ord-1")).toBe(true);
  expect(finalFs.files.get("/state/config.json")?.content).toBe('{"mode":"v2"}');
  expect(finalTr.messages.length).toBe(1);

  // SchemaGuard violations: PK duplicate, UNIQUE violation, FK violation, NOT NULL violation
  const pkDupProg = perform({
    portId: "db_write",
    operation: "insert",
    payload: vRec({
      table: vStr("orders"),
      key: vStr("ord-1"),
      data: vRec({ id: vStr("ord-1"), account_id: vStr("acc-1"), code: vStr("C-999") }),
    }),
  });
  const pkRun = interpretWithRegistry(pkDupProg, registry, { initialWorld: happyRun.value.finalWorld });
  expect(pkRun.tag).toBe("Ok");
  if (pkRun.tag === "Ok") {
    expect(pkRun.value.trace[0]!.outcome.tag).toBe("Fault");
    if (pkRun.value.trace[0]!.outcome.tag === "Fault" && pkRun.value.trace[0]!.outcome.fault.kind === "variant") {
      expect(pkRun.value.trace[0]!.outcome.fault.tag).toBe("DuplicatePrimaryKey");
    }
  }

  const uniqProg = perform({
    portId: "db_write",
    operation: "insert",
    payload: vRec({
      table: vStr("orders"),
      key: vStr("ord-2"),
      data: vRec({ id: vStr("ord-2"), account_id: vStr("acc-1"), code: vStr("C-100") }),
    }),
  });
  const uniqRun = interpretWithRegistry(uniqProg, registry, { initialWorld: happyRun.value.finalWorld });
  expect(uniqRun.tag).toBe("Ok");
  if (uniqRun.tag === "Ok") {
    expect(uniqRun.value.trace[0]!.outcome.tag).toBe("Fault");
    if (uniqRun.value.trace[0]!.outcome.tag === "Fault" && uniqRun.value.trace[0]!.outcome.fault.kind === "variant") {
      expect(uniqRun.value.trace[0]!.outcome.fault.tag).toBe("UniqueConstraintViolation");
    }
  }

  const fkProg = perform({
    portId: "db_write",
    operation: "insert",
    payload: vRec({
      table: vStr("orders"),
      key: vStr("ord-bad"),
      data: vRec({ id: vStr("ord-bad"), account_id: vStr("missing-acc"), code: vStr("C-2") }),
    }),
  });
  const fkRun = interpretWithRegistry(fkProg, registry);
  expect(fkRun.tag).toBe("Ok");
  if (fkRun.tag === "Ok" && fkRun.value.outcome.kind === "ok") {
    expect(fkRun.value.trace[0]!.outcome.tag).toBe("Fault");
    if (fkRun.value.trace[0]!.outcome.tag === "Fault") {
      expect(fkRun.value.trace[0]!.outcome.fault.kind).toBe("variant");
      if (fkRun.value.trace[0]!.outcome.fault.kind === "variant") {
        expect(fkRun.value.trace[0]!.outcome.fault.tag).toBe("ForeignKeyViolation");
      }
    }
  }

  const notNullProg = perform({
    portId: "db_write",
    operation: "insert",
    payload: vRec({
      table: vStr("orders"),
      key: vStr("ord-null"),
      data: vRec({ id: vStr("ord-null"), account_id: vStr("acc-1") }),
    }),
  });
  const nnRun = interpretWithRegistry(notNullProg, registry);
  expect(nnRun.tag).toBe("Ok");
  if (nnRun.tag === "Ok") {
    expect(nnRun.value.trace[0]!.outcome.tag).toBe("Fault");
    if (nnRun.value.trace[0]!.outcome.tag === "Fault" && nnRun.value.trace[0]!.outcome.fault.kind === "variant") {
      expect(nnRun.value.trace[0]!.outcome.fault.tag).toBe("NotNullViolation");
    }
  }

  // 3. Chaos middleware: verify all 4 trace invariants
  // 3a. retry-loop-without-backoff + non-idempotent-retry-replay
  const retryBugProg: FreeProgram<IRValue> = performOrFail(
    {
      portId: "emit",
      operation: "charge",
      payload: vRec({ topic: vStr("billing"), amount: vNum(50) }),
    },
    "CHARGE_FAIL",
    "retry_loop",
  );
  const chaos1 = withChaosMiddleware(registry).runWithChaos(retryBugProg);
  expect(chaos1.tag).toBe("Ok");
  if (chaos1.tag === "Ok") {
    const kinds = new Set(chaos1.value.findings.map((f) => f.kind));
    expect(kinds.has("retry-loop-without-backoff")).toBe(true);
    expect(kinds.has("non-idempotent-retry-replay")).toBe(true);
  }

  // 3b. tx-held-across-slow-network
  const txNetProg: FreeProgram<IRValue> = flatMapFree(
    performOrFail({ portId: "db_write", operation: "begin", payload: vUnit() }, "TX_FAIL"),
    () =>
      flatMapFree(
        performOrFail(
          { portId: "ext:http", operation: "post", payload: vRec({ url: vStr("https://api.example.invalid/pay") }) },
          "HTTP_FAIL",
        ),
        () => performOrFail({ portId: "db_write", operation: "commit", payload: vUnit() }, "COMMIT_FAIL"),
      ),
  );
  const chaos2 = withChaosMiddleware(registry, {
    faults: [{ portId: "ext:http", kind: "slow_network", latencyMs: 1200 }],
  }).runWithChaos(txNetProg);
  expect(chaos2.tag).toBe("Ok");
  if (chaos2.tag === "Ok") {
    expect(chaos2.value.findings.some((f) => f.kind === "tx-held-across-slow-network")).toBe(true);
  }

  // 3c. error-path-pool-amplification (injected DB timeout causes error branch to re-enter DB pool)
  const poolAmpProg: FreeProgram<IRValue> = flatMapFree(
    perform({
      portId: "db_write",
      operation: "update",
      payload: vRec({ table: vStr("accounts"), key: vStr("acc-1"), data: vRec({ email: vStr("b@example.invalid") }) }),
    }),
    (outcome) =>
      outcome.tag === "Fault"
        ? performOrFail(
            {
              portId: "db_write",
              operation: "delete",
              payload: vRec({ table: vStr("accounts"), key: vStr("acc-1") }),
            },
            "ERR_PATH_FAIL",
          )
        : pure(vStr("ok")),
  );
  const chaos3 = withChaosMiddleware(registry, {
    faults: [{ portId: "db_write", operation: "update", kind: "timeout" }],
  }).runWithChaos(poolAmpProg);
  expect(chaos3.tag).toBe("Ok");
  if (chaos3.tag === "Ok") {
    expect(chaos3.value.findings.some((f) => f.kind === "error-path-pool-amplification")).toBe(true);
  }

  // 3d. crash_between_io injection halts mid-flight with a typed fault
  const crashProg: FreeProgram<IRValue> = flatMapFree(
    performOrFail(
      { portId: "file_io", operation: "write", payload: vRec({ path: vStr("/tmp/a.json"), content: vStr("1") }) },
      "W1_FAIL",
    ),
    () =>
      performOrFail(
        { portId: "file_io", operation: "write", payload: vRec({ path: vStr("/tmp/b.json"), content: vStr("2") }) },
        "W2_FAIL",
      ),
  );
  const chaosCrash = withChaosMiddleware(registry, {
    faults: [{ portId: "file_io", operation: "write", kind: "crash_between_io", atStep: 1 }],
  }).runWithChaos(crashProg);
  expect(chaosCrash.tag).toBe("Ok");
  if (chaosCrash.tag === "Ok") {
    expect(chaosCrash.value.run.outcome.kind).toBe("fail");
    expect(chaosCrash.value.run.trace.length).toBe(2);
    expect(chaosCrash.value.run.trace[0]!.outcome.tag).toBe("Ok");
    expect(chaosCrash.value.run.trace[1]!.outcome.tag).toBe("Fault");
  }

  // 3e. Symbolic guard dual-branch control (false branch takes alternate arm)
  const falseRegRes = composeHandlerRegistry([createSymbolicGuardHandler({ guard_allow: false })]);
  expect(falseRegRes.tag).toBe("Ok");
  if (falseRegRes.tag === "Ok") {
    const branchProg: FreeProgram<IRValue> = flatMapFree(
      performOrFail(
        { portId: "ext:symbolic_guard", operation: "guard_allow", payload: vRec({ guard: vStr("guard_allow") }) },
        "G_FAIL",
      ),
      (v) => pure(v.kind === "bool" && v.value ? vStr("then_arm") : vStr("else_arm")),
    );
    const branchRun = interpretWithRegistry(branchProg, falseRegRes.value);
    expect(branchRun.tag).toBe("Ok");
    if (branchRun.tag === "Ok" && branchRun.value.outcome.kind === "ok") {
      expect(branchRun.value.outcome.value).toEqual(vStr("else_arm"));
    }
  }

  // 4. ProdWorldModel -> ObservedTwinSkeletonV2 + 3-tier classifyProductionDrift
  const prodModel = calibrateFromProductionLogs(
    [
      JSON.stringify({
        t: 5000,
        counts: { "Orders.SELECT": 500, "Orders.DELETE": 20, maxPending: 350, maxOpen: 10 },
        measurements: {
          acquire: { n: 200, p50: 400000, p95: 1500000, p99: 2200000, max: 2500000 },
        },
      }),
      JSON.stringify({ caller: "CheckoutSvc", callee: "shadowApi.post", count: 15, durationMs: 80 }),
      JSON.stringify({ boundary: "db.orders.select", okValue: "cached_hit", durationMs: 12 }),
    ].join("\n"),
  );
  const observed = prodModelToObservedSkeleton(prodModel);
  expect(observed.profiles["db_read"]?.p95LatencyMs).toBe(1500);
  expect(observed.profiles["db_read"]?.maxPending).toBe(350);

  const dbReadPort: EffectPort = {
    id: "db_read",
    category: "db_read",
    requestType: tRec({ op: tStr() }),
    okType: tSum({ ok: tUnit() }),
    faultType: tLit("NONE"),
  };
  const dbWritePort: EffectPort = {
    id: "db_write",
    category: "db_write",
    requestType: tRec({ op: tStr() }),
    okType: tUnit(),
    faultType: tLit("NONE"),
  };
  const specPorts: PortRegistry = { db_read: dbReadPort, db_write: dbWritePort };
  const drift = classifyProductionDrift(
    {
      ports: specPorts,
      entityAllowedPorts: { CheckoutSvc: ["db_read", "db_write"] },
      modeledOperations: {
        db_read: ["Orders.SELECT"],
        db_write: ["Orders.INSERT"], // Orders.DELETE is unmodeled!
      },
      slo: { maxP95LatencyMs: 500, maxQueueRatio: 10 },
    },
    observed,
  );
  expect(drift.some((d) => d.tier === "high" && d.kind === "unauthorized_port")).toBe(true);
  expect(drift.some((d) => d.tier === "high" && d.kind === "unmodeled_port")).toBe(true);
  expect(drift.some((d) => d.tier === "high" && d.kind === "unmodeled_operation" && d.operation === "Orders.DELETE")).toBe(true);
  expect(drift.some((d) => d.tier === "warn" && d.kind === "slo_latency_drift")).toBe(true);
  expect(drift.some((d) => d.tier === "warn" && d.kind === "slo_pool_saturation_drift")).toBe(true);
  expect(drift.some((d) => d.tier === "info" && d.kind === "benign_additive_ok_tag")).toBe(true);

  // 5. Cycle 22b: file_io.stat missing-path non-throwing vs file_io.read ENOENT
  const statMissingRun = interpretWithRegistry(
    perform({ portId: "file_io", operation: "stat", payload: vRec({ path: vStr("/no/such/file.json") }) }),
    registry,
  );
  expect(statMissingRun.tag).toBe("Ok");
  if (statMissingRun.tag === "Ok") {
    const step = statMissingRun.value.trace[0]!;
    expect(step.outcome.tag).toBe("Ok");
    if (step.outcome.tag === "Ok" && step.outcome.value.kind === "record") {
      expect(step.outcome.value.fields["exists"]).toEqual({ kind: "bool", value: false });
    }
  }
  const readMissingRun = interpretWithRegistry(
    perform({ portId: "file_io", operation: "read", payload: vRec({ path: vStr("/no/such/file.json") }) }),
    registry,
  );
  expect(readMissingRun.tag).toBe("Ok");
  if (readMissingRun.tag === "Ok") {
    const step = readMissingRun.value.trace[0]!;
    expect(step.outcome.tag).toBe("Fault");
    if (step.outcome.tag === "Fault" && step.outcome.fault.kind === "variant") {
      expect(step.outcome.fault.tag).toBe("ENOENT");
    }
  }

  // 6. Cycle 22b: semanticTraceSignature strips site/nodeId and optionally excludes ext:symbolic_guard
  const sigAll = semanticTraceSignature(happyRun.value.trace);
  const sigNoGuards = semanticTraceSignature(happyRun.value.trace, { excludeSymbolicGuards: true });
  expect(sigAll.length).toBe(5);
  expect(sigNoGuards.length).toBe(4);
  expect(sigNoGuards.every((s) => !s.startsWith("ext:symbolic_guard."))).toBe(true);

  const locTraceA = interpretWithRegistry(
    perform({
      portId: "ext:symbolic_guard",
      operation: "branch",
      payload: vRec({ condition: vStr("x > 0"), site: vStr("L10"), nodeId: vStr("br1") }),
    }),
    registry,
  );
  const locTraceB = interpretWithRegistry(
    perform({
      portId: "ext:symbolic_guard",
      operation: "branch",
      payload: vRec({ condition: vStr("x > 0"), site: vStr("L99"), nodeId: vStr("br42") }),
    }),
    registry,
  );
  expect(locTraceA.tag).toBe("Ok");
  expect(locTraceB.tag).toBe("Ok");
  if (locTraceA.tag === "Ok" && locTraceB.tag === "Ok") {
    expect(
      equalSemanticTraces(
        semanticTraceSignature(locTraceA.value.trace),
        semanticTraceSignature(locTraceB.value.trace),
      ),
    ).toBe(true);
  }

  // 7. Cycle 22b: exploreProgramProfiles (per-call-site fault flip + per-guard-site branch flip + ok_override)
  const fullRegRes = composeHandlerRegistry([
    createDbTwinHandler(),
    createFileIoTwinHandler(),
    createTransportTwinHandler(),
    createClockHandler(),
    createCallTwinHandler(),
  ]);
  expect(fullRegRes.tag).toBe("Ok");
  if (fullRegRes.tag === "Ok") {
    const fullReg = fullRegRes.value;

    // 7a. Per-call-site fault flip catches removed .catch(...) handler
    const withCatchProg: FreeProgram<IRValue> = flatMapFree(
      perform({ portId: "call_twin", operation: "plugin.init", payload: vRec({ name: vStr("auth") }) }),
      (out) => (out.tag === "Ok" ? pure(vStr("ok")) : pure(vStr("recovered"))),
    );
    const withoutCatchProg: FreeProgram<IRValue> = performOrFail(
      { portId: "call_twin", operation: "plugin.init", payload: vRec({ name: vStr("auth") }) },
      "UNCAUGHT",
    );
    const profWith = exploreProgramProfiles(withCatchProg, fullReg);
    const profWithout = exploreProgramProfiles(withoutCatchProg, fullReg);
    expect(profWith.tag).toBe("Ok");
    expect(profWithout.tag).toBe("Ok");
    if (profWith.tag === "Ok" && profWithout.tag === "Ok") {
      const fWith = profWith.value.profiles.find((p) => p.profileId === "fault:false:s0");
      const fWithout = profWithout.value.profiles.find((p) => p.profileId === "fault:false:s0");
      expect(fWith?.run.outcome.kind).toBe("ok");
      expect(fWithout?.run.outcome.kind).toBe("fail");
      expect(profWith.value.faultSitesExplored).toBeGreaterThanOrEqual(1);
    }

    // 7b. Per-guard-site flipping covers all 4 combinations of 2 sequential guards
    const twoGuardProg: FreeProgram<IRValue> = flatMapFree(
      performOrFail({ portId: "ext:symbolic_guard", operation: "branch", payload: vRec({ condition: vStr("a") }) }, "G1"),
      (a) =>
        flatMapFree(
          performOrFail({ portId: "ext:symbolic_guard", operation: "branch", payload: vRec({ condition: vStr("b") }) }, "G2"),
          (b) => {
            const av = a.kind === "bool" && a.value ? "T" : "F";
            const bv = b.kind === "bool" && b.value ? "T" : "F";
            return pure(vStr(`${av}${bv}`));
          },
        ),
    );
    const twoGuardProf = exploreProgramProfiles(twoGuardProg, fullReg);
    expect(twoGuardProf.tag).toBe("Ok");
    if (twoGuardProf.tag === "Ok") {
      const outs = new Set(
        twoGuardProf.value.profiles
          .filter((p) => p.run.outcome.kind === "ok" && p.run.outcome.value.kind === "string")
          .map((p) => (p.run.outcome.kind === "ok" && p.run.outcome.value.kind === "string" ? p.run.outcome.value.value : "")),
      );
      expect(outs.has("FF")).toBe(true);
      expect(outs.has("TT")).toBe(true);
      expect(outs.has("TF")).toBe(true);
      expect(outs.has("FT")).toBe(true);
    }

    // 7c. Natural-fault ok_override reaches downstream emit after missing file_io.read
    const readThenEmitProg: FreeProgram<IRValue> = flatMapFree(
      performOrFail({ portId: "file_io", operation: "read", payload: vRec({ path: vStr("/missing.cfg") }) }, "READ_ERR"),
      () => performOrFail({ portId: "emit", operation: "loaded", payload: vRec({ topic: vStr("cfg") }) }, "EMIT_ERR"),
    );
    const readEmitProf = exploreProgramProfiles(readThenEmitProg, fullReg);
    expect(readEmitProf.tag).toBe("Ok");
    if (readEmitProf.tag === "Ok") {
      const okOverride = readEmitProf.value.profiles.find((p) => p.profileId === "ok_override:false:s0");
      expect(okOverride?.run.outcome.kind).toBe("ok");
      expect(okOverride?.run.trace.some((s) => s.portId === "emit")).toBe(true);
    }
  }
});

/* REQ-BEH-101: Cooperative 2-worker Free interleaver detects lost-update-without-cas and concurrent-revoke-delivery-race over shared immutable WorldRegistryState while reporting zero races on CAS-guarded and transaction/lock-serialized equivalents. */
test("v2-interleaver catches lost-update-without-cas and concurrent-revoke-delivery-race while passing CAS and locked controls", () => {
  const mkRegistry = () => {
    const res = composeHandlerRegistry([
      createDbTwinHandler({
        tables: {
          leases: {
            "item-1": { owner: vStr("none"), status: vStr("active") },
          },
        },
      }),
      createTransportTwinHandler(),
    ]);
    if (res.tag !== "Ok") throw new Error("registry failed");
    return res.value;
  };

  // 1. Buggy RMW without CAS -> catches lost-update-without-cas
  const makeBuggyClaim = (workerName: string): FreeProgram<IRValue> =>
    flatMapFree(
      performOrFail(
        { portId: "db_read", operation: "select", payload: vRec({ table: vStr("leases"), key: vStr("item-1") }) },
        "READ_FAIL",
      ),
      () =>
        performOrFail(
          {
            portId: "db_write",
            operation: "update",
            payload: vRec({
              table: vStr("leases"),
              key: vStr("item-1"),
              data: vRec({ owner: vStr(workerName), status: vStr("claimed") }),
            }),
          },
          "WRITE_FAIL",
        ),
    );

  const reg1 = mkRegistry();
  const rmwRes = interleaveTwoWorkers(makeBuggyClaim("W-A"), makeBuggyClaim("W-B"), reg1);
  expect(rmwRes.tag).toBe("Ok");
  if (rmwRes.tag !== "Ok") return;
  expect(rmwRes.value.races.some((r) => r.kind === "lost-update-without-cas")).toBe(true);

  // 2. CAS-guarded RMW -> 0 races!
  const makeCasClaim = (workerName: string): FreeProgram<IRValue> =>
    flatMapFree(
      performOrFail(
        { portId: "db_read", operation: "select", payload: vRec({ table: vStr("leases"), key: vStr("item-1") }) },
        "READ_FAIL",
      ),
      (row) => {
        const ver = row.kind === "record" && row.fields["version"]?.kind === "number" ? row.fields["version"].value : 0;
        return flatMapFree(
          perform({
            portId: "db_write",
            operation: "update",
            payload: vRec({
              table: vStr("leases"),
              key: vStr("item-1"),
              expectedVersion: vNum(ver),
              data: vRec({ owner: vStr(workerName), status: vStr("claimed") }),
            }),
          }),
          (out) => (out.tag === "Ok" ? pure(out.value) : fail("CAS_CONFLICT", "lost race cleanly")),
        );
      },
    );

  const casRes = interleaveTwoWorkers(makeCasClaim("W-A"), makeCasClaim("W-B"), mkRegistry());
  expect(casRes.tag).toBe("Ok");
  if (casRes.tag === "Ok") {
    expect(casRes.value.races).toEqual([]);
  }

  // 3. Buggy concurrent revoke + delivery without lock -> catches concurrent-revoke-delivery-race
  const buggyDeliver: FreeProgram<IRValue> = flatMapFree(
    performOrFail(
      { portId: "db_read", operation: "select", payload: vRec({ table: vStr("leases"), key: vStr("item-1") }) },
      "READ_FAIL",
    ),
    (row) => {
      const status = row.kind === "record" && row.fields["status"]?.kind === "string" ? row.fields["status"].value : "";
      if (status !== "active") return pure(vStr("skipped"));
      return performOrFail(
        {
          portId: "emit",
          operation: "deliver",
          payload: vRec({ table: vStr("leases"), key: vStr("item-1"), topic: vStr("dispatch") }),
        },
        "EMIT_FAIL",
      );
    },
  );
  const buggyRevoke: FreeProgram<IRValue> = performOrFail(
    {
      portId: "db_write",
      operation: "revoke",
      payload: vRec({ table: vStr("leases"), key: vStr("item-1") }),
    },
    "REVOKE_FAIL",
  );

  const revokeRaceRes = interleaveTwoWorkers(buggyDeliver, buggyRevoke, mkRegistry());
  expect(revokeRaceRes.tag).toBe("Ok");
  if (revokeRaceRes.tag === "Ok") {
    expect(revokeRaceRes.value.races.some((r) => r.kind === "concurrent-revoke-delivery-race")).toBe(true);
  }

  // 4. Transaction/lock-serialized revoke + delivery -> 0 races!
  const lockedDeliver: FreeProgram<IRValue> = flatMapFree(
    performOrFail({ portId: "db_write", operation: "begin", payload: vUnit() }, "TX_FAIL"),
    () =>
      flatMapFree(buggyDeliver, (val) =>
        flatMapFree(
          performOrFail({ portId: "db_write", operation: "commit", payload: vUnit() }, "COMMIT_FAIL"),
          () => pure(val),
        ),
      ),
  );
  const lockedRevoke: FreeProgram<IRValue> = flatMapFree(
    performOrFail({ portId: "db_write", operation: "begin", payload: vUnit() }, "TX_FAIL"),
    () =>
      flatMapFree(buggyRevoke, (val) =>
        flatMapFree(
          performOrFail({ portId: "db_write", operation: "commit", payload: vUnit() }, "COMMIT_FAIL"),
          () => pure(val),
        ),
      ),
  );

  const lockedRes = interleaveTwoWorkers(lockedDeliver, lockedRevoke, mkRegistry());
  expect(lockedRes.tag).toBe("Ok");
  if (lockedRes.tag === "Ok") {
    expect(lockedRes.value.races).toEqual([]);
  }

  // 5. Concurrent file_io read-modify-write without lock -> catches lost-update-without-cas
  const fileRegRes = composeHandlerRegistry([
    createFileIoTwinHandler({ "/var/state/counter.json": '{"n":0}' }),
  ]);
  expect(fileRegRes.tag).toBe("Ok");
  if (fileRegRes.tag === "Ok") {
    const makeFileRmw = (val: string): FreeProgram<IRValue> =>
      flatMapFree(
        performOrFail(
          { portId: "file_io", operation: "read", payload: vRec({ path: vStr("/var/state/counter.json") }) },
          "FS_READ_FAIL",
        ),
        () =>
          performOrFail(
            {
              portId: "file_io",
              operation: "write",
              payload: vRec({ path: vStr("/var/state/counter.json"), content: vStr(val) }),
            },
            "FS_WRITE_FAIL",
          ),
      );
    const fsRace = interleaveTwoWorkers(makeFileRmw('{"n":1}'), makeFileRmw('{"n":2}'), fileRegRes.value);
    expect(fsRace.tag).toBe("Ok");
    if (fsRace.tag === "Ok") {
      expect(fsRace.value.races.some((r) => r.kind === "lost-update-without-cas")).toBe(true);
    }
  }
});

afterAll(() => {
  shutdownBehaviorIRWorker();
});

function buildFullV2Registry() {
  const res = composeHandlerRegistry([
    createDbTwinHandler(),
    createFileIoTwinHandler(),
    createTransportTwinHandler(),
    createClockHandler(),
    createSymbolicGuardHandler(),
    createCallTwinHandler(),
  ]);
  if (res.tag !== "Ok") {
    throw new Error(`Failed to compose v2 registry: ${res.error.portId}`);
  }
  return res.value;
}

/* REQ-BEH-102: TransportTwinHandler preserves nested HTTP url, method, headers, and options; compareLoweredProcs catches template string literal drops, loop-nested HTTP header drops, and loop element filter drops via literal-domain concrete probing without executing target code. */
test("Cycle 23: nested HTTP payloads, template literal drop, loop header drop, and loop filter drop via concrete probing", () => {
  const registry = buildFullV2Registry();

  // 1. TransportTwinHandler preserves nested method, url, headers, options in HttpCallRecord
  const httpProg = performOrFail(
    {
      portId: "ext:http",
      operation: "GET",
      payload: vRec({
        url: vStr("https://api.example.invalid/.well-known/meta"),
        method: vStr("GET"),
        headers: vRec({ "X-Protocol-Version": vStr("2025-03-26") }),
        options: vRec({
          method: vStr("GET"),
          headers: vRec({ "X-Protocol-Version": vStr("2025-03-26") }),
        }),
      }),
    },
    "HTTP_ERR",
  );
  const httpRun = interpretWithRegistry(httpProg, registry);
  expect(httpRun.tag).toBe("Ok");
  if (httpRun.tag === "Ok") {
    const tr = httpRun.value.finalWorld.get(TRANSPORT_STATE_KEY) as TransportTwinState;
    expect(tr.httpCalls.length).toBe(1);
    expect(tr.httpCalls[0]!.url).toBe("https://api.example.invalid/.well-known/meta");
    expect(tr.httpCalls[0]!.method).toBe("GET");
    expect(tr.httpCalls[0]!.headers?.["X-Protocol-Version"]).toEqual(vStr("2025-03-26"));
  }

  // 2. Template string literal drop caught cleanly
  const tmplBefore = lowerSourceFilesToFree({
    "fmt.ts": `export function formatBanner(body: string): string {
  return \`[truncated]\\n\${body}\`;
}`,
  });
  const tmplAfter = lowerSourceFilesToFree({
    "fmt.ts": `export function formatBanner(body: string): string {
  return \`\${body}\`;
}`,
  });
  expect(tmplBefore.tag).toBe("Ok");
  expect(tmplAfter.tag).toBe("Ok");
  if (tmplBefore.tag === "Ok" && tmplAfter.tag === "Ok") {
    const bp = tmplBefore.value.procs.find((p) => p.procName === "formatBanner")!;
    const ap = tmplAfter.value.procs.find((p) => p.procName === "formatBanner")!;
    const cmp = compareLoweredProcs(
      tmplBefore.value.irProgram,
      bp.modId,
      bp.procName,
      tmplAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(cmp.tag).toBe("Ok");
    if (cmp.tag === "Ok") {
      expect(cmp.value.diverged).toBe(true);
      expect(cmp.value.reason).toBe("concrete-counterexample");
    }
  }

  // 3. Loop-nested fetch(url, { headers: { ... } }) header drop caught cleanly
  const loopHttpBefore = lowerSourceFilesToFree({
    "discover.ts": `export async function fetchCandidates(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const candidates = [\`\${parsed.origin}/.well-known/a\`, \`\${parsed.origin}/.well-known/b\`];
  for (const endpoint of candidates) {
    await fetch(endpoint, { headers: { "X-Proto": "2025-03", Accept: "application/json" } });
  }
}`,
  });
  const loopHttpAfter = lowerSourceFilesToFree({
    "discover.ts": `export async function fetchCandidates(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  const candidates = [\`\${parsed.origin}/.well-known/a\`, \`\${parsed.origin}/.well-known/b\`];
  for (const endpoint of candidates) {
    await fetch(endpoint, { headers: { Accept: "application/json" } });
  }
}`,
  });
  expect(loopHttpBefore.tag).toBe("Ok");
  expect(loopHttpAfter.tag).toBe("Ok");
  if (loopHttpBefore.tag === "Ok" && loopHttpAfter.tag === "Ok") {
    const bp = loopHttpBefore.value.procs.find((p) => p.procName === "fetchCandidates")!;
    const ap = loopHttpAfter.value.procs.find((p) => p.procName === "fetchCandidates")!;
    const cmp = compareLoweredProcs(
      loopHttpBefore.value.irProgram,
      bp.modId,
      bp.procName,
      loopHttpAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(cmp.tag).toBe("Ok");
    if (cmp.tag === "Ok") {
      expect(cmp.value.diverged).toBe(true);
    }
  }

  // 4. Loop element filter drop caught cleanly via seeded 2-element array probe
  const loopFilterBefore = lowerSourceFilesToFree({
    "media.ts": `export function collectBase64(items: readonly { encoding: string; payload: string }[]) {
  const kept = [];
  for (const item of items) {
    if (item.encoding !== "base64") continue;
    kept.push(item);
  }
  return kept;
}`,
  });
  const loopFilterAfter = lowerSourceFilesToFree({
    "media.ts": `export function collectBase64(items: readonly { encoding: string; payload: string }[]) {
  const kept = [];
  for (const item of items) {
    kept.push(item);
  }
  return kept;
}`,
  });
  expect(loopFilterBefore.tag).toBe("Ok");
  expect(loopFilterAfter.tag).toBe("Ok");
  if (loopFilterBefore.tag === "Ok" && loopFilterAfter.tag === "Ok") {
    const bp = loopFilterBefore.value.procs.find((p) => p.procName === "collectBase64")!;
    const ap = loopFilterAfter.value.procs.find((p) => p.procName === "collectBase64")!;
    const explored = exploreWithLiteralProbes(
      loopFilterBefore.value.irProgram,
      bp.modId,
      bp.procName,
      registry,
    );
    expect(explored.tag).toBe("Ok");
    if (explored.tag === "Ok") {
      expect(explored.value.probeRuns.length).toBeGreaterThanOrEqual(1);
    }
    const cmp = compareLoweredProcs(
      loopFilterBefore.value.irProgram,
      bp.modId,
      bp.procName,
      loopFilterAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(cmp.tag).toBe("Ok");
    if (cmp.tag === "Ok") {
      expect(cmp.value.diverged).toBe(true);
    }
    const cmpConcrete = compareLoweredProcs(
      loopFilterBefore.value.irProgram,
      bp.modId,
      bp.procName,
      loopFilterAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
      { alwaysRunConcreteProbes: true },
    );
    expect(cmpConcrete.tag).toBe("Ok");
    if (cmpConcrete.tag === "Ok") {
      expect(cmpConcrete.value.diverged).toBe(true);
      expect(cmpConcrete.value.reason).toBe("concrete-counterexample");
    }
  }

  // 5. Length-capped template literal truncation with numeric limit param caught cleanly
  const capBefore = lowerSourceFilesToFree({
    "cap.ts": `export function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return \`\${text.slice(0, limit)}\\n[truncated]\`;
}`,
  });
  const capAfter = lowerSourceFilesToFree({
    "cap.ts": `export function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return \`\${text.slice(0, limit)}\`;
}`,
  });
  expect(capBefore.tag).toBe("Ok");
  expect(capAfter.tag).toBe("Ok");
  if (capBefore.tag === "Ok" && capAfter.tag === "Ok") {
    const bp = capBefore.value.procs.find((p) => p.procName === "capText")!;
    const ap = capAfter.value.procs.find((p) => p.procName === "capText")!;
    const cmp = compareLoweredProcs(
      capBefore.value.irProgram,
      bp.modId,
      bp.procName,
      capAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(cmp.tag).toBe("Ok");
    if (cmp.tag === "Ok") {
      expect(cmp.value.diverged).toBe(true);
      expect(cmp.value.reason).toBe("concrete-counterexample");
    }
  }
});

/* REQ-BEH-103: Pure predicate truth-table equivalence proves behavior-preserving refactors (x === "a" || x === "b" <-> new Set(["a", "b"]).has(x)) equivalent with zero false divergence while catching broken predicate regressions with a concrete counterexample. */
test("Cycle 23: pure predicate refactor proven equivalent (0 FP) while broken predicate caught with counterexample", () => {
  const registry = buildFullV2Registry();

  // 1. Equivalent refactor: disjunctive equality chain <-> Set.has
  const predBefore = lowerSourceFilesToFree({
    "pred.ts": `export function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}`,
  });
  const predAfterEquiv = lowerSourceFilesToFree({
    "pred.ts": `const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}`,
  });
  const predAfterIfLadder = lowerSourceFilesToFree({
    "pred.ts": `export function isLocalHost(host: string): boolean {
  if (host === "localhost") return true;
  if (host === "127.0.0.1") return true;
  return host === "::1";
}`,
  });
  const predAfterBroken = lowerSourceFilesToFree({
    "pred.ts": `const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}`,
  });

  expect(predBefore.tag).toBe("Ok");
  expect(predAfterEquiv.tag).toBe("Ok");
  expect(predAfterIfLadder.tag).toBe("Ok");
  expect(predAfterBroken.tag).toBe("Ok");

  if (
    predBefore.tag === "Ok" &&
    predAfterEquiv.tag === "Ok" &&
    predAfterIfLadder.tag === "Ok" &&
    predAfterBroken.tag === "Ok"
  ) {
    const bp = predBefore.value.procs.find((p) => p.procName === "isLocalHost")!;
    const apEq = predAfterEquiv.value.procs.find((p) => p.procName === "isLocalHost")!;
    const apIf = predAfterIfLadder.value.procs.find((p) => p.procName === "isLocalHost")!;
    const apBad = predAfterBroken.value.procs.find((p) => p.procName === "isLocalHost")!;

    // Set.has lowers identically -> structural fast-path returns diverged=false in ~0.01ms
    const equivFast = compareLoweredProcs(
      predBefore.value.irProgram,
      bp.modId,
      bp.procName,
      predAfterEquiv.value.irProgram,
      apEq.modId,
      apEq.procName,
      registry,
    );
    expect(equivFast.tag).toBe("Ok");
    if (equivFast.tag === "Ok") {
      expect(equivFast.value.diverged).toBe(false);
    }

    // Different CFG (`if` ladder vs `||` chain) -> proven equivalent via concrete truth table!
    const equivTruthTable = compareLoweredProcs(
      predBefore.value.irProgram,
      bp.modId,
      bp.procName,
      predAfterIfLadder.value.irProgram,
      apIf.modId,
      apIf.procName,
      registry,
    );
    expect(equivTruthTable.tag).toBe("Ok");
    if (equivTruthTable.tag === "Ok") {
      expect(equivTruthTable.value.diverged).toBe(false);
      expect(equivTruthTable.value.concreteProbesMatched).toBeGreaterThanOrEqual(2);
      expect(equivTruthTable.value.purePredicateVerified).toBe(true);
    }

    const brokenCmp = compareLoweredProcs(
      predBefore.value.irProgram,
      bp.modId,
      bp.procName,
      predAfterBroken.value.irProgram,
      apBad.modId,
      apBad.procName,
      registry,
    );
    expect(brokenCmp.tag).toBe("Ok");
    if (brokenCmp.tag === "Ok") {
      expect(brokenCmp.value.diverged).toBe(true);
      expect(brokenCmp.value.reason).toBe("concrete-counterexample");
      expect(brokenCmp.value.counterexample?.bindings["host"]).toEqual(vStr("::1"));
    }
  }

  // 2. Cycle 23c: Truthy non-empty default binding passes early falsy guards on 2-param functions
  const twoParamBefore = lowerSourceFilesToFree({
    "rel.ts": `export function stripPrefix(text: string, dir: string): string {
  if (!text) return "";
  if (!dir) return text;
  return text.replace(dir, "");
}`,
  });
  const twoParamAfter = lowerSourceFilesToFree({
    "rel.ts": `export function stripPrefix(text: string, dir: string): string {
  if (!text) return "";
  if (!dir) return text;
  if (dir === "/") return text;
  return text.replace(dir, "");
}`,
  });
  expect(twoParamBefore.tag).toBe("Ok");
  expect(twoParamAfter.tag).toBe("Ok");
  if (twoParamBefore.tag === "Ok" && twoParamAfter.tag === "Ok") {
    const bp = twoParamBefore.value.procs.find((p) => p.procName === "stripPrefix")!;
    const ap = twoParamAfter.value.procs.find((p) => p.procName === "stripPrefix")!;
    const cmp = compareLoweredProcs(
      twoParamBefore.value.irProgram,
      bp.modId,
      bp.procName,
      twoParamAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(cmp.tag).toBe("Ok");
    if (cmp.tag === "Ok") {
      // Must NOT falsely clear as pure-predicate-equivalent due to "" default binding!
      expect(cmp.value.diverged).toBe(true);
      expect(cmp.value.purePredicateVerified).toBe(false);
    }
  }

  // 3. Cycle 23c: Lazy concrete probing skips redundant probes on clear symbolic effect diff
  const effBefore = lowerSourceFilesToFree({
    "eff.ts": `export async function saveItem(id: string): Promise<void> {
  await db.insert("items", id);
}`,
  });
  const effAfter = lowerSourceFilesToFree({
    "eff.ts": `export async function saveItem(id: string): Promise<void> {
  await db.insert("items", id);
  await bus.emit("item.saved", id);
}`,
  });
  expect(effBefore.tag).toBe("Ok");
  expect(effAfter.tag).toBe("Ok");
  if (effBefore.tag === "Ok" && effAfter.tag === "Ok") {
    const bp = effBefore.value.procs.find((p) => p.procName === "saveItem")!;
    const ap = effAfter.value.procs.find((p) => p.procName === "saveItem")!;
    const lazyCmp = compareLoweredProcs(
      effBefore.value.irProgram,
      bp.modId,
      bp.procName,
      effAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
    );
    expect(lazyCmp.tag).toBe("Ok");
    if (lazyCmp.tag === "Ok") {
      expect(lazyCmp.value.diverged).toBe(true);
      expect(lazyCmp.value.reason).toBe("symbolic-effect-diff");
      expect(lazyCmp.value.concreteProbesEvaluated).toBe(0);
    }

    const eagerCmp = compareLoweredProcs(
      effBefore.value.irProgram,
      bp.modId,
      bp.procName,
      effAfter.value.irProgram,
      ap.modId,
      ap.procName,
      registry,
      { alwaysRunConcreteProbes: true },
    );
    expect(eagerCmp.tag).toBe("Ok");
    if (eagerCmp.tag === "Ok") {
      expect(eagerCmp.value.diverged).toBe(true);
      expect(eagerCmp.value.concreteProbesEvaluated).toBeGreaterThanOrEqual(1);
    }
  }

  // 4. Cycle 23d: Unchanged-proc structural fast-path (short-circuits line-shifted identical proc,
  //    but NEVER short-circuits an unchanged caller whose `call_internal` callee changed!)
  const fpBefore = lowerSourceFilesToFree({
    "svc.ts": `export class BillingSvc {
  helper(x: string): string {
    return x === "vip" ? "discount" : "standard";
  }
  quote(x: string): string {
    return this.helper(x);
  }
}`,
  });
  const fpAfterShifted = lowerSourceFilesToFree({
    "svc.ts": `// Leading comment shifts line numbers only
export class BillingSvc {
  helper(x: string): string {
    return x === "vip" ? "discount" : "standard";
  }
  quote(x: string): string {
    return this.helper(x);
  }
}`,
  });
  const fpAfterCalleeChanged = lowerSourceFilesToFree({
    "svc.ts": `export class BillingSvc {
  helper(x: string): string {
    return x === "vip" ? "free" : "standard";
  }
  quote(x: string): string {
    return this.helper(x);
  }
}`,
  });
  expect(fpBefore.tag).toBe("Ok");
  expect(fpAfterShifted.tag).toBe("Ok");
  expect(fpAfterCalleeChanged.tag).toBe("Ok");
  if (fpBefore.tag === "Ok" && fpAfterShifted.tag === "Ok" && fpAfterCalleeChanged.tag === "Ok") {
    const bp = fpBefore.value.procs.find((p) => p.procName === "quote")!;
    const apShift = fpAfterShifted.value.procs.find((p) => p.procName === "quote")!;
    const apCallee = fpAfterCalleeChanged.value.procs.find((p) => p.procName === "quote")!;

    const fastRes = compareLoweredProcs(
      fpBefore.value.irProgram,
      bp.modId,
      bp.procName,
      fpAfterShifted.value.irProgram,
      apShift.modId,
      apShift.procName,
      registry,
    );
    expect(fastRes.tag).toBe("Ok");
    if (fastRes.tag === "Ok") {
      expect(fastRes.value.diverged).toBe(false);
      expect(fastRes.value.reason).toBe("identical");
      expect(fastRes.value.structuralFastPath).toBe(true);
      expect(fastRes.value.concreteProbesEvaluated).toBe(0);
    }

    const calleeChangedRes = compareLoweredProcs(
      fpBefore.value.irProgram,
      bp.modId,
      bp.procName,
      fpAfterCalleeChanged.value.irProgram,
      apCallee.modId,
      apCallee.procName,
      registry,
    );
    expect(calleeChangedRes.tag).toBe("Ok");
    if (calleeChangedRes.tag === "Ok") {
      expect(calleeChangedRes.value.structuralFastPath).toBeFalsy();
      expect(calleeChangedRes.value.diverged).toBe(true);
    }
  }
});
