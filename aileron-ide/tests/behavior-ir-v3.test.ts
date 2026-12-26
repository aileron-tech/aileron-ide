import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachProgramMerkles,
  bootstrapProdWorldFromSpans,
  canonicalProcFingerprintV3,
  classifyFileIoEquivalence,
  evaluateProdDriftDelta,
  evaluateV3GateFromWire,
  evaluateV3ProgramPair,
  formatV3GateFeedback,
  isCanonicalIoEquivalent,
  joinDecisionTiers,
  linkV3Program,
  loadProdWorldProfile,
  parseBehaviorIRWire,
  partitionChangedProcs,
  serializeV3Type,
  shouldEmitHookOutput,
  shouldInlinePair,
  tBool,
  tList,
  tNum,
  tRec,
  tRef,
  tStr,
  tSum,
  tUnit,
  tUnknown,
  toLegacyGateDecision,
  vBool,
  vHandle,
  vList,
  vNum,
  vRec,
  vStr,
  vUnit,
  vUnknown,
  vVariant,
  v3VerdictToLegacyGateResult,
  validateAgainstDeltaContract,
  validateV3Value,
  type DeltaContract,
  type ProdWorldProfile,
  type V3Module,
  type V3Node,
  type V3Proc,
} from "../src/behavior-ir-v3/index.ts";
import { evaluatePreWriteBehavioralGateFromIR } from "../src/behavioral-pre-write-gate.ts";
import type { IRModule } from "../src/graph-evaluator.ts";

function makeV3Mod(
  file: string,
  owner: string,
  procs: Readonly<Record<string, V3Proc>>,
  language: V3Module["language"] = "ts",
): V3Module {
  return {
    version: "behavior-ir-v3",
    language,
    file,
    owner,
    status: "extracted",
    initialState: {},
    procs,
  };
}

function makeV3Proc(
  name: string,
  owner: string,
  params: readonly string[],
  entry: string,
  nodes: Readonly<Record<string, V3Node>>,
  extra: Partial<Pick<V3Proc, "isAsync" | "isExported">> = {},
): V3Proc {
  return {
    name,
    owner,
    params,
    status: "extracted",
    entry,
    nodes,
    ...extra,
  };
}

describe("BehaviorIR v3 - tUnknown() Top-Type Soundness (PROD-P2-1)", () => {
  test("every V3Value kind inhabits tUnknown() directly and via tRef", () => {
    const registry = { AnyPayload: tUnknown() };
    const samples = [
      vUnit(),
      vBool(true),
      vNum(42),
      vStr("hello"),
      vRec({ a: vNum(1), nested: vList([vStr("x")]) }),
      vList([vBool(false), vUnit()]),
      vVariant("Some", vStr("ok")),
      vHandle("file_path", vStr("/tmp/a.json")),
      vUnknown("symbolic_arg"),
    ];

    expect(serializeV3Type(tUnknown())).toBe("unknown");
    for (const sample of samples) {
      expect(validateV3Value(sample, tUnknown()).tag).toBe("Ok");
      expect(validateV3Value(sample, tRef("AnyPayload"), registry).tag).toBe("Ok");
    }
  });

  test("concrete types reject mismatched values and strictSymbolic rejects vUnknown against concrete types", () => {
    const recType = tRec({ id: tStr(), count: tNum(), meta: tUnknown() });
    expect(
      validateV3Value(vRec({ id: vStr("o1"), count: vNum(2), meta: vBool(true) }), recType).tag,
    ).toBe("Ok");

    const badField = validateV3Value(
      vRec({ id: vNum(123), count: vNum(2), meta: vUnit() }),
      recType,
    );
    expect(badField.tag).toBe("Err");
    if (badField.tag === "Err") {
      expect(badField.error.kind).toBe("TypeMismatch");
    }

    const symAgainstStrStrict = validateV3Value(vUnknown("x"), tStr(), {}, "$", {
      strictSymbolic: true,
    });
    expect(symAgainstStrStrict.tag).toBe("Err");

    const symAgainstUnknownStrict = validateV3Value(vUnknown("x"), tUnknown(), {}, "$", {
      strictSymbolic: true,
    });
    expect(symAgainstUnknownStrict.tag).toBe("Ok");

    const cyclic = validateV3Value(vStr("a"), tRef("Loop"), { Loop: tRef("Loop") });
    expect(cyclic.tag).toBe("Err");
    if (cyclic.tag === "Err") {
      expect(cyclic.error.kind).toBe("CyclicTypeRef");
    }

    const sumRes = validateV3Value(
      vVariant("Missing", vUnit()),
      tSum({ Ok: tBool(), Err: tStr() }),
    );
    expect(sumRes.tag).toBe("Err");
    if (sumRes.tag === "Err") {
      expect(sumRes.error.kind).toBe("UnknownVariant");
    }

    expect(validateV3Value(vList([vNum(1), vStr("bad")]), tList(tNum())).tag).toBe("Err");
  });
});

describe("BehaviorIR v3 - Canonical Merkle Fingerprints & O(1) Fast-Path", () => {
  test("canonicalProcFingerprintV3 is invariant to site line numbers, node IDs, and bound local renaming", () => {
    const p1 = makeV3Proc("compute", "Svc", ["input"], "n_start", {
      n_start: {
        id: "n_start",
        kind: "assign",
        scope: "local",
        target: "tmpVal",
        expr: { op: "bin", kind: "+", left: { op: "local", name: "input" }, right: { op: "lit", value: 1 } },
        next: "n_br",
      },
      n_br: {
        id: "n_br",
        kind: "branch",
        cond: { op: "bin", kind: ">", left: { op: "local", name: "tmpVal" }, right: { op: "lit", value: 0 } },
        trueNext: "n_ok",
        falseNext: "n_err",
        site: "svc.ts:L12",
      },
      n_ok: { id: "n_ok", kind: "exit_ok", value: { op: "local", name: "tmpVal" } },
      n_err: { id: "n_err", kind: "exit_error", reason: "invalid" },
    });

    const p2 = makeV3Proc("compute", "Svc", ["input"], "entry_0", {
      entry_0: {
        id: "entry_0",
        kind: "assign",
        scope: "local",
        target: "renamedCounter",
        expr: { op: "bin", kind: "+", left: { op: "local", name: "input" }, right: { op: "lit", value: 1 } },
        next: "check_1",
      },
      check_1: {
        id: "check_1",
        kind: "branch",
        cond: { op: "bin", kind: ">", left: { op: "local", name: "renamedCounter" }, right: { op: "lit", value: 0 } },
        trueNext: "done_2",
        falseNext: "fail_3",
        site: "svc.ts:L299",
      },
      done_2: { id: "done_2", kind: "exit_ok", value: { op: "local", name: "renamedCounter" } },
      fail_3: { id: "fail_3", kind: "exit_error", reason: "invalid" },
    });

    expect(canonicalProcFingerprintV3(p1)).toBe(canonicalProcFingerprintV3(p2));

    const bProg = attachProgramMerkles(linkV3Program([makeV3Mod("src/svc.ts", "Svc", { compute: p1 })]));
    const aProg = attachProgramMerkles(linkV3Program([makeV3Mod("src/svc.ts", "Svc", { compute: p2 })]));
    const part = partitionChangedProcs(bProg, aProg);
    expect(part.unchanged.length).toBe(1);
    expect(part.changed.length).toBe(0);

    const verdictRes = evaluateV3ProgramPair(bProg, aProg, {
      editedFile: "src/svc.ts",
      surface: "hook",
    });
    expect(verdictRes.tag).toBe("Ok");
    if (verdictRes.tag === "Ok") {
      expect(verdictRes.value.tier).toBe("ALLOW");
      expect(verdictRes.value.stats.merkleFastPathSkipped).toBe(1);
    }
  });
});

describe("BehaviorIR v3 - Asymmetric Helper Inlining 0-FP (llama_index@ce1c7bce3c)", () => {
  test("collapses asymmetric helper pair to canonical call_twin on BOTH sides with 0 FP on caller", () => {
    const chatProc = makeV3Proc("chat", "ContextChatEngine", ["message"], "call_helper", {
      call_helper: {
        id: "call_helper",
        kind: "internal_call",
        proc: "_get_prefix_messages_with_context",
        args: [{ op: "local", name: "message" }],
        resultLocal: "prefix",
        multiplicity: "once",
        normalNext: "ok",
        errorNext: "err",
      },
      ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "prefix" } },
      err: { id: "err", kind: "exit_error", reason: "throw" },
    });

    // Before: pure helper (0 call_twin -> eligible)
    const beforeHelper = makeV3Proc(
      "_get_prefix_messages_with_context",
      "ContextChatEngine",
      ["message"],
      "ok",
      {
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: { op: "bin", kind: "+", left: { op: "lit", value: "ctx:" }, right: { op: "local", name: "message" } },
        },
      },
    );

    // After: refactored helper delegates to opaque call_twin (1 call_twin, 0 canonical IO -> ineligible)
    const afterHelper = makeV3Proc(
      "_get_prefix_messages_with_context",
      "ContextChatEngine",
      ["message"],
      "c1",
      {
        c1: {
          id: "c1",
          kind: "effect_call",
          boundary: "contextBuilder.formatPrefix",
          receiver: "contextBuilder",
          method: "formatPrefix",
          args: [{ op: "local", name: "message" }],
          resultLocal: "res",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "res" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      },
    );

    const beforeMod = makeV3Mod(
      "llama_index/chat_engine/context.py",
      "ContextChatEngine",
      {
        chat: chatProc,
        _get_prefix_messages_with_context: beforeHelper,
      },
      "py",
    );
    const afterMod = makeV3Mod(
      "llama_index/chat_engine/context.py",
      "ContextChatEngine",
      {
        chat: chatProc,
        _get_prefix_messages_with_context: afterHelper,
      },
      "py",
    );

    const beforeProg = linkV3Program([beforeMod]);
    const afterProg = linkV3Program([afterMod]);

    const decision = shouldInlinePair(
      {
        mod: beforeMod,
        proc: beforeHelper,
        key: "llama_index/chat_engine/context.py::ContextChatEngine::_get_prefix_messages_with_context",
      },
      {
        mod: afterMod,
        proc: afterHelper,
        key: "llama_index/chat_engine/context.py::ContextChatEngine::_get_prefix_messages_with_context",
      },
      beforeProg,
      afterProg,
    );
    expect(decision.inline).toBe(false);
    expect(decision.asymmetricPrevented).toBe(true);

    const verdictRes = evaluateV3ProgramPair(beforeProg, afterProg, {
      editedFile: "llama_index/chat_engine/context.py",
      surface: "hook",
      maxInlineDepth: 2,
    });
    expect(verdictRes.tag).toBe("Ok");
    if (verdictRes.tag === "Ok") {
      expect(verdictRes.value.stats.asymmetricInlinesPrevented).toBeGreaterThanOrEqual(1);
      // Caller `chat` MUST have ZERO false-positive findings!
      const chatFindings = verdictRes.value.findings.filter((f) => f.procName === "chat");
      expect(chatFindings.length).toBe(0);
    }

    // Verifier Amendment #4: one-sided opaque call_twin helper boundary is explicit
    const oneSidedOpaque = shouldInlinePair(
      null,
      {
        mod: afterMod,
        proc: afterHelper,
        key: "llama_index/chat_engine/context.py::ContextChatEngine::_get_prefix_messages_with_context",
      },
      beforeProg,
      afterProg,
    );
    expect(oneSidedOpaque.inline).toBe(false);
    expect(oneSidedOpaque.reason).toBe("one-sided-opaque-call-twin-boundary");
  });
});

describe("BehaviorIR v3 - Bun.file <-> Filesystem & statSync ENOENT Equivalence (0-FP)", () => {
  test("Bun.file(p).text() <-> Filesystem.readText(p) and Bun.write(JSON.stringify+\\n) <-> Filesystem.writeJson clear with 0 FP", () => {
    const beforeMod = makeV3Mod("src/storage.ts", "<module>", {
      loadConfig: makeV3Proc("loadConfig", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Bun.file",
          receiver: "Bun",
          method: "file",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "fh",
          multiplicity: "once",
          normalNext: "n2",
          errorNext: "err",
        },
        n2: {
          id: "n2",
          kind: "effect_call",
          boundary: "fh.text",
          receiver: "fh",
          method: "text",
          args: [],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      saveConfig: makeV3Proc("saveConfig", "<module>", ["cfgPath", "payload"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Bun.write",
          receiver: "Bun",
          method: "write",
          args: [
            { op: "local", name: "cfgPath" },
            {
              op: "bin",
              kind: "+",
              left: {
                op: "str_op",
                method: "call:stringify",
                target: { op: "local", name: "JSON" },
                args: [{ op: "local", name: "payload" }],
              },
              right: { op: "lit", value: "\n" },
            },
          ],
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok" },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      hasConfig: makeV3Proc("hasConfig", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "fs.statSync",
          receiver: "fs",
          method: "statSync",
          args: [{ op: "local", name: "cfgPath" }],
          multiplicity: "once",
          normalNext: "okTrue",
          errorNext: "catchEnoent",
        },
        okTrue: { id: "okTrue", kind: "exit_ok", value: { op: "lit", value: true } },
        catchEnoent: {
          id: "catchEnoent",
          kind: "branch",
          cond: {
            op: "bin",
            kind: "==",
            left: { op: "prop", base: { op: "local", name: "err" }, name: "code" },
            right: { op: "lit", value: "ENOENT" },
          },
          trueNext: "okFalse",
          falseNext: "rethrow",
        },
        okFalse: { id: "okFalse", kind: "exit_ok", value: { op: "lit", value: false } },
        rethrow: { id: "rethrow", kind: "exit_error", reason: "throw" },
      }),
    });

    const afterMod = makeV3Mod("src/storage.ts", "<module>", {
      loadConfig: makeV3Proc("loadConfig", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Filesystem.readText",
          receiver: "Filesystem",
          method: "readText",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      saveConfig: makeV3Proc("saveConfig", "<module>", ["cfgPath", "payload"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Filesystem.writeJson",
          receiver: "Filesystem",
          method: "writeJson",
          args: [{ op: "local", name: "cfgPath" }, { op: "local", name: "payload" }],
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok" },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      hasConfig: makeV3Proc("hasConfig", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Filesystem.exists",
          receiver: "Filesystem",
          method: "exists",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "ex",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "ex" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
    });

    const verdictRes = evaluateV3ProgramPair(
      linkV3Program([beforeMod]),
      linkV3Program([afterMod]),
      { editedFile: "src/storage.ts", surface: "hook" },
    );
    expect(verdictRes.tag).toBe("Ok");
    if (verdictRes.tag === "Ok") {
      expect(verdictRes.value.tier).toBe("ALLOW");
      expect(verdictRes.value.findings.length).toBe(0);
      expect(verdictRes.value.stats.ioEquivalenceCleared).toBe(3);
    }
  });

  test("q_io preserves real mutations (different path/content/loop multiplicity) and maps fs.truncate", () => {
    const dummyMod = makeV3Mod("src/io.ts", "<module>", {});
    const dummyProc = makeV3Proc("f", "<module>", ["p", "x"], "ok", {
      ok: { id: "ok", kind: "exit_ok" },
    });
    const ctx = { module: dummyMod, proc: dummyProc, fileHandles: new Map() };

    const truncFs = classifyFileIoEquivalence(
      {
        id: "t1",
        kind: "effect_call",
        boundary: "fs.truncateSync",
        receiver: "fs",
        method: "truncateSync",
        args: [],
        multiplicity: "once",
        normalNext: "ok",
        errorNext: "err",
      },
      [vStr("/tmp/a"), vNum(0)],
      ctx,
    );
    const truncWrapper = classifyFileIoEquivalence(
      {
        id: "t2",
        kind: "effect_call",
        boundary: "Filesystem.truncate",
        receiver: "Filesystem",
        method: "truncate",
        args: [],
        multiplicity: "once",
        normalNext: "ok",
        errorNext: "err",
      },
      [vStr("/tmp/a"), vNum(0)],
      ctx,
    );
    expect(truncFs.kind).toBe("canonical");
    expect(truncWrapper.kind).toBe("canonical");
    if (truncFs.kind === "canonical" && truncWrapper.kind === "canonical") {
      expect(isCanonicalIoEquivalent([truncFs.op], [truncWrapper.op])).toBe(true);
    }

    // Mutating path MUST NOT be equivalent
    const truncOther = classifyFileIoEquivalence(
      {
        id: "t3",
        kind: "effect_call",
        boundary: "Filesystem.truncate",
        receiver: "Filesystem",
        method: "truncate",
        args: [],
        multiplicity: "once",
        normalNext: "ok",
        errorNext: "err",
      },
      [vStr("/tmp/different"), vNum(0)],
      ctx,
    );
    if (truncFs.kind === "canonical" && truncOther.kind === "canonical") {
      expect(isCanonicalIoEquivalent([truncFs.op], [truncOther.op])).toBe(false);
    }
  });

  test("q_io does NOT clear Bun.file(p).text() -> Filesystem.readText(p) when return value or exit kind diverges", () => {
    const beforeMod = makeV3Mod("src/storage.ts", "<module>", {
      readUpperBug: makeV3Proc("readUpperBug", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Bun.file",
          receiver: "Bun",
          method: "file",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "fh",
          multiplicity: "once",
          normalNext: "n2",
          errorNext: "err",
        },
        n2: {
          id: "n2",
          kind: "effect_call",
          boundary: "fh.text",
          receiver: "fh",
          method: "text",
          args: [],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      readThrowsBug: makeV3Proc("readThrowsBug", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Bun.file",
          receiver: "Bun",
          method: "file",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "fh",
          multiplicity: "once",
          normalNext: "n2",
          errorNext: "err",
        },
        n2: {
          id: "n2",
          kind: "effect_call",
          boundary: "fh.text",
          receiver: "fh",
          method: "text",
          args: [],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
    });

    const afterMod = makeV3Mod("src/storage.ts", "<module>", {
      readUpperBug: makeV3Proc("readUpperBug", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Filesystem.readText",
          receiver: "Filesystem",
          method: "readText",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: {
            op: "str_op",
            method: "toUpperCase",
            target: { op: "local", name: "txt" },
            args: [],
          },
        },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
      readThrowsBug: makeV3Proc("readThrowsBug", "<module>", ["cfgPath"], "n1", {
        n1: {
          id: "n1",
          kind: "effect_call",
          boundary: "Filesystem.readText",
          receiver: "Filesystem",
          method: "readText",
          args: [{ op: "local", name: "cfgPath" }],
          resultLocal: "txt",
          multiplicity: "once",
          normalNext: "failAfterRead",
          errorNext: "err",
        },
        failAfterRead: { id: "failAfterRead", kind: "exit_error", reason: "unexpected_throw" },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
    });

    const verdictRes = evaluateV3ProgramPair(
      linkV3Program([beforeMod]),
      linkV3Program([afterMod]),
      { editedFile: "src/storage.ts", surface: "hook" },
    );
    expect(verdictRes.tag).toBe("Ok");
    if (verdictRes.tag === "Ok") {
      expect(verdictRes.value.tier).toBe("SILENT_DELTA");
      expect(verdictRes.value.stats.ioEquivalenceCleared).toBe(0);
      expect(verdictRes.value.findings.some((f) => f.procName === "readUpperBug")).toBe(true);
      expect(verdictRes.value.findings.some((f) => f.procName === "readThrowsBug")).toBe(true);
    }
  });
});

describe("BehaviorIR v3 - Loop continue + Accumulator (redmine-cli@01d4e6b11c) & New Procs (t3code@5f85768394)", () => {
  test("detects changed continue-guard and accumulator mutation in Go range loop", () => {
    const makeGetAssigns = (skipUserConditionValue: number): V3Proc =>
      makeV3Proc("GetAssigns", "helpers", ["memberships"], "initAcc", {
        initAcc: {
          id: "initAcc",
          kind: "assign",
          scope: "local",
          target: "assigns",
          expr: { op: "arr", items: [] },
          next: "loopHdr",
        },
        loopHdr: {
          id: "loopHdr",
          kind: "assign",
          scope: "local",
          target: "v",
          expr: { op: "local", name: "memberships" },
          loopVar: "v",
          loopIterable: { op: "local", name: "memberships" },
          loopExit: "done",
          next: "contGuard",
        },
        contGuard: {
          id: "contGuard",
          kind: "branch",
          cond: {
            op: "bin",
            kind: "==",
            left: { op: "prop", base: { op: "local", name: "v" }, name: "UserID" },
            right: { op: "lit", value: skipUserConditionValue },
          },
          trueNext: "loopHdr",
          falseNext: "appendItem",
          isContinueGuard: true,
        },
        appendItem: {
          id: "appendItem",
          kind: "assign",
          scope: "local",
          target: "assigns",
          expr: {
            op: "str_op",
            method: "append",
            target: { op: "local", name: "assigns" },
            args: [{ op: "prop", base: { op: "local", name: "v" }, name: "Name" }],
          },
          next: "loopHdr",
        },
        done: { id: "done", kind: "exit_ok", value: { op: "local", name: "assigns" } },
      });

    const beforeMod = makeV3Mod(
      "internal/cmd/project/helpers.go",
      "helpers",
      { GetAssigns: makeGetAssigns(0) },
      "go",
    );
    const afterMod = makeV3Mod(
      "internal/cmd/project/helpers.go",
      "helpers",
      { GetAssigns: makeGetAssigns(-1) },
      "go",
    );

    const res = evaluateV3ProgramPair(linkV3Program([beforeMod]), linkV3Program([afterMod]), {
      editedFile: "internal/cmd/project/helpers.go",
      surface: "hook",
    });
    expect(res.tag).toBe("Ok");
    if (res.tag === "Ok") {
      expect(res.value.tier).toBe("SILENT_DELTA");
      expect(res.value.emitHookOutput).toBe(false);
      expect(res.value.silentDeltaLedger.length).toBeGreaterThanOrEqual(1);
      expect(res.value.findings.some((f) => f.ruleId === "loop-continue-accumulator-delta")).toBe(
        true,
      );
    }
  });

  test("records newly added exported proc (t3code@5f85768394) and V3Expr extensions (optional/construct/tagged_template)", () => {
    const beforeMod = makeV3Mod("scripts/generate.ts", "<module>", {
      buildDecoder: makeV3Proc("buildDecoder", "<module>", ["input"], "ok", {
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: {
            op: "construct",
            callee: "TextDecoder",
            args: [{ op: "lit", value: "utf-8" }],
          },
        },
      }),
    });

    const afterMod = makeV3Mod("scripts/generate.ts", "<module>", {
      buildDecoder: makeV3Proc("buildDecoder", "<module>", ["input"], "ok", {
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: {
            op: "construct",
            callee: "TextDecoder",
            args: [
              { op: "lit", value: "utf-8" },
              { op: "obj", fields: { ignoreBOM: { op: "lit", value: true } } },
            ],
          },
        },
      }),
      acceptImageFileIds: makeV3Proc(
        "acceptImageFileIds",
        "<module>",
        ["ids"],
        "ok",
        {
          ok: {
            id: "ok",
            kind: "exit_ok",
            value: {
              op: "tagged_template",
              tag: "sql",
              parts: ["SELECT * FROM files WHERE id = ", ""],
              exprs: [{ op: "local", name: "ids" }],
            },
          },
        },
        { isExported: true },
      ),
    });

    const res = evaluateV3ProgramPair(linkV3Program([beforeMod]), linkV3Program([afterMod]), {
      editedFile: "scripts/generate.ts",
      surface: "ci",
    });
    expect(res.tag).toBe("Ok");
    if (res.tag === "Ok") {
      expect(res.value.silentDeltaLedger.some((e) => e.procKey.endsWith("::acceptImageFileIds"))).toBe(
        true,
      );
      expect(res.value.findings.some((f) => f.ruleId === "v3-expr-semantic-delta")).toBe(true);
    }
  });
});

describe("BehaviorIR v3 - 4-Tier Decision Lattice & DeltaContract Enforcement", () => {
  test("contractless intentional bugfix -> SILENT_DELTA with emitHookOutput=false & legacy allow", () => {
    expect(joinDecisionTiers(["ALLOW", "SILENT_DELTA"])).toBe("SILENT_DELTA");
    expect(joinDecisionTiers(["SILENT_DELTA", "PROD_DRIFT"])).toBe("PROD_DRIFT");
    expect(joinDecisionTiers(["PROD_DRIFT", "HARD_BLOCK"])).toBe("HARD_BLOCK");
    expect(shouldEmitHookOutput("SILENT_DELTA", "hook", true)).toBe(false);
    expect(shouldEmitHookOutput("HARD_BLOCK", "hook", false)).toBe(true);
    expect(toLegacyGateDecision("SILENT_DELTA", "strict", "hook", false)).toBe("allow");
    expect(toLegacyGateDecision("SILENT_DELTA", "strict", "router", false)).toBe("allow");
    expect(toLegacyGateDecision("HARD_BLOCK", "strict", "hook", false)).toBe("block");

    const beforeMod = makeV3Mod("src/calc.ts", "<module>", {
      discount: makeV3Proc("discount", "<module>", ["price"], "ok", {
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: { op: "bin", kind: "-", left: { op: "local", name: "price" }, right: { op: "lit", value: 5 } },
        },
      }),
    });
    const afterMod = makeV3Mod("src/calc.ts", "<module>", {
      discount: makeV3Proc("discount", "<module>", ["price"], "ok", {
        ok: {
          id: "ok",
          kind: "exit_ok",
          value: { op: "bin", kind: "-", left: { op: "local", name: "price" }, right: { op: "lit", value: 10 } },
        },
      }),
    });

    const res = evaluateV3ProgramPair(linkV3Program([beforeMod]), linkV3Program([afterMod]), {
      editedFile: "src/calc.ts",
      surface: "hook",
    });
    expect(res.tag).toBe("Ok");
    if (res.tag === "Ok") {
      expect(res.value.tier).toBe("SILENT_DELTA");
      expect(res.value.emitHookOutput).toBe(false);
      expect(formatV3GateFeedback(res.value)).toBe("");
      const legacy = v3VerdictToLegacyGateResult(res.value, { mode: "strict", surface: "hook" });
      expect(legacy.decision).toBe("allow");
    }
  });

  test("DeltaContract enforces delta_mismatch, invariant_regression, runtime_violation, and noNPlusOne as HARD_BLOCK", () => {
    const afterMod = makeV3Mod("src/orders.ts", "OrderService", {
      syncOrders: makeV3Proc("syncOrders", "OrderService", ["db", "http"], "c1", {
        c1: {
          id: "c1",
          kind: "effect_call",
          boundary: "db.findUnique",
          receiver: "db",
          method: "findUnique",
          args: [],
          semanticHint: "db_read",
          multiplicity: "loop_seq",
          normalNext: "c2",
          errorNext: "err",
        },
        c2: {
          id: "c2",
          kind: "effect_call",
          boundary: "http.post",
          receiver: "http",
          method: "post",
          args: [],
          semanticHint: "http_call",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok" },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
    });

    const contract: DeltaContract = {
      schemaVersion: "delta-contract-v3",
      contractId: "contract-orders-1",
      task: "Avoid N+1 DB reads and forbid outbound HTTP in syncOrders",
      fromStateVersion: "state-1",
      toStateVersion: "state-2",
      epistemicStatus: "designed",
      allowedFiles: ["src/orders.ts"],
      allowedProcs: ["syncOrders"],
      addedTypes: {},
      addedPorts: {},
      portRules: [
        {
          id: "orders-port-policy",
          filePath: "src/orders.ts",
          procName: "syncOrders",
          allowedPorts: ["db_read"],
          forbiddenPorts: ["ext:http"],
          requiredPorts: ["db_write"],
          forbidSequentialLoopPorts: ["db_read"],
          parallelPorts: [],
        },
      ],
      scenarios: [
        {
          scenarioId: "sc-delta",
          entityId: "OrderService",
          input: vUnit(),
          kind: "required_delta",
          expectedAfter: { outcome: "ok:true", steps: ["db_write.upsert"] },
        },
        {
          scenarioId: "sc-inv",
          entityId: "OrderService",
          input: vUnit(),
          kind: "preserved_invariant",
          expectedAfter: { outcome: "ok:unchanged", steps: [] },
        },
      ],
    };

    const prog = linkV3Program([afterMod]);
    const valRes = validateAgainstDeltaContract(contract, {
      beforeProgram: prog,
      afterProgram: prog,
      divergedProcs: [],
      observedScenarios: [
        {
          scenarioId: "sc-delta",
          entityId: "OrderService",
          after: { outcome: "ok:false", steps: [] },
        },
        {
          scenarioId: "sc-inv",
          entityId: "OrderService",
          after: { outcome: "ok:mutated", steps: [] },
        },
      ],
    });
    expect(valRes.tag).toBe("Ok");
    if (valRes.tag === "Ok") {
      expect(valRes.value.passed).toBe(false);
      const rules = new Set(valRes.value.findings.map((f) => f.ruleId));
      expect(rules.has("delta_mismatch")).toBe(true);
      expect(rules.has("invariant_regression")).toBe(true);
      expect(rules.has("runtime_violation")).toBe(true);
      expect(rules.has("noNPlusOne")).toBe(true);
      expect(valRes.value.findings.every((f) => f.tier === "HARD_BLOCK")).toBe(true);
    }
  });
});

describe("BehaviorIR v3 - Unified ProdWorldProfile (.aileron primary / .wingbox fallback) & Deadline Budget", () => {
  test("loadProdWorldProfile prefers .aileron/prod-world.json and falls back to .wingbox/prod-world.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-prod-world-"));
    try {
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      writeFileSync(
        join(dir, ".wingbox", "prod-world.json"),
        JSON.stringify({
          version: "prod-world-v1",
          totalLines: 100,
          parsedEvents: 50,
          eventCounts: {},
          procFrequencies: {},
          observedFieldValues: {},
          observedKeyFormats: {},
          observedFaultBoundaries: {},
          observedTransitions: {},
          tailLatenciesUs: { http: { p50: 40_000, p95: 180_000, p99: 420_000, max: 500_000 } },
        }),
      );

      // 1. Only .wingbox exists -> fallback loads it
      const fallbackRes = loadProdWorldProfile(dir);
      expect(fallbackRes.tag).toBe("Ok");
      if (fallbackRes.tag === "Ok" && fallbackRes.value) {
        expect(fallbackRes.value.sourcePath).toContain(".wingbox");
        expect(fallbackRes.value.profiles["ext:http"]?.p99LatencyMs).toBe(420);
      }

      // 2. Add .aileron/prod-world.json -> primary wins
      mkdirSync(join(dir, ".aileron"), { recursive: true });
      const primaryProfile = bootstrapProdWorldFromSpans(
        [
          { portId: "ext:http", operation: "POST", durationMs: 650, ok: true },
          { portId: "ext:http", operation: "POST", durationMs: 700, ok: true },
        ],
        { clientDeadlineMs: 250, observedColdStartP95Ms: 480 },
      );
      writeFileSync(join(dir, ".aileron", "prod-world.json"), JSON.stringify(primaryProfile));

      const primaryRes = loadProdWorldProfile(dir);
      expect(primaryRes.tag).toBe("Ok");
      if (primaryRes.tag === "Ok" && primaryRes.value) {
        expect(primaryRes.value.sourcePath).toContain(".aileron");
        expect(primaryRes.value.profiles["ext:http"]?.p99LatencyMs).toBe(700);
        expect(primaryRes.value.coldStartSla?.observedColdStartP95Ms).toBe(480);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects OTel p99 timeout drift, cold-start SLA breach, and shadow write on unmodeled port", () => {
    const profile: ProdWorldProfile = bootstrapProdWorldFromSpans(
      [
        { portId: "ext:http", operation: "fetch", durationMs: 500, ok: true },
        { portId: "ext:http", operation: "fetch", durationMs: 850, ok: true },
      ],
      { clientDeadlineMs: 300, observedColdStartP95Ms: 600 },
    );

    const beforeMod = makeV3Mod("src/client.ts", "BillingClient", {
      charge: makeV3Proc("charge", "BillingClient", ["req"], "ok", {
        ok: { id: "ok", kind: "exit_ok" },
      }),
    });

    const afterMod = makeV3Mod("src/client.ts", "BillingClient", {
      charge: makeV3Proc("charge", "BillingClient", ["req"], "c1", {
        c1: {
          id: "c1",
          kind: "effect_call",
          boundary: "http.fetch",
          receiver: "http",
          method: "fetch",
          args: [{ op: "obj", fields: { timeoutMs: { op: "lit", value: 200 } } }],
          semanticHint: "http_call",
          multiplicity: "once",
          normalNext: "c2",
          errorNext: "err",
        },
        c2: {
          id: "c2",
          kind: "effect_call",
          boundary: "db.insert",
          receiver: "db",
          method: "insert",
          args: [{ op: "local", name: "req" }],
          semanticHint: "db_write",
          multiplicity: "once",
          normalNext: "ok",
          errorNext: "err",
        },
        ok: { id: "ok", kind: "exit_ok" },
        err: { id: "err", kind: "exit_error", reason: "throw" },
      }),
    });

    const driftFindings = evaluateProdDriftDelta(
      linkV3Program([beforeMod]),
      linkV3Program([afterMod]),
      profile,
    );
    expect(driftFindings.some((f) => f.ruleId === "timeout-below-prod-p99" && f.tier === "PROD_DRIFT")).toBe(
      true,
    );
    expect(driftFindings.some((f) => f.ruleId === "cold-start-sla-exceeded" && f.tier === "PROD_DRIFT")).toBe(
      true,
    );
    expect(
      driftFindings.some((f) => f.ruleId === "shadow-write-unmodeled-port" && f.tier === "HARD_BLOCK"),
    ).toBe(true);
  });

  test("enforces deadlineMs budget with stats.budgetExceeded and stats.procsSkippedByDeadline", () => {
    const beforeProcs: Record<string, V3Proc> = {};
    const afterProcs: Record<string, V3Proc> = {};
    for (let i = 0; i < 6; i++) {
      beforeProcs[`fn${i}`] = makeV3Proc(`fn${i}`, "<module>", ["x"], "ok", {
        ok: { id: "ok", kind: "exit_ok", value: { op: "lit", value: i } },
      });
      afterProcs[`fn${i}`] = makeV3Proc(`fn${i}`, "<module>", ["x"], "ok", {
        ok: { id: "ok", kind: "exit_ok", value: { op: "lit", value: i + 100 } },
      });
    }

    const res = evaluateV3ProgramPair(
      linkV3Program([makeV3Mod("src/large.ts", "<module>", beforeProcs)]),
      linkV3Program([makeV3Mod("src/large.ts", "<module>", afterProcs)]),
      {
        editedFile: "src/large.ts",
        surface: "hook",
        deadlineMs: 0,
      },
    );
    expect(res.tag).toBe("Ok");
    if (res.tag === "Ok") {
      expect(res.value.stats.budgetExceeded).toBe(true);
      expect(res.value.stats.procsSkippedByDeadline).toBe(6);
    }
  });
});

describe("BehaviorIR v3 - Backward-Compatible Legacy v1 Wire Parsing & Proven Code Router", () => {
  const cleanV1Mod: IRModule = {
    version: "behavior-ir-v1",
    language: "ts",
    file: "src/order.ts",
    owner: "<module>",
    initialState: {},
    procs: {
      replaceOrder: {
        name: "replaceOrder",
        owner: "<module>",
        params: ["db", "order"],
        entry: "call1",
        nodes: {
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
          call1: {
            id: "call1",
            kind: "call_external",
            boundary: "db.upsert",
            receiver: "db",
            method: "upsert",
            args: [{ op: "local", name: "order" }],
            normalNext: "ok",
            errorNext: "err",
            argHint: "order",
          },
        },
      },
    },
  };

  const buggyV1Mod: IRModule = {
    version: "behavior-ir-v1",
    language: "ts",
    file: "src/order.ts",
    owner: "<module>",
    initialState: {},
    procs: {
      replaceOrder: {
        name: "replaceOrder",
        owner: "<module>",
        params: ["db", "order"],
        entry: "callDel",
        nodes: {
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
          callIns: {
            id: "callIns",
            kind: "call_external",
            boundary: "db.insert",
            receiver: "db",
            method: "insert",
            args: [{ op: "local", name: "order" }],
            normalNext: "ok",
            errorNext: "err",
            argHint: "order",
          },
          callDel: {
            id: "callDel",
            kind: "call_external",
            boundary: "db.delete",
            receiver: "db",
            method: "delete",
            args: [{ op: "local", name: "order" }],
            normalNext: "callIns",
            errorNext: "err",
            argHint: "order",
          },
        },
      },
    },
  };

  test("parseBehaviorIRWire and evaluateV3GateFromWire accept legacy v1 payload with omitted wireVersion/surface", () => {
    const parsed = parseBehaviorIRWire([cleanV1Mod]);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      expect(parsed.value[0]?.version).toBe("behavior-ir-v3");
      expect(parsed.value[0]?.procs["replaceOrder"]?.merkle?.selfHash.length).toBe(64);
    }

    // Legacy wire payload WITHOUT wireVersion or surface
    const verdictRes = evaluateV3GateFromWire({
      editedFile: "src/order.ts",
      beforeModules: [cleanV1Mod],
      afterModules: [buggyV1Mod],
      mode: "strict",
    });
    expect(verdictRes.tag).toBe("Ok");
    if (verdictRes.tag === "Ok") {
      expect(verdictRes.value.tier).toBe("HARD_BLOCK");
      expect(verdictRes.value.emitHookOutput).toBe(true);
      expect(
        verdictRes.value.findings.some((f) => f.ruleId === "destructive-effect-before-commit"),
      ).toBe(true);
    }

    // Invalid wire version returns Result Err cleanly (never throws)
    const badRes = evaluateV3GateFromWire({
      wireVersion: "behavior-ir-v999",
      editedFile: "src/order.ts",
      beforeModules: [],
      afterModules: [],
    });
    expect(badRes.tag).toBe("Err");
    if (badRes.tag === "Err") {
      expect(badRes.error.kind).toBe("UnsupportedWireVersion");
    }

    // Opt-in enableV3 on evaluatePreWriteBehavioralGateFromIR works seamlessly
    const gateRes = evaluatePreWriteBehavioralGateFromIR({
      editedFile: "src/order.ts",
      beforeModules: [cleanV1Mod],
      afterModules: [buggyV1Mod],
      mode: "strict",
      enableV3: true,
    });
    expect(gateRes.decision).toBe("block");
    expect(gateRes.v3Verdict?.tier).toBe("HARD_BLOCK");
  });

});
