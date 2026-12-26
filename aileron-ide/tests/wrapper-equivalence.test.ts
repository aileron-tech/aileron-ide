import { describe, expect, it } from "bun:test";
import {
  diffBehaviorProgram,
  linkBehaviorProgram,
  type IRModule,
  type IRProc,
} from "../src/graph-evaluator.ts";
import {
  canonicalizeThinWrapperEffects,
  reclassifyWrapperDivergences,
  resolveThinWrapperAliases,
} from "../src/wrapper-equivalence.ts";

function makeModule(
  file: string,
  owner: string,
  procs: Readonly<Record<string, IRProc>>,
  imports?: IRModule["imports"],
): IRModule {
  return {
    version: "behavior-ir-v1",
    language: "ts",
    file,
    owner,
    initialState: {},
    imports,
    procs,
  };
}

function makeSimpleWrapperModule(): IRModule {
  return makeModule(
    "src/io/local-fs.ts",
    "LocalFs",
    {
      readFile: {
        name: "readFile",
        owner: "LocalFs",
        params: ["filePath"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [
              { op: "local", name: "filePath" },
              { op: "lit", value: "utf-8" },
            ],
            resultLocal: "res",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "res" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
      readJson: {
        name: "readJson",
        owner: "LocalFs",
        params: ["filePath"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "readFile",
            receiver: "",
            method: "readFile",
            args: [
              { op: "local", name: "filePath" },
              { op: "lit", value: "utf-8" },
            ],
            resultLocal: "raw",
            normalNext: "c2",
            errorNext: "err",
          },
          c2: {
            id: "c2",
            kind: "call_external",
            boundary: "JSON.parse",
            receiver: "JSON",
            method: "parse",
            args: [{ op: "local", name: "raw" }],
            resultLocal: "parsed",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "parsed" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
      write: {
        name: "write",
        owner: "LocalFs",
        params: ["filePath", "content"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "writeFile",
            receiver: "",
            method: "writeFile",
            args: [
              { op: "local", name: "filePath" },
              { op: "local", name: "content" },
            ],
            normalNext: "ok",
            errorNext: "c_mk",
          },
          c_mk: {
            id: "c_mk",
            kind: "call_external",
            boundary: "mkdir",
            receiver: "",
            method: "mkdir",
            args: [{ op: "local", name: "filePath" }],
            normalNext: "c2",
            errorNext: "err",
          },
          c2: {
            id: "c2",
            kind: "call_external",
            boundary: "writeFile",
            receiver: "",
            method: "writeFile",
            args: [
              { op: "local", name: "filePath" },
              { op: "local", name: "content" },
            ],
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
      writeJson: {
        name: "writeJson",
        owner: "LocalFs",
        params: ["filePath", "data"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_internal",
            proc: "write",
            args: [
              { op: "local", name: "filePath" },
              { op: "lit", value: null },
            ],
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    },
    [{ source: "fs/promises", names: ["readFile", "writeFile", "mkdir"] }],
  );
}

describe("wrapper-equivalence", () => {
  it("/* REQ-WRP-001: 1-hop pure wrapper swap (fs.readFile -> LocalFs.readFile) is equivalent with 0% FP */", () => {
    const wrapperMod = makeSimpleWrapperModule();
    const wrapperProg = linkBehaviorProgram([wrapperMod]);
    const registry = resolveThinWrapperAliases(wrapperProg);

    const alias = registry.aliases.get("LocalFs.readFile");
    expect(alias).toBeDefined();
    expect(alias?.underlyingBoundary).toBe("fs.readFile");
    expect(alias?.canonicalPrimitive).toBe("io.fs.readText");
    expect(alias?.preservesErrors).toBe(true);
    expect(alias?.hopCount).toBe(1);

    const beforeCaller = makeModule("src/app/loader.ts", "Loader", {
      loadConfig: {
        name: "loadConfig",
        owner: "Loader",
        params: ["cfgPath"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [
              { op: "local", name: "cfgPath" },
              { op: "lit", value: "utf-8" },
            ],
            resultLocal: "txt",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });

    const afterCaller = makeModule("src/app/loader.ts", "Loader", {
      loadConfig: {
        name: "loadConfig",
        owner: "Loader",
        params: ["cfgPath"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "LocalFs.readFile",
            receiver: "LocalFs",
            method: "readFile",
            args: [{ op: "local", name: "cfgPath" }],
            resultLocal: "txt",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });

    const diff = diffBehaviorProgram(
      linkBehaviorProgram([beforeCaller]),
      linkBehaviorProgram([afterCaller]),
      ["src/app/loader.ts"],
    );
    expect(diff.divergences.length).toBeGreaterThan(0);

    const reclass = reclassifyWrapperDivergences(diff.divergences, wrapperProg);
    expect(reclass.status).toBe("wrapper-delegation-equivalent");
    expect(reclass.remainingDivergences).toHaveLength(0);
    expect(reclass.matchedWrappers).toContain("LocalFs.readFile");
  });

  it("/* REQ-WRP-002: non-stdlib 1-hop thin wrapper (db.query -> DbHelper.query) resolves generically */", () => {
    const dbWrapper = makeModule("src/db/helper.ts", "DbHelper", {
      query: {
        name: "query",
        owner: "DbHelper",
        params: ["sql"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "db.query",
            receiver: "db",
            method: "query",
            args: [{ op: "local", name: "sql" }],
            resultLocal: "rows",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "rows" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const wrapperProg = linkBehaviorProgram([dbWrapper]);
    const pair = canonicalizeThinWrapperEffects(
      [{ boundary: "db.query", receiver: "db", method: "query", args: [{ kind: "sym", name: "sql" }] }],
      [{ boundary: "DbHelper.query", receiver: "DbHelper", method: "query", args: [{ kind: "sym", name: "sql" }] }],
      wrapperProg,
    );
    expect(pair.effectsEquivalent).toBe(true);
    expect(pair.matchedWrappers).toEqual(["DbHelper.query"]);
    expect(pair.afterEffects[0]?.kind).toBe("wrapper-resolved");
    expect(pair.afterEffects[0]?.key).toBe("db.query");
  });

  it("/* REQ-WRP-003: runtime handle-idiom readJson and 2-hop writeJson wrappers match canonical stdlib primitives */", () => {
    const wrapperProg = linkBehaviorProgram([makeSimpleWrapperModule()]);
    const registry = resolveThinWrapperAliases(wrapperProg);

    expect(registry.aliases.get("LocalFs.readJson")?.canonicalPrimitive).toBe("io.fs.readJson");
    expect(registry.aliases.get("LocalFs.write")?.hasAutoCreateParentDir).toBe(true);
    expect(registry.aliases.get("LocalFs.writeJson")?.canonicalPrimitive).toBe("io.fs.writeJson");
    expect(registry.aliases.get("LocalFs.writeJson")?.hopCount).toBe(2);

    const readPair = canonicalizeThinWrapperEffects(
      [
        { boundary: "Bun.file", receiver: "Bun", method: "file", args: [{ kind: "sym", name: "cfgPath" }] },
        { boundary: "file.json", receiver: "file", method: "json", args: [] },
      ],
      [
        { boundary: "LocalFs.readJson", receiver: "LocalFs", method: "readJson", args: [{ kind: "sym", name: "cfgPath" }] },
      ],
      registry,
    );
    expect(readPair.effectsEquivalent).toBe(true);
    expect(readPair.matchedWrappers).toEqual(["LocalFs.readJson"]);

    const writePair = canonicalizeThinWrapperEffects(
      [
        { boundary: "Bun.file", receiver: "Bun", method: "file", args: [{ kind: "sym", name: "cfgPath" }] },
        { boundary: "Bun.write", receiver: "Bun", method: "write", args: [{ kind: "sym", name: "file" }, null, { kind: "obj", fields: { mode: 384 } }] },
      ],
      [
        { boundary: "LocalFs.writeJson", receiver: "LocalFs", method: "writeJson", args: [{ kind: "sym", name: "cfgPath" }, null, 384] },
      ],
      registry,
    );
    expect(writePair.effectsEquivalent).toBe(true);
    expect(writePair.matchedWrappers).toEqual(["LocalFs.writeJson"]);
  });

  it("/* REQ-WRP-004: wrapper altering args or caller changing path STILL flags divergence (100% TP) */", () => {
    const badArgWrapper = makeModule("src/io/bad-fs.ts", "BadFs", {
      readFixed: {
        name: "readFixed",
        owner: "BadFs",
        params: ["filePath"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "lit", value: "/etc/hardcoded.json" }],
            resultLocal: "res",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "res" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const badReg = resolveThinWrapperAliases(linkBehaviorProgram([badArgWrapper]));
    expect(badReg.aliases.has("BadFs.readFixed")).toBe(false);
    expect(badReg.rejected.find((r) => r.wrapperKey === "BadFs.readFixed")?.reason).toBe(
      "alters-args-non-transparently",
    );

    // Even with a valid thin wrapper, passing a different argument MUST still diverge
    const validProg = linkBehaviorProgram([makeSimpleWrapperModule()]);
    const diffArgsPair = canonicalizeThinWrapperEffects(
      [{ boundary: "fs.readFile", receiver: "fs", method: "readFile", args: ["a.txt", "utf-8"] }],
      [{ boundary: "LocalFs.readFile", receiver: "LocalFs", method: "readFile", args: ["b.txt"] }],
      validProg,
    );
    expect(diffArgsPair.effectsEquivalent).toBe(false);
    expect(diffArgsPair.unmatchedReasons.some((r) => r.includes("arguments differ"))).toBe(true);
  });

  it("/* REQ-WRP-005: wrapper adding retries or extra side-effect call is rejected and STILL diverges (100% TP) */", () => {
    const complexWrappers = makeModule("src/io/complex-fs.ts", "ComplexFs", {
      readWithRetry: {
        name: "readWithRetry",
        owner: "ComplexFs",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "local", name: "p" }],
            inRetryLoop: true,
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
      readWithAudit: {
        name: "readWithAudit",
        owner: "ComplexFs",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "telemetry.emit",
            receiver: "telemetry",
            method: "emit",
            args: [{ op: "lit", value: "read" }],
            normalNext: "c2",
            errorNext: "err",
          },
          c2: {
            id: "c2",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "local", name: "p" }],
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const reg = resolveThinWrapperAliases(linkBehaviorProgram([complexWrappers]));
    expect(reg.aliases.size).toBe(0);
    expect(reg.rejected.find((r) => r.wrapperKey === "ComplexFs.readWithRetry")?.reason).toBe(
      "contains-loop-or-retry",
    );
    expect(reg.rejected.find((r) => r.wrapperKey === "ComplexFs.readWithAudit")?.reason).toBe(
      "multiple-distinct-external-calls",
    );
  });

  it("/* REQ-WRP-006: wrapper swallowing errors OR caller dropping try/catch STILL diverges (100% TP) */", () => {
    const swallowingMod = makeModule("src/io/swallow-fs.ts", "SwallowFs", {
      readOrEmpty: {
        name: "readOrEmpty",
        owner: "SwallowFs",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "local", name: "p" }],
            resultLocal: "res",
            normalNext: "ok",
            errorNext: "fallback",
          },
          fallback: { id: "fallback", kind: "exit_ok", value: { op: "lit", value: "" } },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "res" } },
        },
      },
    });
    const swallowReg = resolveThinWrapperAliases(linkBehaviorProgram([swallowingMod]));
    expect(swallowReg.aliases.has("SwallowFs.readOrEmpty")).toBe(false);
    expect(swallowReg.rejected.find((r) => r.wrapperKey === "SwallowFs.readOrEmpty")?.reason).toBe(
      "swallows-errors",
    );

    // Caller originally caught fs.readFile error (returning null), after refactor dropped catch on LocalFs.readFile
    const wrapperProg = linkBehaviorProgram([makeSimpleWrapperModule()]);
    const beforeCaught = makeModule("src/app/safe-loader.ts", "SafeLoader", {
      load: {
        name: "load",
        owner: "SafeLoader",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "local", name: "p" }, { op: "lit", value: "utf-8" }],
            resultLocal: "txt",
            normalNext: "ok",
            errorNext: "fallback",
          },
          fallback: { id: "fallback", kind: "exit_ok", value: { op: "lit", value: null } },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
        },
      },
    });
    const afterUncaught = makeModule("src/app/safe-loader.ts", "SafeLoader", {
      load: {
        name: "load",
        owner: "SafeLoader",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "LocalFs.readFile",
            receiver: "LocalFs",
            method: "readFile",
            args: [{ op: "local", name: "p" }],
            resultLocal: "txt",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "txt" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });

    const diff = diffBehaviorProgram(
      linkBehaviorProgram([beforeCaught]),
      linkBehaviorProgram([afterUncaught]),
      ["src/app/safe-loader.ts"],
    );
    const reclass = reclassifyWrapperDivergences(diff.divergences, wrapperProg);
    expect(reclass.status).toBe("diverged");
    expect(reclass.remainingDivergences.length).toBeGreaterThan(0);
    expect(reclass.reasons.some((r) => r.includes("error-handling semantics diverged"))).toBe(true);
  });

  it("/* REQ-WRP-007: wrapper calling a different underlying API or mutating module state STILL diverges (100% TP) */", () => {
    const statefulMod = makeModule("src/io/stateful-fs.ts", "StatefulFs", {
      readFile: {
        name: "readFile",
        owner: "StatefulFs",
        params: ["p"],
        entry: "a1",
        nodes: {
          a1: {
            id: "a1",
            kind: "assign",
            scope: "field",
            target: "lastPath",
            expr: { op: "local", name: "p" },
            next: "c1",
          },
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "fs.readFile",
            receiver: "fs",
            method: "readFile",
            args: [{ op: "local", name: "p" }],
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok" },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const statefulReg = resolveThinWrapperAliases(linkBehaviorProgram([statefulMod]));
    expect(statefulReg.aliases.size).toBe(0);
    expect(statefulReg.rejected[0]?.reason).toBe("mutates-module-state");

    // Swapping fs.readFile to LocalFs.write (different underlying API!) MUST diverge
    const validProg = linkBehaviorProgram([makeSimpleWrapperModule()]);
    const wrongApi = canonicalizeThinWrapperEffects(
      [{ boundary: "fs.readFile", receiver: "fs", method: "readFile", args: ["a.txt", "utf-8"] }],
      [{ boundary: "LocalFs.write", receiver: "LocalFs", method: "write", args: ["a.txt", "data"] }],
      validProg,
    );
    expect(wrongApi.effectsEquivalent).toBe(false);
    expect(wrongApi.unmatchedReasons.some((r) => r.includes("primitive differs"))).toBe(true);
  });

  it("/* REQ-WRP-008: procedures exceeding maxNodes limit are rejected cleanly */", () => {
    const validProg = linkBehaviorProgram([makeSimpleWrapperModule()]);
    const strictReg = resolveThinWrapperAliases(validProg, { maxNodes: 2 });
    expect(strictReg.aliases.size).toBe(0);
    expect(strictReg.rejected.every((r) => r.reason === "exceeds-node-limit")).toBe(true);

    const boundaryReg = resolveThinWrapperAliases(validProg, { maxNodes: 3 });
    expect(boundaryReg.aliases.has("LocalFs.readFile")).toBe(true);
    expect(boundaryReg.aliases.has("LocalFs.readJson")).toBe(false);
    expect(boundaryReg.aliases.has("LocalFs.write")).toBe(false);
  });

  it("/* REQ-WRP-009: multi-use handle reuse and deferred handle constructor match thin wrappers */", () => {
    const wrapperMod = makeModule(
      "src/io/fs-wrap.ts",
      "FsWrap",
      {
        exists: {
          name: "exists",
          owner: "FsWrap",
          params: ["p"],
          entry: "c1",
          nodes: {
            c1: {
              id: "c1",
              kind: "call_external",
              boundary: "existsSync",
              receiver: "",
              method: "existsSync",
              args: [{ op: "local", name: "p" }],
              resultLocal: "ok",
              normalNext: "ret",
              errorNext: "err",
            },
            ret: { id: "ret", kind: "exit_ok", value: { op: "local", name: "ok" } },
            err: { id: "err", kind: "exit_error", reason: "throw" },
          },
        },
        readText: {
          name: "readText",
          owner: "FsWrap",
          params: ["p"],
          entry: "c1",
          nodes: {
            c1: {
              id: "c1",
              kind: "call_external",
              boundary: "readFile",
              receiver: "",
              method: "readFile",
              args: [{ op: "local", name: "p" }, { op: "lit", value: "utf-8" }],
              resultLocal: "txt",
              normalNext: "ret",
              errorNext: "err",
            },
            ret: { id: "ret", kind: "exit_ok", value: { op: "local", name: "txt" } },
            err: { id: "err", kind: "exit_error", reason: "throw" },
          },
        },
        write: {
          name: "write",
          owner: "FsWrap",
          params: ["p", "data"],
          entry: "c1",
          nodes: {
            c1: {
              id: "c1",
              kind: "call_external",
              boundary: "writeFile",
              receiver: "",
              method: "writeFile",
              args: [{ op: "local", name: "p" }, { op: "local", name: "data" }],
              normalNext: "ret",
              errorNext: "err",
            },
            ret: { id: "ret", kind: "exit_ok" },
            err: { id: "err", kind: "exit_error", reason: "throw" },
          },
        },
      },
      [
        { source: "fs", names: ["existsSync"] },
        { source: "fs/promises", names: ["readFile", "writeFile"] },
      ],
    );
    const reg = resolveThinWrapperAliases(linkBehaviorProgram([wrapperMod]));

    // Multi-use handle: [Bun.file(p), file.exists(), file.text()] -> [FsWrap.exists(p), FsWrap.readText(p)]
    const multiPair = canonicalizeThinWrapperEffects(
      [
        { boundary: "Bun.file", receiver: "Bun", method: "file", args: [{ kind: "sym", name: "targetPath" }] },
        { boundary: "file.exists", receiver: "file", method: "exists", args: [] },
        { boundary: "file.text", receiver: "file", method: "text", args: [] },
      ],
      [
        { boundary: "FsWrap.exists", receiver: "FsWrap", method: "exists", args: [{ kind: "sym", name: "targetPath" }] },
        { boundary: "FsWrap.readText", receiver: "FsWrap", method: "readText", args: [{ kind: "sym", name: "targetPath" }] },
      ],
      reg,
    );
    expect(multiPair.effectsEquivalent).toBe(true);
    expect(multiPair.matchedWrappers).toEqual(["FsWrap.exists", "FsWrap.readText"]);

    // Deferred handle: [Bun.file(p), other.fetch(), Bun.write(handleStub, payload)] -> [other.fetch(), FsWrap.write(p, payload)]
    const deferredPair = canonicalizeThinWrapperEffects(
      [
        { boundary: "Bun.file", receiver: "Bun", method: "file", args: [{ kind: "sym", name: "targetPath" }] },
        { boundary: "other.fetch", receiver: "other", method: "fetch", args: [] },
        {
          boundary: "Bun.write",
          receiver: "Bun",
          method: "write",
          args: [
            { kind: "obj", fields: { acquired: true, allowed: true, ok: true, passed: true, valid: true } },
            { kind: "sym", name: "payload" },
          ],
        },
      ],
      [
        { boundary: "other.fetch", receiver: "other", method: "fetch", args: [] },
        { boundary: "FsWrap.write", receiver: "FsWrap", method: "write", args: [{ kind: "sym", name: "targetPath" }, { kind: "sym", name: "payload" }] },
      ],
      reg,
    );
    expect(deferredPair.effectsEquivalent).toBe(true);
    expect(deferredPair.matchedWrappers).toEqual(["FsWrap.write"]);
  });

  it("/* REQ-WRP-010: non-throwing stat wrapper preserves caught-vs-throwing distinction */", () => {
    const statWrapper = makeModule(
      "src/io/stat-wrap.ts",
      "StatWrap",
      {
        stat: {
          name: "stat",
          owner: "StatWrap",
          params: ["p"],
          entry: "ret",
          nodes: {
            ret: {
              id: "ret",
              kind: "exit_ok",
              value: {
                op: "bin",
                kind: "||",
                left: { op: "local", name: "statSync" },
                right: { op: "lit", value: null },
              },
            },
          },
        },
      },
      [{ source: "fs", names: ["statSync"] }],
    );
    const wrapperProg = linkBehaviorProgram([statWrapper]);
    const reg = resolveThinWrapperAliases(wrapperProg);
    expect(reg.aliases.get("StatWrap.stat")?.isNonThrowingWrapper).toBe(true);
    expect(reg.aliases.get("StatWrap.stat")?.canonicalPrimitive).toBe("io.fs.stat");

    // Symmetric: BEFORE caught stat error -> AFTER uses non-throwing StatWrap.stat -> equivalent
    const beforeCaught = makeModule("src/app/check.ts", "Check", {
      inspect: {
        name: "inspect",
        owner: "Check",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "Bun.file",
            receiver: "Bun",
            method: "file",
            args: [{ op: "local", name: "p" }],
            normalNext: "c2",
            errorNext: "err",
          },
          c2: {
            id: "c2",
            kind: "call_external",
            boundary: "file.stat",
            receiver: "file",
            method: "stat",
            args: [],
            resultLocal: "s",
            normalNext: "ok",
            errorNext: "fallback",
          },
          fallback: { id: "fallback", kind: "exit_ok", value: { op: "lit", value: null } },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "s" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const afterWrap = makeModule("src/app/check.ts", "Check", {
      inspect: {
        name: "inspect",
        owner: "Check",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "StatWrap.stat",
            receiver: "StatWrap",
            method: "stat",
            args: [{ op: "local", name: "p" }],
            resultLocal: "s",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "s" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const symDiff = diffBehaviorProgram(
      linkBehaviorProgram([beforeCaught]),
      linkBehaviorProgram([afterWrap]),
      ["src/app/check.ts"],
    );
    expect(reclassifyWrapperDivergences(symDiff.divergences, wrapperProg).status).toBe(
      "wrapper-delegation-equivalent",
    );

    // Asymmetric: BEFORE threw on stat error -> AFTER uses non-throwing StatWrap.stat -> MUST STILL DIVERGE!
    const beforeUncaught = makeModule("src/app/check.ts", "Check", {
      inspect: {
        name: "inspect",
        owner: "Check",
        params: ["p"],
        entry: "c1",
        nodes: {
          c1: {
            id: "c1",
            kind: "call_external",
            boundary: "Bun.file",
            receiver: "Bun",
            method: "file",
            args: [{ op: "local", name: "p" }],
            normalNext: "c2",
            errorNext: "err",
          },
          c2: {
            id: "c2",
            kind: "call_external",
            boundary: "file.stat",
            receiver: "file",
            method: "stat",
            args: [],
            resultLocal: "s",
            normalNext: "ok",
            errorNext: "err",
          },
          ok: { id: "ok", kind: "exit_ok", value: { op: "local", name: "s" } },
          err: { id: "err", kind: "exit_error", reason: "throw" },
        },
      },
    });
    const asymDiff = diffBehaviorProgram(
      linkBehaviorProgram([beforeUncaught]),
      linkBehaviorProgram([afterWrap]),
      ["src/app/check.ts"],
    );
    expect(reclassifyWrapperDivergences(asymDiff.divergences, wrapperProg).status).toBe("diverged");
  });
});
