import { describe, expect, it } from "bun:test";
import { extractBehaviorIRFromFiles } from "../src/behavior-engine.ts";
import {
  DEFAULT_V2_PORTS,
  compareLoweredProcs,
  composeHandlerRegistry,
  createCallTwinHandler,
  createSymbolicGuardHandler,
  evalV1Expr,
  extractProcLiteralDomain,
  lowerSourceFilesToFree,
  lowerV1ProcToFree,
  runFree,
  tRec,
  toV2Value,
  traceSignature,
  equalTraceSignatures,
  validateValue,
  vBool,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  wrapFreeProgramForEntity,
  wrapLoweredValueForEntity,
  type EffectHandler,
  type EffectOutcome,
  type TraceStep,
  type Value,
} from "../src/behavior-ir-v2/index.ts";
import {
  linkBehaviorProgram,
  moduleKey,
  type IRModule,
  type IRProc,
} from "../src/graph-evaluator.ts";
import { Ok } from "../src/result.ts";

interface RecordingWorld {
  readonly guardChoices: readonly boolean[];
  readonly guardCursor: number;
  readonly faultOnPort?: string;
  readonly faultOnOp?: string;
}

const makeRecordingHandler = (): EffectHandler<RecordingWorld> => (effect, world) => {
  if (effect.portId === "ext:symbolic_guard") {
    const choice = world.guardChoices[world.guardCursor] ?? false;
    return Ok({
      outcome: { tag: "Ok", value: vBool(choice) },
      nextWorld: { ...world, guardCursor: world.guardCursor + 1 },
    });
  }
  if (
    (world.faultOnPort && effect.portId === world.faultOnPort) &&
    (!world.faultOnOp || effect.operation === world.faultOnOp)
  ) {
    const outcome: EffectOutcome = {
      tag: "Fault",
      fault: vRec({ code: vStr("INJECTED_FAULT"), port: vStr(effect.portId) }),
    };
    return Ok({ outcome, nextWorld: world });
  }
  return Ok({
    outcome: { tag: "Ok", value: vRec({ ok: vBool(true), op: vStr(effect.operation) }) },
    nextWorld: world,
  });
};

function makeModule(file: string, owner: string, procs: Readonly<Record<string, IRProc>>, language: IRModule["language"] = "ts"): IRModule {
  return {
    version: "behavior-ir-v1",
    language,
    file,
    owner,
    initialState: { count: 10, enabled: true, prefix: "svc" },
    procs,
  };
}

describe("BehaviorIR v1 -> v2 lowering", () => {
  it("/* REQ-BEH-098: Lower v1 IRValue, pure expressions, infallible call filtering, and canonical Bun.file <-> Filesystem file_io + DB/emit/clock/http ports */", () => {
    // 1. Lossless toV2Value conversion
    expect(toV2Value(null)).toEqual(vUnit());
    expect(toV2Value(true)).toEqual(vBool(true));
    expect(toV2Value(42)).toEqual(vNum(42));
    expect(toV2Value("hello")).toEqual(vStr("hello"));
    expect(toV2Value({ kind: "sym", name: "req.id" })).toEqual(vUnknown("req.id"));
    expect(toV2Value({ kind: "error", message: "boom" })).toEqual(
      vVariant("Error", vRec({ message: vStr("boom") })),
    );
    expect(
      toV2Value({
        kind: "obj",
        fields: { id: 1, tags: { kind: "arr", items: ["a", "b"] } },
      }),
    ).toEqual(vRec({ id: vNum(1), tags: vList([vStr("a"), vStr("b")]) }));
    expect(toV2Value({ kind: "unknown" })).toEqual(vUnknown());

    // 2. Pure v1 expression evaluation (lit, field, local, prop, obj, arr, not, str_op, subscript, regex_test, bin)
    const fields: Readonly<Record<string, Value>> = {
      limit: vNum(5),
      cfg: vRec({ host: vStr("db.local") }),
    };
    const locals: Readonly<Record<string, Value>> = {
      raw: vStr("  Alpha-42  "),
      items: vList([vStr("x"), vStr("y")]),
      flag: vBool(false),
    };
    expect(
      evalV1Expr(
        { op: "str_op", method: "toLowerCase", target: { op: "str_op", method: "trim", target: { op: "local", name: "raw" }, args: [] }, args: [] },
        fields,
        locals,
        "ts",
      ).value,
    ).toEqual(vStr("alpha-42"));
    expect(
      evalV1Expr(
        { op: "regex_test", pattern: "^[A-Za-z]+-\\d+$", flags: "", arg: { op: "str_op", method: "trim", target: { op: "local", name: "raw" }, args: [] } },
        fields,
        locals,
        "ts",
      ).value,
    ).toEqual(vBool(true));
    expect(
      evalV1Expr(
        { op: "subscript", obj: { op: "local", name: "items" }, key: { op: "lit", value: -1 }, strict: true },
        fields,
        locals,
        "py",
      ).value,
    ).toEqual(vStr("y"));
    expect(
      evalV1Expr(
        { op: "prop", base: { op: "field", name: "cfg" }, name: "host" },
        fields,
        locals,
        "ts",
      ).value,
    ).toEqual(vStr("db.local"));
    expect(
      evalV1Expr(
        { op: "bin", kind: "+", left: { op: "field", name: "limit" }, right: { op: "lit", value: 3 } },
        fields,
        locals,
        "ts",
      ).value,
    ).toEqual(vNum(8));
    expect(
      evalV1Expr(
        { op: "not", arg: { op: "local", name: "flag" } },
        fields,
        locals,
        "ts",
      ).value,
    ).toEqual(vBool(true));

    // 3. Static-cf-filter + pure helper suppression: pure helpers must NOT appear in TraceStep[]
    const pureFilterMod = makeModule("filter.ts", "FilterSvc", {
      run: {
        name: "run",
        owner: "FilterSvc",
        params: ["key"],
        entry: "n0",
        nodes: {
          n0: {
            id: "n0",
            kind: "call_external",
            boundary: "cache.get",
            receiver: "cache",
            method: "get",
            args: [{ op: "local", name: "key" }],
            resultLocal: "hit",
            normalNext: "n1",
            errorNext: "err",
          },
          n1: {
            id: "n1",
            kind: "call_external",
            boundary: "Promise.allSettled",
            receiver: "Promise",
            method: "allSettled",
            args: [],
            normalNext: "n2",
            errorNext: "err",
          },
          n2: {
            id: "n2",
            kind: "call_external",
            boundary: "controller.abort",
            receiver: "controller",
            method: "abort",
            args: [],
            normalNext: "n3",
            errorNext: "err",
          },
          n3: {
            id: "n3",
            kind: "call_external",
            boundary: "emitter.on",
            receiver: "emitter",
            method: "on",
            args: [{ op: "lit", value: "data" }],
            normalNext: "n4",
            errorNext: "err",
          },
          n4: {
            id: "n4",
            kind: "call_external",
            boundary: "ordersRepo.create",
            receiver: "ordersRepo",
            method: "create",
            args: [{ op: "local", name: "key" }],
            normalNext: "n5",
            errorNext: "err",
          },
          n5: {
            id: "n5",
            kind: "call_external",
            boundary: "broker.publish",
            receiver: "broker",
            method: "publish",
            args: [{ op: "lit", value: "orders.created" }],
            normalNext: "n6",
            errorNext: "err",
          },
          n6: {
            id: "n6",
            kind: "call_external",
            boundary: "httpClient.post",
            receiver: "httpClient",
            method: "post",
            args: [{ op: "lit", value: "/api/notify" }],
            normalNext: "n7",
            errorNext: "err",
          },
          n7: {
            id: "n7",
            kind: "call_external",
            boundary: "clock.sleep",
            receiver: "clock",
            method: "sleep",
            args: [{ op: "lit", value: 250 }],
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "lit", value: "done" } },
          err: { id: "err", kind: "exit_error", reason: "failed" },
        },
      },
    });
    const filterProg = linkBehaviorProgram([pureFilterMod]);
    const loweredFilter = lowerV1ProcToFree(filterProg, moduleKey(pureFilterMod), "run", {
      inputs: { key: vStr("ord-1") },
    });
    expect(loweredFilter.tag).toBe("Ok");
    if (loweredFilter.tag === "Ok") {
      const run = runFree(
        loweredFilter.value,
        makeRecordingHandler(),
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(run.tag).toBe("Ok");
      if (run.tag === "Ok") {
        // Only the 4 real I/O ports remain; cache.get, Promise.allSettled, controller.abort, emitter.on dropped
        expect(run.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.insert",
          "emit.publish",
          "ext:http.POST",
          "clock.sleep",
        ]);
        expect(run.value.outcome).toEqual({ kind: "ok", value: vStr("done") });
      }
    }

    // 4. Bun.file / Bun.write <-> Filesystem.* canonical file_io trace equivalence (real TS source via lowerSourceFilesToFree)
    const bunSource = `
export async function syncConfig(path: string, data: string) {
  const f = Bun.file(path);
  const ok = await f.exists();
  const prev = await f.text();
  await Bun.write(path, data);
  return prev;
}
`;
    const fsWrapperSource = `
export async function syncConfig(path: string, data: string) {
  const ok = await Filesystem.exists(path);
  const prev = await Filesystem.readText(path);
  await Filesystem.write(path, data);
  return prev;
}
`;
    const nodeFsSource = `
import * as fs from "node:fs/promises";
export async function syncConfig(path: string, data: string) {
  const ok = await fs.access(path);
  const prev = await fs.readFile(path, "utf-8");
  await fs.writeFile(path, data);
  return prev;
}
`;
    const inputs = { path: vStr("/etc/app/config.json"), data: vStr("{\"v\":2}") };
    const bunLowered = lowerSourceFilesToFree({ "cfg.ts": bunSource }, { inputs, targetProc: "syncConfig" });
    const fsWrapLowered = lowerSourceFilesToFree({ "cfg.ts": fsWrapperSource }, { inputs, targetProc: "syncConfig" });
    const nodeFsLowered = lowerSourceFilesToFree({ "cfg.ts": nodeFsSource }, { inputs, targetProc: "syncConfig" });

    expect(bunLowered.tag).toBe("Ok");
    expect(fsWrapLowered.tag).toBe("Ok");
    expect(nodeFsLowered.tag).toBe("Ok");

    if (bunLowered.tag === "Ok" && fsWrapLowered.tag === "Ok" && nodeFsLowered.tag === "Ok") {
      expect(bunLowered.value.procs.length).toBe(1);
      expect(fsWrapLowered.value.procs.length).toBe(1);
      expect(nodeFsLowered.value.procs.length).toBe(1);

      const handler = makeRecordingHandler();
      const world: RecordingWorld = { guardChoices: [], guardCursor: 0 };
      const rBun = runFree(bunLowered.value.procs[0]!.program, handler, world, { ports: DEFAULT_V2_PORTS });
      const rWrap = runFree(fsWrapLowered.value.procs[0]!.program, handler, world, { ports: DEFAULT_V2_PORTS });
      const rNode = runFree(nodeFsLowered.value.procs[0]!.program, handler, world, { ports: DEFAULT_V2_PORTS });

      expect(rBun.tag).toBe("Ok");
      expect(rWrap.tag).toBe("Ok");
      expect(rNode.tag).toBe("Ok");

      if (rBun.tag === "Ok" && rWrap.tag === "Ok" && rNode.tag === "Ok") {
        const sigBun = traceSignature(rBun.value.outcome, rBun.value.trace);
        const sigWrap = traceSignature(rWrap.value.outcome, rWrap.value.trace);
        const sigNode = traceSignature(rNode.value.outcome, rNode.value.trace);

        expect(rBun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "file_io.exists",
          "file_io.read",
          "file_io.write",
        ]);
        expect(equalTraceSignatures(sigBun, sigWrap)).toBe(true);
        expect(equalTraceSignatures(sigBun, sigNode)).toBe(true);
      }
    }

    // Also verify chained Bun.file(path).json() + Bun.write(handle, data) <-> Filesystem.readJson + Filesystem.write
    const chainedBun = `
export async function updateJson(path: string, data: string) {
  const parsed = await Bun.file(path).json();
  const handle = Bun.file(path);
  await Bun.write(handle, data);
  return parsed;
}
`;
    const chainedFs = `
export async function updateJson(path: string, data: string) {
  const parsed = await Filesystem.readJson(path);
  await Filesystem.write(path, data);
  return parsed;
}
`;
    const chA = lowerSourceFilesToFree({ "j.ts": chainedBun }, { inputs, targetProc: "updateJson" });
    const chB = lowerSourceFilesToFree({ "j.ts": chainedFs }, { inputs, targetProc: "updateJson" });
    expect(chA.tag).toBe("Ok");
    expect(chB.tag).toBe("Ok");
    if (chA.tag === "Ok" && chB.tag === "Ok") {
      const rA = runFree(chA.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rB = runFree(chB.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rB.tag).toBe("Ok");
      if (rA.tag === "Ok" && rB.tag === "Ok") {
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "file_io.read",
          "file_io.write",
        ]);
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rB.value.outcome, rB.value.trace),
          ),
        ).toBe(true);
      }
    }

    // Also verify project-local thin wrapper (via wrapper-equivalence.ts) normalizes to canonical file_io
    const wrapperHelper = `
import * as fs from "node:fs/promises";
export class DiskUtil {
  static async loadText(p: string) {
    return await fs.readFile(p, "utf-8");
  }
}
`;
    const wrapperCaller = `
import { DiskUtil } from "./disk-util";
export async function loadSettings(path: string) {
  return await DiskUtil.loadText(path);
}
`;
    const wrapLowered = lowerSourceFilesToFree(
      { "disk-util.ts": wrapperHelper, "caller.ts": wrapperCaller },
      { inputs: { path: vStr("/etc/settings.toml") }, targetFile: "caller.ts", targetProc: "loadSettings" },
    );
    expect(wrapLowered.tag).toBe("Ok");
    if (wrapLowered.tag === "Ok") {
      expect(wrapLowered.value.procs.length).toBe(1);
      const rW = runFree(
        wrapLowered.value.procs[0]!.program,
        makeRecordingHandler(),
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(rW.tag).toBe("Ok");
      if (rW.tag === "Ok") {
        expect(rW.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["file_io.read"]);
        expect(rW.value.trace[0]!.payload).toEqual(vRec({ path: vStr("/etc/settings.toml") }));
      }
    }

    // Also verify Filesystem.stat + Filesystem.remove vs fs.stat + fs.unlink
    const statRemoveA = `
export async function cleanFile(path: string) {
  await Filesystem.stat(path);
  await Filesystem.remove(path);
}
`;
    const statRemoveB = `
import * as fs from "node:fs/promises";
export async function cleanFile(path: string) {
  await fs.stat(path);
  await fs.unlink(path);
}
`;
    const srA = lowerSourceFilesToFree({ "clean.ts": statRemoveA }, { inputs: { path: vStr("/tmp/x") }, targetProc: "cleanFile" });
    const srB = lowerSourceFilesToFree({ "clean.ts": statRemoveB }, { inputs: { path: vStr("/tmp/x") }, targetProc: "cleanFile" });
    expect(srA.tag).toBe("Ok");
    expect(srB.tag).toBe("Ok");
    if (srA.tag === "Ok" && srB.tag === "Ok") {
      const rA = runFree(srA.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rB = runFree(srB.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rB.tag).toBe("Ok");
      if (rA.tag === "Ok" && rB.tag === "Ok") {
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "file_io.stat",
          "file_io.remove",
        ]);
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rB.value.outcome, rB.value.trace),
          ),
        ).toBe(true);
      }
    }

    // Cycle 22b: Bun.write(p, JSON.stringify(obj, null, 2)) <-> Filesystem.writeJson(p, obj)
    const writeJsonBun = `
export async function saveAuth(p: string, obj: Record<string, unknown>) {
  await Bun.write(p, JSON.stringify(obj, null, 2));
}
`;
    const writeJsonFs = `
export async function saveAuth(p: string, obj: Record<string, unknown>) {
  await Filesystem.writeJson(p, obj);
}
`;
    const wjA = lowerSourceFilesToFree({ "auth.ts": writeJsonBun }, { targetProc: "saveAuth" });
    const wjB = lowerSourceFilesToFree({ "auth.ts": writeJsonFs }, { targetProc: "saveAuth" });
    expect(wjA.tag).toBe("Ok");
    expect(wjB.tag).toBe("Ok");
    if (wjA.tag === "Ok" && wjB.tag === "Ok") {
      const rA = runFree(wjA.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rB = runFree(wjB.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rB.tag).toBe("Ok");
      if (rA.tag === "Ok" && rB.tag === "Ok") {
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["file_io.write"]);
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rB.value.outcome, rB.value.trace),
          ),
        ).toBe(true);
      }
    }

    // Cycle 22b: mimeType -> file_io.stat, readBytes -> file_io.read, writeStream/createWriteStream -> file_io.write
    const extraFileOps = `
export async function handleMedia(p: string, stream: unknown) {
  const bytes = await Filesystem.readBytes(p);
  const mime = Filesystem.mimeType(p);
  await Filesystem.writeStream(p, stream);
  return { bytes, mime };
}
`;
    const extraLowered = lowerSourceFilesToFree({ "media.ts": extraFileOps }, { inputs: { p: vStr("/tmp/a.bin") }, targetProc: "handleMedia" });
    expect(extraLowered.tag).toBe("Ok");
    if (extraLowered.tag === "Ok") {
      const rE = runFree(extraLowered.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rE.tag).toBe("Ok");
      if (rE.tag === "Ok") {
        expect(rE.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "file_io.read",
          "file_io.stat",
          "file_io.write",
        ]);
      }
    }

    // Cycle 22b: Python pure string formatting (`tpl.format(...)`) must NOT emit call_twin steps
    const pyFmt = `
def build_prompt(tpl, system_prompt):
    return tpl.format(system_prompt=system_prompt)
`;
    const pyFmtLowered = lowerSourceFilesToFree({ "fmt.py": pyFmt }, { targetProc: "build_prompt" });
    expect(pyFmtLowered.tag).toBe("Ok");
    if (pyFmtLowered.tag === "Ok") {
      const rFmt = runFree(pyFmtLowered.value.procs[0]!.program, makeRecordingHandler(), { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rFmt.tag).toBe("Ok");
      if (rFmt.tag === "Ok") {
        expect(rFmt.value.trace.length).toBe(0);
      }
    }
  });

  it("/* REQ-BEH-099: Preserve Go errorLocal, TS/Py errorNext catch paths, retry_loop multiplicity, cycle bounds, and ext:symbolic_guard dual-branch exploration */", () => {
    const handler = makeRecordingHandler();

    // 1. Go errorLocal fault binding + `if err != nil` branching from real Go source
    const goSource = `
package orders

type OrderSvc struct {
  db *DB
  bus *Bus
}

func (s *OrderSvc) SaveOrder(id string) error {
  _, err := s.db.Exec("INSERT INTO orders (id) VALUES (?)", id)
  if err != nil {
    s.bus.Publish("orders.failed", id)
    return err
  }
  s.bus.Publish("orders.saved", id)
  return nil
}
`;
    const goLowered = lowerSourceFilesToFree(
      { "orders.go": goSource },
      { inputs: { id: vStr("o-99") }, targetProc: "SaveOrder" },
    );
    expect(goLowered.tag).toBe("Ok");
    if (goLowered.tag === "Ok") {
      expect(goLowered.value.procs.length).toBe(1);
      const prog = goLowered.value.procs[0]!.program;

      const okRun = runFree(prog, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(okRun.tag).toBe("Ok");
      if (okRun.tag === "Ok") {
        expect(okRun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.insert",
          "emit.publish",
        ]);
        const emitPayload = okRun.value.trace[1]!.payload;
        expect(emitPayload.kind === "record" ? emitPayload.fields["channel"] : undefined).toEqual(vStr("orders.saved"));
      }

      const faultRun = runFree(
        prog,
        handler,
        { guardChoices: [], guardCursor: 0, faultOnPort: "db_write" },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(faultRun.tag).toBe("Ok");
      if (faultRun.tag === "Ok") {
        expect(faultRun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.insert",
          "emit.publish",
        ]);
        const emitPayload = faultRun.value.trace[1]!.payload;
        expect(emitPayload.kind === "record" ? emitPayload.fields["channel"] : undefined).toEqual(vStr("orders.failed"));
      }
    }

    // 2. TS errorNext catch path (try/catch -> rollback on fault)
    const tsTryCatch = `
export async function commitTx(id: string) {
  await db.begin();
  try {
    await db.update("UPDATE accounts SET active = 1", id);
    await db.commit();
    return "committed";
  } catch (e) {
    await db.rollback();
    await bus.emit("tx.aborted", id);
    return "rolled_back";
  }
}
`;
    const tsLowered = lowerSourceFilesToFree(
      { "tx.ts": tsTryCatch },
      { inputs: { id: vStr("acc-7") }, targetProc: "commitTx" },
    );
    expect(tsLowered.tag).toBe("Ok");
    if (tsLowered.tag === "Ok") {
      const prog = tsLowered.value.procs[0]!.program;
      const okRun = runFree(prog, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(okRun.tag).toBe("Ok");
      if (okRun.tag === "Ok") {
        expect(okRun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.begin",
          "db_write.update",
          "db_write.commit",
        ]);
        expect(okRun.value.outcome).toEqual({ kind: "ok", value: vStr("committed") });
      }

      const faultRun = runFree(
        prog,
        handler,
        { guardChoices: [], guardCursor: 0, faultOnPort: "db_write", faultOnOp: "update" },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(faultRun.tag).toBe("Ok");
      if (faultRun.tag === "Ok") {
        expect(faultRun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.begin",
          "db_write.update",
          "db_write.rollback",
          "emit.emit",
        ]);
        expect(faultRun.value.outcome).toEqual({ kind: "ok", value: vStr("rolled_back") });
      }
    }

    // 3. Python errorNext try/except catch path
    const pyTryExcept = `
def sync_item(db, bus, item_id):
    try:
        db.execute("INSERT INTO items VALUES (?)", item_id)
        return "ok"
    except Exception:
        bus.publish("items.error", item_id)
        return "recovered"
`;
    const pyLowered = lowerSourceFilesToFree(
      { "sync.py": pyTryExcept },
      { inputs: { item_id: vStr("i-3") }, targetProc: "sync_item" },
    );
    expect(pyLowered.tag).toBe("Ok");
    if (pyLowered.tag === "Ok") {
      const prog = pyLowered.value.procs[0]!.program;
      const faultRun = runFree(
        prog,
        handler,
        { guardChoices: [], guardCursor: 0, faultOnPort: "db_write" },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(faultRun.tag).toBe("Ok");
      if (faultRun.tag === "Ok") {
        expect(faultRun.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "db_write.insert",
          "emit.publish",
        ]);
        expect(faultRun.value.outcome).toEqual({ kind: "ok", value: vStr("recovered") });
      }
    }

    // 4. retry_loop multiplicity + cycle-safe CFG back-edge bound
    const retryMod = makeModule("retry.ts", "RetrySvc", {
      deliver: {
        name: "deliver",
        owner: "RetrySvc",
        params: ["payload"],
        entry: "loop",
        nodes: {
          loop: {
            id: "loop",
            kind: "call_external",
            boundary: "broker.publish",
            receiver: "broker",
            method: "publish",
            args: [{ op: "lit", value: "payments.charge" }, { op: "local", name: "payload" }],
            inLoop: true,
            inRetryLoop: true,
            normalNext: "ok",
            errorNext: "loop",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "lit", value: true } },
        },
      },
    });
    const retryProg = linkBehaviorProgram([retryMod]);
    const loweredRetry = lowerV1ProcToFree(retryProg, moduleKey(retryMod), "deliver", {
      maxVisitPerNode: 3,
    });
    expect(loweredRetry.tag).toBe("Ok");
    if (loweredRetry.tag === "Ok") {
      const faultRun = runFree(
        loweredRetry.value,
        handler,
        { guardChoices: [], guardCursor: 0, faultOnPort: "emit" },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(faultRun.tag).toBe("Ok");
      if (faultRun.tag === "Ok") {
        expect(faultRun.value.trace.length).toBe(3);
        expect(faultRun.value.trace.every((s: TraceStep) => s.multiplicity === "retry_loop")).toBe(true);
      }
    }

    // 5. ext:symbolic_guard emitted on unknown predicate with distinct arm effects (dual-branch exploration)
    //    and NOT emitted when both arms have identical effects
    const symMod = makeModule("sym.ts", "SymSvc", {
      routeAction: {
        name: "routeAction",
        owner: "SymSvc",
        params: ["approved", "id"],
        entry: "b0",
        nodes: {
          b0: {
            id: "b0",
            kind: "branch",
            cond: { op: "local", name: "approved" },
            trueNext: "t1",
            falseNext: "f1",
            site: "if:approved",
          },
          t1: {
            id: "t1",
            kind: "call_external",
            boundary: "ordersRepo.create",
            receiver: "ordersRepo",
            method: "create",
            args: [{ op: "local", name: "id" }],
            normalNext: "okT",
            errorNext: "err",
          },
          f1: {
            id: "f1",
            kind: "call_external",
            boundary: "bus.emit",
            receiver: "bus",
            method: "emit",
            args: [{ op: "lit", value: "orders.rejected" }],
            normalNext: "okF",
            errorNext: "err",
          },
          okT: { id: "okT", kind: "exit_ok", value: { op: "lit", value: "approved" } },
          okF: { id: "okF", kind: "exit_ok", value: { op: "lit", value: "rejected" } },
          err: { id: "err", kind: "exit_error", reason: "fail" },
        },
      },
      noopBranch: {
        name: "noopBranch",
        owner: "SymSvc",
        params: ["verbose"],
        entry: "b0",
        nodes: {
          b0: {
            id: "b0",
            kind: "branch",
            cond: { op: "local", name: "verbose" },
            trueNext: "log1",
            falseNext: "ok",
            site: "if:verbose",
          },
          log1: {
            id: "log1",
            kind: "call_external",
            boundary: "console.log",
            receiver: "console",
            method: "log",
            args: [{ op: "lit", value: "debug" }],
            normalNext: "ok",
            errorNext: "ok",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "lit", value: "ok" } },
        },
      },
    });
    const symProg = linkBehaviorProgram([symMod]);
    const loweredSym = lowerV1ProcToFree(symProg, moduleKey(symMod), "routeAction", {
      inputs: { id: vStr("ord-77") },
    });
    expect(loweredSym.tag).toBe("Ok");
    if (loweredSym.tag === "Ok") {
      const trueBranch = runFree(
        loweredSym.value,
        handler,
        { guardChoices: [true], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      const falseBranch = runFree(
        loweredSym.value,
        handler,
        { guardChoices: [false], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(trueBranch.tag).toBe("Ok");
      expect(falseBranch.tag).toBe("Ok");
      if (trueBranch.tag === "Ok" && falseBranch.tag === "Ok") {
        expect(trueBranch.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "ext:symbolic_guard.branch",
          "db_write.insert",
        ]);
        expect(trueBranch.value.outcome).toEqual({ kind: "ok", value: vStr("approved") });

        expect(falseBranch.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "ext:symbolic_guard.branch",
          "emit.emit",
        ]);
        expect(falseBranch.value.outcome).toEqual({ kind: "ok", value: vStr("rejected") });
      }
    }

    // Identical-effect branch should NOT emit ext:symbolic_guard
    const loweredNoop = lowerV1ProcToFree(symProg, moduleKey(symMod), "noopBranch");
    expect(loweredNoop.tag).toBe("Ok");
    if (loweredNoop.tag === "Ok") {
      const runNoop = runFree(
        loweredNoop.value,
        handler,
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(runNoop.tag).toBe("Ok");
      if (runNoop.tag === "Ok") {
        expect(runNoop.value.trace.length).toBe(0);
      }
    }

    // 6. Cycle 22b: ext:symbolic_guard.branch emits ZERO site/nodeId line-shift artifacts
    const guardBefore = `
export async function decide(flag: boolean, id: string) {
  if (flag) {
    await ordersRepo.create(id);
    return "yes";
  }
  await bus.emit("rejected", id);
  return "no";
}
`;
    const guardShifted = `\n\n\n\n\n\n\n// shifted comment\n${guardBefore}`;
    const gBefore = lowerSourceFilesToFree({ "g.ts": guardBefore }, { inputs: { id: vStr("x1") }, targetProc: "decide" });
    const gShifted = lowerSourceFilesToFree({ "g.ts": guardShifted }, { inputs: { id: vStr("x1") }, targetProc: "decide" });
    expect(gBefore.tag).toBe("Ok");
    expect(gShifted.tag).toBe("Ok");
    if (gBefore.tag === "Ok" && gShifted.tag === "Ok") {
      const r1 = runFree(gBefore.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const r2 = runFree(gShifted.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(r1.tag).toBe("Ok");
      expect(r2.tag).toBe("Ok");
      if (r1.tag === "Ok" && r2.tag === "Ok") {
        const guardStep = r1.value.trace[0]!;
        expect(guardStep.portId).toBe("ext:symbolic_guard");
        expect(guardStep.payload.kind).toBe("record");
        if (guardStep.payload.kind === "record") {
          expect(Object.keys(guardStep.payload.fields)).toEqual(["condition"]);
          expect(guardStep.payload.fields["site"]).toBeUndefined();
          expect(guardStep.payload.fields["nodeId"]).toBeUndefined();
        }
        expect(
          equalTraceSignatures(
            traceSignature(r1.value.outcome, r1.value.trace),
            traceSignature(r2.value.outcome, r2.value.trace),
          ),
        ).toBe(true);
      }
    }

    // 7. Cycle 22b: Python strict subscript (`d["content"]`) emits KeyError fault path while `d.get("content")` does not
    const pyStrictSub = `
def read_content(d):
    return d["content"]
`;
    const pySafeSub = `
def read_content(d):
    return d.get("content")
`;
    const subStrict = lowerSourceFilesToFree({ "sub.py": pyStrictSub }, { targetProc: "read_content" });
    const subSafe = lowerSourceFilesToFree({ "sub.py": pySafeSub }, { targetProc: "read_content" });
    expect(subStrict.tag).toBe("Ok");
    expect(subSafe.tag).toBe("Ok");
    if (subStrict.tag === "Ok" && subSafe.tag === "Ok") {
      const rStrictOk = runFree(subStrict.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rStrictMissing = runFree(subStrict.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rSafeMissing = runFree(subSafe.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });

      expect(rStrictOk.tag).toBe("Ok");
      expect(rStrictMissing.tag).toBe("Ok");
      expect(rSafeMissing.tag).toBe("Ok");
      if (rStrictOk.tag === "Ok" && rStrictMissing.tag === "Ok" && rSafeMissing.tag === "Ok") {
        expect(rStrictOk.value.outcome.kind).toBe("ok");
        expect(rStrictMissing.value.outcome.kind).toBe("fail");
        if (rStrictMissing.value.outcome.kind === "fail") {
          expect(rStrictMissing.value.outcome.error.code).toBe("KeyError");
        }
        expect(rSafeMissing.value.outcome.kind).toBe("ok");
        expect(rSafeMissing.value.trace.length).toBe(0);
      }
    }

    // 8. Cycle 22b: wrapLoweredValueForEntity / wrapFreeProgramForEntity produces record valid against tRec({})
    expect(wrapLoweredValueForEntity(vUnit())).toEqual(vRec({ result: vUnit() }));
    expect(validateValue(wrapLoweredValueForEntity(vStr("ok")), tRec({})).tag).toBe("Ok");
    if (subSafe.tag === "Ok") {
      const wrappedRun = runFree(
        wrapFreeProgramForEntity(subSafe.value.procs[0]!.program),
        handler,
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(wrappedRun.tag).toBe("Ok");
      if (wrappedRun.tag === "Ok" && wrappedRun.value.outcome.kind === "ok") {
        expect(validateValue(wrappedRun.value.outcome.value, tRec({})).tag).toBe("Ok");
      }
    }

    // 9. Cycle 23: Template strings, new URL, Set.has equivalence, bounded loop unrolling, nested HTTP headers, pure .filter/.map, and extractProcLiteralDomain
    // 9a. Template strings preserve literal chunks both symbolically and concretely (TS + Python)
    const tplBefore = `
export function capText(body: string, limit: number): string {
  return \`\${body.slice(0, limit)}\\n[truncated]\`;
}
`;
    const tplRegressed = `
export function capText(body: string, limit: number): string {
  return \`\${body.slice(0, limit)}\`;
}
`;
    const tB = lowerSourceFilesToFree({ "cap.ts": tplBefore }, { targetProc: "capText" });
    const tR = lowerSourceFilesToFree({ "cap.ts": tplRegressed }, { targetProc: "capText" });
    expect(tB.tag).toBe("Ok");
    expect(tR.tag).toBe("Ok");
    if (tB.tag === "Ok" && tR.tag === "Ok") {
      const rB = runFree(tB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rR = runFree(tR.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rR.tag).toBe("Ok");
      if (rB.tag === "Ok" && rR.tag === "Ok") {
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rR.value.outcome, rR.value.trace),
          ),
        ).toBe(false);
      }
    }
    const tConcrete = lowerSourceFilesToFree(
      { "cap.ts": tplBefore },
      { inputBindings: { body: vStr("abcdef"), limit: vNum(3) }, targetProc: "capText" },
    );
    expect(tConcrete.tag).toBe("Ok");
    if (tConcrete.tag === "Ok") {
      const rC = runFree(tConcrete.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rC.tag).toBe("Ok");
      if (rC.tag === "Ok") {
        expect(rC.value.outcome).toEqual({ kind: "ok", value: vStr("abc\n[truncated]") });
      }
    }

    // 9b. new URL(raw) evaluation + Set.has === disjunction equivalence
    const urlSetSrc = `
const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
export function isLocalUrl(raw: string): boolean {
  const u = new URL(raw);
  return LOOPBACK.has(u.hostname);
}
`;
    const urlDisjSrc = `
export function isLocalUrl(raw: string): boolean {
  const u = new URL(raw);
  return u.hostname === "localhost" || u.hostname === "127.0.0.1";
}
`;
    const uA = lowerSourceFilesToFree({ "u.ts": urlSetSrc }, { inputBindings: { raw: vStr("http://localhost:3000/a?x=1") }, targetProc: "isLocalUrl" });
    const uB = lowerSourceFilesToFree({ "u.ts": urlDisjSrc }, { inputBindings: { raw: vStr("http://localhost:3000/a?x=1") }, targetProc: "isLocalUrl" });
    const uExt = lowerSourceFilesToFree({ "u.ts": urlSetSrc }, { inputBindings: { raw: vStr("https://example.test/a") }, targetProc: "isLocalUrl" });
    const uBad = lowerSourceFilesToFree({ "u.ts": urlSetSrc }, { inputBindings: { raw: vStr("not a url") }, targetProc: "isLocalUrl" });
    expect(uA.tag).toBe("Ok");
    expect(uB.tag).toBe("Ok");
    expect(uExt.tag).toBe("Ok");
    expect(uBad.tag).toBe("Ok");
    if (uA.tag === "Ok" && uB.tag === "Ok" && uExt.tag === "Ok" && uBad.tag === "Ok") {
      const rA = runFree(uA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rB = runFree(uB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rE = runFree(uExt.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rBad = runFree(uBad.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rB.tag).toBe("Ok");
      expect(rE.tag).toBe("Ok");
      expect(rBad.tag).toBe("Ok");
      if (rA.tag === "Ok" && rB.tag === "Ok" && rE.tag === "Ok" && rBad.tag === "Ok") {
        expect(rA.value.outcome).toEqual({ kind: "ok", value: vBool(true) });
        expect(rB.value.outcome).toEqual({ kind: "ok", value: vBool(true) });
        expect(rE.value.outcome).toEqual({ kind: "ok", value: vBool(false) });
        expect(rBad.value.outcome.kind).toBe("ok");
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rB.value.outcome, rB.value.trace),
          ),
        ).toBe(true);
      }
      const dom = extractProcLiteralDomain(uA.value.modules[0]!.procs["isLocalUrl"]!);
      expect(dom.hasUrlOps).toBe(true);
      expect(dom.strings).toContain("localhost");
      expect(dom.strings).toContain("127.0.0.1");
    }

    // 9c. Bounded loop unrolling with `if (...) continue` + `out.push(...)` + pure `.filter().map()` + `extractProcLiteralDomain`
    const loopFilterSrc = `
export function collectEncoded(items: Array<{ encoding: string; name: string }>) {
  const out: string[] = [];
  for (const item of items) {
    if (item.encoding !== "base64") continue;
    out.push(item.name);
  }
  return out;
}
export function chainFilter(items: Array<{ active: boolean; id: string }>) {
  return items.filter((x) => x.active).map((x) => x.id);
}
`;
    const seededItems = vList([
      vRec({ encoding: vStr("base64"), name: vStr("img1") }),
      vRec({ encoding: vStr("utf8"), name: vStr("txt2") }),
    ]);
    const loopLowered = lowerSourceFilesToFree(
      { "loop.ts": loopFilterSrc },
      { inputBindings: { items: seededItems }, targetProc: "collectEncoded" },
    );
    expect(loopLowered.tag).toBe("Ok");
    if (loopLowered.tag === "Ok") {
      const rLoop = runFree(loopLowered.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rLoop.tag).toBe("Ok");
      if (rLoop.tag === "Ok") {
        expect(rLoop.value.outcome).toEqual({ kind: "ok", value: vList([vStr("img1")]) });
      }
      const dom = extractProcLiteralDomain(loopLowered.value.modules[0]!.procs["collectEncoded"]!);
      expect(dom.iteratedParams).toEqual(["items"]);
      expect(dom.paramProps["items"]).toEqual(["encoding", "name"]);
      expect(dom.strings).toContain("base64");
    }

    const chainLowered = lowerSourceFilesToFree(
      { "loop.ts": loopFilterSrc },
      {
        inputBindings: {
          items: vList([
            vRec({ active: vBool(true), id: vStr("a") }),
            vRec({ active: vBool(false), id: vStr("b") }),
          ]),
        },
        targetProc: "chainFilter",
      },
    );
    expect(chainLowered.tag).toBe("Ok");
    if (chainLowered.tag === "Ok") {
      const rChain = runFree(chainLowered.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rChain.tag).toBe("Ok");
      if (rChain.tag === "Ok") {
        expect(rChain.value.outcome).toEqual({ kind: "ok", value: vList([vStr("a")]) });
      }
    }

    // 9d. Loop-nested fetch(url, { headers: { ... } }) preserves nested headers in ext:http payload
    const hdrFetchSrc = `
export async function probeUrls(urls: string[], ver: string) {
  for (const url of urls) {
    await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "X-Protocol": ver },
    });
  }
}
`;
    const hdrLowered = lowerSourceFilesToFree(
      { "hdr.ts": hdrFetchSrc },
      { inputBindings: { urls: vList([vStr("https://a.test/m")]), ver: vStr("2025-03") }, targetProc: "probeUrls" },
    );
    expect(hdrLowered.tag).toBe("Ok");
    if (hdrLowered.tag === "Ok") {
      const rHdr = runFree(hdrLowered.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rHdr.tag).toBe("Ok");
      if (rHdr.tag === "Ok") {
        expect(rHdr.value.trace.length).toBe(1);
        const step = rHdr.value.trace[0]!;
        expect(step.portId).toBe("ext:http");
        expect(step.operation).toBe("GET");
        expect(step.payload.kind).toBe("record");
        if (step.payload.kind === "record") {
          expect(step.payload.fields["headers"]).toEqual(
            vRec({ Accept: vStr("application/json"), "X-Protocol": vStr("2025-03") }),
          );
        }
      }
    }

    // 9e. Cycle 23b: dynamic coalesced callee `(opts?.fetchFn ?? makeFetch())(u, { headers })`, flattened `[...new Set([...])]`, and generic stub property read
    const dynFetchSrc = `
export async function probeDyn(base: string, opts?: { fetchFn?: typeof fetch }) {
  const urls = [...new Set([\`\${base}/a\`, \`\${base}/b\`])];
  for (const u of urls) {
    const res = await (opts?.fetchFn ?? makeFetch())(u, {
      headers: { "X-Custom": "v1", Accept: "application/json" },
    });
    if (!res.ok) continue;
    const body = await res.json();
    if (body?.tag === "expected") return body;
  }
  return null;
}
`;
    const dynLowered = lowerSourceFilesToFree(
      { "dyn.ts": dynFetchSrc },
      { inputBindings: { base: vStr("https://api.test") }, targetProc: "probeDyn" },
    );
    expect(dynLowered.tag).toBe("Ok");
    if (dynLowered.tag === "Ok") {
      const rDyn = runFree(
        dynLowered.value.procs[0]!.program,
        handler,
        { guardChoices: [true], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(rDyn.tag).toBe("Ok");
      if (rDyn.tag === "Ok") {
        expect(rDyn.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "ext:http.GET",
          "call_twin.res.json",
          "ext:symbolic_guard.branch",
        ]);
        const httpPayload = rDyn.value.trace[0]!.payload;
        expect(httpPayload.kind).toBe("record");
        if (httpPayload.kind === "record") {
          expect(httpPayload.fields["url"]).toEqual(vStr("https://api.test/a"));
          expect(httpPayload.fields["headers"]).toEqual(
            vRec({ "X-Custom": vStr("v1"), Accept: vStr("application/json") }),
          );
        }
      }
    }

    // 9f. Cycle 23c: push/append preserves vList length & elements (even for unknown args) preventing frozen vList([]) dead-coding AND preserving list-length diffs
    const pyAppendLoopSrc = `
def process_docs(items, db):
    new_docs = []
    for item in items:
        new_docs.append(item)
    if len(new_docs) == 0:
        raise ValueError("empty")
    return db.save(new_docs)
`;
    const pyAppendLowered = lowerSourceFilesToFree(
      { "docs.py": pyAppendLoopSrc },
      { targetProc: "process_docs" },
    );
    const pyAppendEmpty = lowerSourceFilesToFree(
      { "docs.py": pyAppendLoopSrc },
      { inputBindings: { items: vList([]) }, targetProc: "process_docs" },
    );
    expect(pyAppendLowered.tag).toBe("Ok");
    expect(pyAppendEmpty.tag).toBe("Ok");
    if (pyAppendLowered.tag === "Ok" && pyAppendEmpty.tag === "Ok") {
      // Symbolic loop appends 1 element -> len(new_docs) == 1 -> db.save is reached (not dead-coded!)
      const rNonEmpty = runFree(
        pyAppendLowered.value.procs[0]!.program,
        handler,
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      // Empty concrete list -> 0 iterations -> len(new_docs) == 0 -> ValueError path is reached!
      const rEmpty = runFree(
        pyAppendEmpty.value.procs[0]!.program,
        handler,
        { guardChoices: [], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(rNonEmpty.tag).toBe("Ok");
      expect(rEmpty.tag).toBe("Ok");
      if (rNonEmpty.tag === "Ok" && rEmpty.tag === "Ok") {
        expect(rNonEmpty.value.trace.some((s) => s.portId === "db_write")).toBe(true);
        expect(rEmpty.value.outcome.kind).toBe("fail");
      }
    }

    // 9g. Cycle 23c: generic call_twin stub record `{ ok, op/operation }` in branch condition yields symbolic guard (explores BOTH early return and body)
    const stubBranchSrc = `
export function settle(flag: unknown, bus: { emit: (e: string) => void }) {
  if (checkSealed(flag)) return "sealed";
  bus.emit("settled");
  return "done";
}
`;
    const stubLowered = lowerSourceFilesToFree(
      { "settle.ts": stubBranchSrc },
      { targetProc: "settle" },
    );
    expect(stubLowered.tag).toBe("Ok");
    if (stubLowered.tag === "Ok") {
      const rSealed = runFree(
        stubLowered.value.procs[0]!.program,
        handler,
        { guardChoices: [true], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      const rBody = runFree(
        stubLowered.value.procs[0]!.program,
        handler,
        { guardChoices: [false], guardCursor: 0 },
        { ports: DEFAULT_V2_PORTS },
      );
      expect(rSealed.tag).toBe("Ok");
      expect(rBody.tag).toBe("Ok");
      if (rSealed.tag === "Ok" && rBody.tag === "Ok") {
        expect(rSealed.value.outcome).toEqual({ kind: "ok", value: vStr("sealed") });
        expect(rBody.value.outcome).toEqual({ kind: "ok", value: vStr("done") });
        expect(rBody.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "call_twin.checkSealed",
          "ext:symbolic_guard.branch",
          "emit.emit",
        ]);
      }
    }

    // 10. Result ADT errors on missing module / proc (never throws)
    const missingMod = lowerV1ProcToFree(symProg, "missing.ts::Nope", "routeAction");
    expect(missingMod.tag).toBe("Err");
    if (missingMod.tag === "Err") expect(missingMod.error.kind).toBe("ModuleNotFound");

    const missingProc = lowerV1ProcToFree(symProg, moduleKey(symMod), "doesNotExist");
    expect(missingProc.tag).toBe("Err");
    if (missingProc.tag === "Err") expect(missingProc.error.kind).toBe("ProcNotFound");
  });

  it("/* REQ-BEH-106: Evaluate symbolic array callbacks with spread/ternary/block bodies, Python super() + class defaults, uninitialized this/self fields, and canonical JSON file_io.write payloads */", () => {
    const handler = makeRecordingHandler();

    // 1. Symbolic array callbacks (.map/.filter) with object spread, nested call, ternary, and block bodies
    const mapBefore = `
export function enrich(items: Array<{ name: string; active: boolean }>) {
  return items.map((x) => ({ ...x, id: genId(x.name) }));
}
`;
    const mapRenamedParam = `
export function enrich(items: Array<{ name: string; active: boolean }>) {
  return items.map((item) => ({ ...item, id: genId(item.name) }));
}
`;
    const mapChangedCall = `
export function enrich(items: Array<{ name: string; active: boolean }>) {
  return items.map((x) => ({ ...x, id: makeUid(x.name) }));
}
`;
    const mA = lowerSourceFilesToFree({ "m.ts": mapBefore }, { targetProc: "enrich" });
    const mRen = lowerSourceFilesToFree({ "m.ts": mapRenamedParam }, { targetProc: "enrich" });
    const mChg = lowerSourceFilesToFree({ "m.ts": mapChangedCall }, { targetProc: "enrich" });
    expect(mA.tag).toBe("Ok");
    expect(mRen.tag).toBe("Ok");
    expect(mChg.tag).toBe("Ok");
    if (mA.tag === "Ok" && mRen.tag === "Ok" && mChg.tag === "Ok") {
      const rA = runFree(mA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rRen = runFree(mRen.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rChg = runFree(mChg.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rRen.tag).toBe("Ok");
      expect(rChg.tag).toBe("Ok");
      if (rA.tag === "Ok" && rRen.tag === "Ok" && rChg.tag === "Ok") {
        // Rename-invariant on symbolic array (0 FP)
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rRen.value.outcome, rRen.value.trace),
          ),
        ).toBe(true);
        // Inner call change is caught on symbolic array (no opaque pure:items.map collapse)
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rChg.value.outcome, rChg.value.trace),
          ),
        ).toBe(false);
      }
    }

    // Concrete array with spread + block body + ternary
    const blockMapSrc = `
export function tagAll(items: Array<{ kind: string; name: string }>) {
  return items.map((x) => {
    const label = x.kind === "vip" ? "gold" : "std";
    if (!x.name) return { ...x, label, skipped: true };
    return { ...x, label };
  });
}
`;
    const blkConcrete = lowerSourceFilesToFree(
      { "b.ts": blockMapSrc },
      {
        inputBindings: {
          items: vList([
            vRec({ kind: vStr("vip"), name: vStr("alice") }),
            vRec({ kind: vStr("reg"), name: vStr("") }),
          ]),
        },
        targetProc: "tagAll",
      },
    );
    expect(blkConcrete.tag).toBe("Ok");
    if (blkConcrete.tag === "Ok") {
      const rBlk = runFree(blkConcrete.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rBlk.tag).toBe("Ok");
      if (rBlk.tag === "Ok") {
        expect(rBlk.value.outcome).toEqual({
          kind: "ok",
          value: vList([
            vRec({ kind: vStr("vip"), name: vStr("alice"), label: vStr("gold") }),
            vRec({ kind: vStr("reg"), name: vStr(""), label: vStr("std"), skipped: vBool(true) }),
          ]),
        });
      }
    }

    // 2. Python super().__init__(...) + dataclass field defaults + uninitialized this/self field reads
    const pySuperBefore = `
class SubRunner(BaseRunner):
    def __init__(self, callback_manager=None):
        super().__init__()
`;
    const pySuperAfter = `
class SubRunner(BaseRunner):
    def __init__(self, callback_manager=None):
        super().__init__(callback_manager=callback_manager)
`;
    const sB = lowerSourceFilesToFree({ "r.py": pySuperBefore }, { targetProc: "__init__" });
    const sA = lowerSourceFilesToFree({ "r.py": pySuperAfter }, { targetProc: "__init__" });
    expect(sB.tag).toBe("Ok");
    expect(sA.tag).toBe("Ok");
    if (sB.tag === "Ok" && sA.tag === "Ok") {
      const rB = runFree(sB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(sA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok") {
        expect(rB.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["call_twin.super.__init__"]);
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["call_twin.super.__init__"]);
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rA.value.outcome, rA.value.trace),
          ),
        ).toBe(false);
      }
    }

    const dcBefore = `
from dataclasses import dataclass
@dataclass
class Pool:
    q: Queue = Queue()
`;
    const dcAfter = `
from dataclasses import dataclass, field
@dataclass
class Pool:
    q: Queue = field(default_factory=Queue)
`;
    const dB = lowerSourceFilesToFree({ "pool.py": dcBefore }, { targetProc: "__class_fields__" });
    const dA = lowerSourceFilesToFree({ "pool.py": dcAfter }, { targetProc: "__class_fields__" });
    expect(dB.tag).toBe("Ok");
    expect(dA.tag).toBe("Ok");
    if (dB.tag === "Ok" && dA.tag === "Ok") {
      const rB = runFree(dB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(dA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok") {
        expect(rB.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["call_twin.Queue"]);
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["call_twin.field"]);
      }
    }

    // Uninitialized `this._value` / `this.promise` vs `this._promise` / `if not self.is_netmask()`
    const fieldReadSrc = `
export class Holder {
  private _value: string | null = null;
  readOrLoad(repo: { fetch: () => string }) {
    if (!this._value) {
      return repo.fetch();
    }
    return this._value;
  }
  getWrong() {
    return this.promise;
  }
  getRight() {
    return this._promise;
  }
}
`;
    const fLoad = lowerSourceFilesToFree({ "h.ts": fieldReadSrc }, { targetProc: "readOrLoad" });
    const fWrong = lowerSourceFilesToFree({ "h.ts": fieldReadSrc }, { targetProc: "getWrong" });
    const fRight = lowerSourceFilesToFree({ "h.ts": fieldReadSrc }, { targetProc: "getRight" });
    expect(fLoad.tag).toBe("Ok");
    expect(fWrong.tag).toBe("Ok");
    expect(fRight.tag).toBe("Ok");
    if (fLoad.tag === "Ok" && fWrong.tag === "Ok" && fRight.tag === "Ok") {
      const rTrue = runFree(fLoad.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rFalse = runFree(fLoad.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rTrue.tag).toBe("Ok");
      expect(rFalse.tag).toBe("Ok");
      if (rTrue.tag === "Ok" && rFalse.tag === "Ok") {
        // Both branches explored instead of falsely dead-coding on vUnit()!
        expect(rTrue.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "ext:symbolic_guard.branch",
          "db_read.select",
        ]);
        expect(rFalse.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual([
          "ext:symbolic_guard.branch",
        ]);
        expect(rFalse.value.outcome).toEqual({ kind: "ok", value: vUnknown("field:this._value") });
      }
      const rW = runFree(fWrong.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rR = runFree(fRight.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rW.tag).toBe("Ok");
      expect(rR.tag).toBe("Ok");
      if (rW.tag === "Ok" && rR.tag === "Ok") {
        expect(rW.value.outcome).toEqual({ kind: "ok", value: vUnknown("field:this.promise") });
        expect(rR.value.outcome).toEqual({ kind: "ok", value: vUnknown("field:this._promise") });
      }
    }

    // Python `if not self.is_netmask():` explores both branches when `_value = None`
    const pyMaskSrc = `
class NetAddr:
    def __init__(self):
        self._value = None
    def is_netmask(self):
        return self._value is not None
    def parse(self, bus):
        if not self.is_netmask():
            raise ValueError("not mask")
        bus.emit("parsed")
        return self._value
`;
    const pyMaskLowered = lowerSourceFilesToFree({ "net.py": pyMaskSrc }, { targetProc: "parse" });
    expect(pyMaskLowered.tag).toBe("Ok");
    if (pyMaskLowered.tag === "Ok") {
      const rFail = runFree(pyMaskLowered.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rPass = runFree(pyMaskLowered.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rFail.tag).toBe("Ok");
      expect(rPass.tag).toBe("Ok");
      if (rFail.tag === "Ok" && rPass.tag === "Ok") {
        expect(rFail.value.outcome.kind).toBe("fail");
        expect(rPass.value.outcome).toEqual({ kind: "ok", value: vUnknown("field:this._value") });
        expect(rPass.value.trace.some((s) => s.portId === "emit")).toBe(true);
      }
    }

    // 3. General `file_io.write` JSON payload canonicalization (inline literal, mutated local record, intermediate var, Bun.file handle + newline, negative control)
    const jsonPairs: readonly (readonly [string, string, string])[] = [
      [
        "inlineLiteral",
        `export async function save(p: string) { await Bun.write(p, JSON.stringify({ version: 2, ok: true }, null, 2)); }`,
        `export async function save(p: string) { await Filesystem.writeJson(p, { version: 2, ok: true }); }`,
      ],
      [
        "mutatedLocal",
        `export async function save(p: string, v: string) { const rec: Record<string, unknown> = { kind: "cfg" }; rec.version = v; await Bun.write(p, JSON.stringify(rec, null, 2)); }`,
        `export async function save(p: string, v: string) { const rec: Record<string, unknown> = { kind: "cfg" }; rec.version = v; await Filesystem.writeJson(p, rec); }`,
      ],
      [
        "intermediateVar",
        `export async function save(p: string, obj: Record<string, unknown>) { const raw = JSON.stringify(obj, null, 2); await Bun.write(p, raw); }`,
        `export async function save(p: string, obj: Record<string, unknown>) { await Filesystem.writeJson(p, obj); }`,
      ],
      [
        "inlineHandleAndNewline",
        `export async function save(p: string, obj: Record<string, unknown>) { await Bun.write(Bun.file(p), JSON.stringify(obj, null, 2) + "\\n"); }`,
        `export async function save(p: string, obj: Record<string, unknown>) { await Filesystem.writeJson(p, obj); }`,
      ],
    ];
    for (const [_label, beforeSrc, afterSrc] of jsonPairs) {
      const lB = lowerSourceFilesToFree({ "io.ts": beforeSrc }, { targetProc: "save" });
      const lA = lowerSourceFilesToFree({ "io.ts": afterSrc }, { targetProc: "save" });
      expect(lB.tag).toBe("Ok");
      expect(lA.tag).toBe("Ok");
      if (lB.tag === "Ok" && lA.tag === "Ok") {
        const rB = runFree(lB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
        const rA = runFree(lA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
        expect(rB.tag).toBe("Ok");
        expect(rA.tag).toBe("Ok");
        if (rB.tag === "Ok" && rA.tag === "Ok") {
          expect(rB.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["file_io.write"]);
          expect(
            equalTraceSignatures(
              traceSignature(rB.value.outcome, rB.value.trace),
              traceSignature(rA.value.outcome, rA.value.trace),
            ),
          ).toBe(true);
        }
      }
    }

    // Negative control: real JSON payload change MUST still diverge
    const jsonBugBefore = `export async function save(p: string) { await Bun.write(p, JSON.stringify({ version: 1, ok: false })); }`;
    const jsonBugAfter = `export async function save(p: string) { await Filesystem.writeJson(p, { version: 2, ok: true }); }`;
    const jbB = lowerSourceFilesToFree({ "io.ts": jsonBugBefore }, { targetProc: "save" });
    const jbA = lowerSourceFilesToFree({ "io.ts": jsonBugAfter }, { targetProc: "save" });
    expect(jbB.tag).toBe("Ok");
    expect(jbA.tag).toBe("Ok");
    if (jbB.tag === "Ok" && jbA.tag === "Ok") {
      const rB = runFree(jbB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(jbA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok") {
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rA.value.outcome, rA.value.trace),
          ),
        ).toBe(false);
      }
    }

    // 4. Alpha-normalization of bound local variable names in ext:symbolic_guard.branch conditions (0 FP on local rename, while preserving field/operator diffs)
    const goRenameBefore = `
package ch
type Svc struct {
  repo Repo
  bus Bus
}
func (s *Svc) HandleCreate(id string) error {
  existing, err := s.repo.Lookup(id)
  if err != nil {
    return err
  }
  if existing != nil {
    s.bus.Publish("dup", id)
    return nil
  }
  s.bus.Publish("created", id)
  return nil
}
`;
    const goRenameAfter = `
package ch
type Svc struct {
  repo Repo
  bus Bus
}
func (s *Svc) HandleCreate(id string) error {
  foundChannel, err := s.repo.Lookup(id)
  if err != nil {
    return err
  }
  if foundChannel != nil {
    s.bus.Publish("dup", id)
    return nil
  }
  s.bus.Publish("created", id)
  return nil
}
`;
    const goFlippedOp = `
package ch
type Svc struct {
  repo Repo
  bus Bus
}
func (s *Svc) HandleCreate(id string) error {
  foundChannel, err := s.repo.Lookup(id)
  if err != nil {
    return err
  }
  if foundChannel == nil {
    s.bus.Publish("dup", id)
    return nil
  }
  s.bus.Publish("created", id)
  return nil
}
`;
    const gRB = lowerSourceFilesToFree({ "ch.go": goRenameBefore }, { targetProc: "HandleCreate" });
    const gRA = lowerSourceFilesToFree({ "ch.go": goRenameAfter }, { targetProc: "HandleCreate" });
    const gRF = lowerSourceFilesToFree({ "ch.go": goFlippedOp }, { targetProc: "HandleCreate" });
    expect(gRB.tag).toBe("Ok");
    expect(gRA.tag).toBe("Ok");
    expect(gRF.tag).toBe("Ok");
    if (gRB.tag === "Ok" && gRA.tag === "Ok" && gRF.tag === "Ok") {
      const rB = runFree(gRB.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(gRA.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rF = runFree(gRF.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      expect(rF.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok" && rF.tag === "Ok") {
        // Local variable rename `existing -> foundChannel` produces identical symbolic guard payload & trace
        const gStepB = rB.value.trace.find((s) => s.portId === "ext:symbolic_guard");
        const gStepA = rA.value.trace.find((s) => s.portId === "ext:symbolic_guard");
        const gStepF = rF.value.trace.find((s) => s.portId === "ext:symbolic_guard");
        expect(gStepB).toBeDefined();
        expect(gStepA).toBeDefined();
        expect(gStepF).toBeDefined();
        expect(gStepB!.payload).toEqual(gStepA!.payload);
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rA.value.outcome, rA.value.trace),
          ),
        ).toBe(true);
        // Flipping `!=` to `==` produces a distinct symbolic guard condition payload
        expect(gStepB!.payload).not.toEqual(gStepF!.payload);
      }
    }
  });

  it("/* REQ-BEH-107: WorkspaceCapabilityGraph drops proven-pure npm calls and canonicalizes local FS wrappers + unknown OS-root SDKs */", () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const { join } = require("node:path") as typeof import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "aileron-cap-lower-"));
    try {
      mkdirSync(join(dir, "node_modules/pure-math-lib"), { recursive: true });
      mkdirSync(join(dir, "node_modules/@acme/plc-net"), { recursive: true });
      mkdirSync(join(dir, "src/util"), { recursive: true });

      writeFileSync(
        join(dir, "node_modules/pure-math-lib/package.json"),
        JSON.stringify({ name: "pure-math-lib", main: "index.js" }),
      );
      writeFileSync(
        join(dir, "node_modules/pure-math-lib/index.js"),
        `exports.MathKit = { clamp: (x) => Math.max(0, x) };\n`,
      );
      writeFileSync(
        join(dir, "node_modules/@acme/plc-net/package.json"),
        JSON.stringify({ name: "@acme/plc-net", main: "index.js" }),
      );
      writeFileSync(
        join(dir, "node_modules/@acme/plc-net/index.js"),
        `const net = require("node:net");\nexports.PlcWire = { send: (b) => net.connect(502) };\n`,
      );
      writeFileSync(
        join(dir, "src/util/disk-store.ts"),
        `import { writeFile } from "node:fs/promises";\nexport const DiskStore = { write: (p: string, d: string) => writeFile(p, d) };\n`,
      );

      const workerSrc = `
import { MathKit } from "pure-math-lib";
import { PlcWire } from "@acme/plc-net";
import { DiskStore } from "./util/disk-store.ts";

export async function runCycle(path: string, raw: number): Promise<void> {
  const safe = MathKit.clamp(raw);
  await DiskStore.write(path, String(safe));
  await PlcWire.send(String(safe));
}
`;
      const lowered = lowerSourceFilesToFree(
        { "src/worker.ts": workerSrc },
        {
          workspaceRoot: dir,
          targetProc: "runCycle",
          inputs: { path: vStr("/tmp/out.txt"), raw: vNum(7) },
        },
      );
      expect(lowered.tag).toBe("Ok");
      if (lowered.tag === "Ok") {
        const handler = makeRecordingHandler();
        const run = runFree(
          lowered.value.procs[0]!.program,
          handler,
          { guardChoices: [], guardCursor: 0 },
          { ports: DEFAULT_V2_PORTS },
        );
        expect(run.tag).toBe("Ok");
        if (run.tag === "Ok") {
          const ops = run.value.trace.map((s) => `${s.portId}.${s.operation}`);
          // Proven-pure npm `MathKit.clamp` is dropped (0 FP)
          expect(ops.some((o) => o.includes("MathKit"))).toBe(false);
          // Local FS wrapper `DiskStore.write` (even though disk-store.ts is NOT in files map!) lowers to canonical `file_io.write`
          expect(ops).toContain("file_io.write");
          // Unknown proprietary SDK `@acme/plc-net` reaching `node:net` lowers to `emit.send`
          expect(ops).toContain("emit.send");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/* REQ-BEH-110: Inline bounded pure (depth 1-2) and effectful same-module helpers cleanly into caller values and effect traces, and inherit 1-hop callee literal domains */", () => {
    const handler = makeRecordingHandler();

    // 1. Nested expression + depth 1 & depth 2 pure helper inlining: buildGreeting(formatName(x))
    const pureNestedBefore = `
function formatName(raw: string): string {
  return raw.trim().toLowerCase();
}
function buildGreeting(clean: string): string {
  return \`Hello, \${clean}!\`;
}
export function welcome(input: string): string {
  return buildGreeting(formatName(input));
}
export function welcomeDepth2(input: string): string {
  return buildFromRaw(input);
}
function buildFromRaw(raw: string): string {
  const clean = formatName(raw);
  return \`Hello, \${clean}!\`;
}
`;
    const pureNestedBug = `
function formatName(raw: string): string {
  return raw.trim();
}
function buildGreeting(clean: string): string {
  return \`Hello, \${clean}!\`;
}
export function welcome(input: string): string {
  return buildGreeting(formatName(input));
}
export function welcomeDepth2(input: string): string {
  return buildFromRaw(input);
}
function buildFromRaw(raw: string): string {
  const clean = formatName(raw);
  return \`Hello, \${clean}!\`;
}
`;
    const wConcrete = lowerSourceFilesToFree(
      { "greet.ts": pureNestedBefore },
      { inputBindings: { input: vStr("  Alice  ") }, targetProc: "welcome" },
    );
    const wBugConcrete = lowerSourceFilesToFree(
      { "greet.ts": pureNestedBug },
      { inputBindings: { input: vStr("  Alice  ") }, targetProc: "welcome" },
    );
    const wDepth2 = lowerSourceFilesToFree(
      { "greet.ts": pureNestedBefore },
      { inputBindings: { input: vStr("  Bob  ") }, targetProc: "welcomeDepth2" },
    );
    const wSymBefore = lowerSourceFilesToFree({ "greet.ts": pureNestedBefore }, { targetProc: "welcome" });
    const wSymBug = lowerSourceFilesToFree({ "greet.ts": pureNestedBug }, { targetProc: "welcome" });

    expect(wConcrete.tag).toBe("Ok");
    expect(wBugConcrete.tag).toBe("Ok");
    expect(wDepth2.tag).toBe("Ok");
    expect(wSymBefore.tag).toBe("Ok");
    expect(wSymBug.tag).toBe("Ok");
    if (
      wConcrete.tag === "Ok" &&
      wBugConcrete.tag === "Ok" &&
      wDepth2.tag === "Ok" &&
      wSymBefore.tag === "Ok" &&
      wSymBug.tag === "Ok"
    ) {
      const rOk = runFree(wConcrete.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rBug = runFree(wBugConcrete.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rD2 = runFree(wDepth2.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rSB = runFree(wSymBefore.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rSA = runFree(wSymBug.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rOk.tag).toBe("Ok");
      expect(rBug.tag).toBe("Ok");
      expect(rD2.tag).toBe("Ok");
      expect(rSB.tag).toBe("Ok");
      expect(rSA.tag).toBe("Ok");
      if (rOk.tag === "Ok" && rBug.tag === "Ok" && rD2.tag === "Ok" && rSB.tag === "Ok" && rSA.tag === "Ok") {
        expect(rOk.value.outcome).toEqual({ kind: "ok", value: vStr("Hello, alice!") });
        expect(rBug.value.outcome).toEqual({ kind: "ok", value: vStr("Hello, Alice!") });
        expect(rD2.value.outcome).toEqual({ kind: "ok", value: vStr("Hello, bob!") });
        expect(rOk.value.trace.length).toBe(0);
        // Bug inside formatName is caught symbolically at the caller too!
        expect(
          equalTraceSignatures(
            traceSignature(rSB.value.outcome, rSB.value.trace),
            traceSignature(rSA.value.outcome, rSA.value.trace),
          ),
        ).toBe(false);
      }
    }

    // 2. Effectful helper inlining: caller calling sendAuthedRequest(url) surfaces ext:http header drop
    const effBefore = `
async function sendAuthedRequest(url: string, token: string) {
  return await fetch(url, {
    method: "GET",
    headers: { Authorization: token, Accept: "application/json" },
  });
}
export async function syncRemote(endpoint: string, authToken: string) {
  const res = await sendAuthedRequest(endpoint, authToken);
  return res;
}
`;
    const effDroppedHdr = `
async function sendAuthedRequest(url: string, token: string) {
  return await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
}
export async function syncRemote(endpoint: string, authToken: string) {
  const res = await sendAuthedRequest(endpoint, authToken);
  return res;
}
`;
    const eB = lowerSourceFilesToFree(
      { "net.ts": effBefore },
      { inputBindings: { endpoint: vStr("https://api.test/v1"), authToken: vStr("Bearer tok") }, targetProc: "syncRemote" },
    );
    const eA = lowerSourceFilesToFree(
      { "net.ts": effDroppedHdr },
      { inputBindings: { endpoint: vStr("https://api.test/v1"), authToken: vStr("Bearer tok") }, targetProc: "syncRemote" },
    );
    expect(eB.tag).toBe("Ok");
    expect(eA.tag).toBe("Ok");
    if (eB.tag === "Ok" && eA.tag === "Ok") {
      const rB = runFree(eB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(eA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok") {
        expect(rB.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["ext:http.GET"]);
        expect(rA.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["ext:http.GET"]);
        const hdrsB = rB.value.trace[0]!.payload.kind === "record" ? rB.value.trace[0]!.payload.fields["headers"] : undefined;
        expect(hdrsB).toEqual(vRec({ Authorization: vStr("Bearer tok"), Accept: vStr("application/json") }));
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rA.value.outcome, rA.value.trace),
          ),
        ).toBe(false);
      }
    }

    // 3. extractProcLiteralDomain optionally inherits 1-hop direct callee literals & param properties
    const domSrc = `
function isPremium(u: { tier: string }): boolean {
  return u.tier === "gold" || u.tier === "platinum";
}
export function checkAccess(user: { tier: string }): boolean {
  return isPremium(user);
}
`;
    const domLowered = lowerSourceFilesToFree({ "dom.ts": domSrc }, { targetProc: "checkAccess" });
    expect(domLowered.tag).toBe("Ok");
    if (domLowered.tag === "Ok") {
      const mod = domLowered.value.modules[0]!;
      const dom = extractProcLiteralDomain(
        mod.procs["checkAccess"]!,
        domLowered.value.irProgram,
        moduleKey(mod),
      );
      expect(dom.strings).toContain("gold");
      expect(dom.strings).toContain("platinum");
      expect(dom.paramProps["user"]).toEqual(["tier"]);
    }
  });

  it("/* REQ-BEH-111: Guard direct and mutual recursion via callStack without hanging, and prove inline-vs-extracted pure and branching helpers equivalent with zero refactor FP */", () => {
    const handler = makeRecordingHandler();

    // 1. Direct & mutual recursion (f -> g -> f) terminate cleanly via callStack guard
    const recSrc = `
export function directRec(n: number): number {
  if (n <= 0) return 0;
  return directRec(n - 1);
}
export function ping(x: number): number {
  if (x <= 0) return 1;
  return pong(x - 1);
}
function pong(y: number): number {
  return ping(y - 1);
}
`;
    const rDirect = lowerSourceFilesToFree({ "rec.ts": recSrc }, { targetProc: "directRec" });
    const rMutual = lowerSourceFilesToFree({ "rec.ts": recSrc }, { targetProc: "ping" });
    expect(rDirect.tag).toBe("Ok");
    expect(rMutual.tag).toBe("Ok");
    if (rDirect.tag === "Ok" && rMutual.tag === "Ok") {
      const runD = runFree(rDirect.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const runM = runFree(rMutual.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(runD.tag).toBe("Ok");
      expect(runM.tag).toBe("Ok");
      if (runD.tag === "Ok" && runM.tag === "Ok") {
        // Recursive back-edge falls back cleanly to call_twin without infinite recursion
        expect(runD.value.trace.some((s) => s.portId === "call_twin")).toBe(true);
        expect(runM.value.trace.some((s) => s.portId === "call_twin")).toBe(true);
      }
    }

    // 2. Extracted pure helper refactor (inline vs extracted function with renamed param & local) -> 0 FP!
    const inlinePure = `
export function normalizeGreeting(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  return \`Hi \${cleaned}\`;
}
`;
    const extractedPure = `
function cleanText(s: string): string {
  const t = s.trim();
  return t.toLowerCase();
}
export function normalizeGreeting(raw: string): string {
  const cleaned = cleanText(raw);
  return \`Hi \${cleaned}\`;
}
`;
    const pInline = lowerSourceFilesToFree({ "ref.ts": inlinePure }, { targetProc: "normalizeGreeting" });
    const pExtract = lowerSourceFilesToFree({ "ref.ts": extractedPure }, { targetProc: "normalizeGreeting" });
    expect(pInline.tag).toBe("Ok");
    expect(pExtract.tag).toBe("Ok");
    if (pInline.tag === "Ok" && pExtract.tag === "Ok") {
      const rI = runFree(pInline.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rE = runFree(pExtract.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rI.tag).toBe("Ok");
      expect(rE.tag).toBe("Ok");
      if (rI.tag === "Ok" && rE.tag === "Ok") {
        expect(
          equalTraceSignatures(
            traceSignature(rI.value.outcome, rI.value.trace),
            traceSignature(rE.value.outcome, rE.value.trace),
          ),
        ).toBe(true);
      }
    }

    // 3. Extracted branching effectful helper with renamed parameter -> identical guard condition & trace (0 FP!)
    const inlineBranch = `
export function dispatchIfReady(status: string, bus: { emit: (e: string) => void }) {
  if (status === "ready") {
    bus.emit("go");
    return "sent";
  }
  return "skip";
}
`;
    const extractedBranch = `
function maybeEmit(s: string, b: { emit: (e: string) => void }) {
  if (s === "ready") {
    b.emit("go");
    return "sent";
  }
  return "skip";
}
export function dispatchIfReady(status: string, bus: { emit: (e: string) => void }) {
  return maybeEmit(status, bus);
}
`;
    const bInline = lowerSourceFilesToFree({ "br.ts": inlineBranch }, { targetProc: "dispatchIfReady" });
    const bExtract = lowerSourceFilesToFree({ "br.ts": extractedBranch }, { targetProc: "dispatchIfReady" });
    expect(bInline.tag).toBe("Ok");
    expect(bExtract.tag).toBe("Ok");
    if (bInline.tag === "Ok" && bExtract.tag === "Ok") {
      for (const choice of [true, false] as const) {
        const rI = runFree(bInline.value.procs[0]!.program, handler, { guardChoices: [choice], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
        const rE = runFree(bExtract.value.procs[0]!.program, handler, { guardChoices: [choice], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
        expect(rI.tag).toBe("Ok");
        expect(rE.tag).toBe("Ok");
        if (rI.tag === "Ok" && rE.tag === "Ok") {
          expect(
            equalTraceSignatures(
              traceSignature(rI.value.outcome, rI.value.trace),
              traceSignature(rE.value.outcome, rE.value.trace),
            ),
          ).toBe(true);
        }
      }
    }

    // 4. Soundness: symbolic-branch helper inside expression does NOT collapse outer guard;
    //    symbolic-branch identity helper preserves call_twin; call_twin-only helper is NOT inlined into caller
    const symBranchHelperSrc = `
function isCancelCode(cp: number): boolean {
  if (cp === 24) {
    // identical-arm or symbolic branch
  }
  return false;
}
export function scanToken(bel: boolean, cp: number, bus: { emit: (e: string) => void }): string {
  if (bel || isCancelCode(cp)) {
    bus.emit("stop");
    return "stopped";
  }
  return "continue";
}
`;
    const symBrLowered = lowerSourceFilesToFree({ "scan.ts": symBranchHelperSrc }, { targetProc: "scanToken" });
    expect(symBrLowered.tag).toBe("Ok");
    if (symBrLowered.tag === "Ok") {
      const rTrue = runFree(symBrLowered.value.procs[0]!.program, handler, { guardChoices: [true], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rFalse = runFree(symBrLowered.value.procs[0]!.program, handler, { guardChoices: [false], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rTrue.tag).toBe("Ok");
      expect(rFalse.tag).toBe("Ok");
      if (rTrue.tag === "Ok" && rFalse.tag === "Ok") {
        // Outer symbolic guard is preserved (not collapsed to false!)
        expect(rTrue.value.trace[0]?.portId).toBe("ext:symbolic_guard");
        expect(rTrue.value.outcome).toEqual({ kind: "ok", value: vStr("stopped") });
        expect(rFalse.value.outcome).toEqual({ kind: "ok", value: vStr("continue") });
      }
    }

    // Statement-level symbolic-branch identity helper (e.g. schema mutator returning arg) preserves call_twin diff
    const schemaA = `
function openEnum(s: Record<string, unknown>) {
  if (!isObject(s)) return s;
  return s;
}
export function buildSchema(def: Record<string, unknown>) {
  return openEnum(def);
}
`;
    const schemaB = `
function openEnum(s: Record<string, unknown>) {
  if (!isObject(s)) return s;
  return s;
}
function acceptMedia(s: Record<string, unknown>) {
  if (!isObject(s)) return s;
  return s;
}
export function buildSchema(def: Record<string, unknown>) {
  const s1 = openEnum(def);
  return acceptMedia(s1);
}
`;
    const scA = lowerSourceFilesToFree({ "sc.ts": schemaA }, { targetProc: "buildSchema" });
    const scB = lowerSourceFilesToFree({ "sc.ts": schemaB }, { targetProc: "buildSchema" });
    expect(scA.tag).toBe("Ok");
    expect(scB.tag).toBe("Ok");
    if (scA.tag === "Ok" && scB.tag === "Ok") {
      const rA = runFree(scA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rB = runFree(scB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rA.tag).toBe("Ok");
      expect(rB.tag).toBe("Ok");
      if (rA.tag === "Ok" && rB.tag === "Ok") {
        expect(
          equalTraceSignatures(
            traceSignature(rA.value.outcome, rA.value.trace),
            traceSignature(rB.value.outcome, rB.value.trace),
          ),
        ).toBe(false);
      }
    }

    // Multi-step call_twin-only helper is NOT inlined into caller (internal opaque refactor stays isolated -> 0 FP)
    const opaqueHelperBefore = `
function repairEntries(items: unknown) {
  const a = extLibA.prepare(items);
  return extLibB.finalize(a);
}
export function runPipeline(items: unknown) {
  return repairEntries(items);
}
`;
    const opaqueHelperRefactored = `
function repairEntries(items: unknown) {
  const a = extLibC.cloneAndPrepare(items);
  return extLibB.finalize(a);
}
export function runPipeline(items: unknown) {
  return repairEntries(items);
}
`;
    const opB = lowerSourceFilesToFree({ "pipe.ts": opaqueHelperBefore }, { targetProc: "runPipeline" });
    const opA = lowerSourceFilesToFree({ "pipe.ts": opaqueHelperRefactored }, { targetProc: "runPipeline" });
    expect(opB.tag).toBe("Ok");
    expect(opA.tag).toBe("Ok");
    if (opB.tag === "Ok" && opA.tag === "Ok") {
      const rB = runFree(opB.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      const rA = runFree(opA.value.procs[0]!.program, handler, { guardChoices: [], guardCursor: 0 }, { ports: DEFAULT_V2_PORTS });
      expect(rB.tag).toBe("Ok");
      expect(rA.tag).toBe("Ok");
      if (rB.tag === "Ok" && rA.tag === "Ok") {
        // Caller sees canonical call_twin.<module>.repairEntries instead of leaking internal call_twin steps
        expect(rB.value.trace.map((s) => `${s.portId}.${s.operation}`)).toEqual(["call_twin.<module>.repairEntries"]);
        expect(
          equalTraceSignatures(
            traceSignature(rB.value.outcome, rB.value.trace),
            traceSignature(rA.value.outcome, rA.value.trace),
          ),
        ).toBe(true);
      }
    }
  });

  it("/* REQ-BEH-113: Explore nested depth-3 guard branches via BFS prefixes and preserve pure-call argument signatures */", () => {
    // 1. Depth-3 nested branch behind an early-return guard + outer condition
    const deepBefore = `
export function sanitize(input: string, skipFast: boolean, isEsc: boolean, code: number) {
  if (skipFast) return "fast";
  if (isEsc) {
    sink.write(input);
  }
  return "done";
}
`;
    const deepAfter = `
export function sanitize(input: string, skipFast: boolean, isEsc: boolean, code: number) {
  if (skipFast) return "fast";
  if (isEsc) {
    if (code !== 90) {
      sink.write(input);
    }
  }
  return "done";
}
`;
    const dbRes = extractBehaviorIRFromFiles({ "term.ts": deepBefore });
    const daRes = extractBehaviorIRFromFiles({ "term.ts": deepAfter });
    expect(dbRes.tag).toBe("Ok");
    expect(daRes.tag).toBe("Ok");
    if (dbRes.tag === "Ok" && daRes.tag === "Ok") {
      const bp = linkBehaviorProgram(dbRes.value);
      const ap = linkBehaviorProgram(daRes.value);
      const modId = [...ap.modules.keys()][0]!;
      const regRes = composeHandlerRegistry([
        createSymbolicGuardHandler(),
        createCallTwinHandler(),
      ]);
      expect(regRes.tag).toBe("Ok");
      if (regRes.tag !== "Ok") return;
      const cmp = compareLoweredProcs(bp, modId, "sanitize", ap, modId, "sanitize", regRes.value, {
        maxProfiles: 32,
        traceOptions: { excludeSymbolicGuards: false },
      });
      expect(cmp.tag).toBe("Ok");
      if (cmp.tag === "Ok") {
        expect(cmp.value.diverged).toBe(true);
      }
    }

    // 2. Pure-call argument signature change (`json.dumps(x)` -> `json.dumps(x, ensure_ascii=False)`)
    const pyBefore = `
import json
def format_doc(data):
    out = json.dumps(data)
    return out
`;
    const pyAfter = `
import json
def format_doc(data, ensure_ascii=False):
    out = json.dumps(data, ensure_ascii=ensure_ascii)
    return out
`;
    const pbRes = extractBehaviorIRFromFiles({ "reader.py": pyBefore });
    const paRes = extractBehaviorIRFromFiles({ "reader.py": pyAfter });
    expect(pbRes.tag).toBe("Ok");
    expect(paRes.tag).toBe("Ok");
    if (pbRes.tag === "Ok" && paRes.tag === "Ok") {
      const bp = linkBehaviorProgram(pbRes.value);
      const ap = linkBehaviorProgram(paRes.value);
      const modId = [...ap.modules.keys()][0]!;
      const regRes = composeHandlerRegistry([
        createSymbolicGuardHandler(),
        createCallTwinHandler(),
      ]);
      expect(regRes.tag).toBe("Ok");
      if (regRes.tag !== "Ok") return;
      const cmp = compareLoweredProcs(bp, modId, "format_doc", ap, modId, "format_doc", regRes.value, {
        maxProfiles: 16,
        traceOptions: { excludeSymbolicGuards: false },
      });
      expect(cmp.tag).toBe("Ok");
      if (cmp.tag === "Ok") {
        expect(cmp.value.diverged).toBe(true);
      }
    }
  });
});
