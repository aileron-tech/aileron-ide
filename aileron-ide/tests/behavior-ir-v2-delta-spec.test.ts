import { describe, expect, it } from "bun:test";
import { linkBehaviorProgram } from "../src/graph-evaluator.ts";
import {
  evaluateDeltaSpec,
  type BehavioralDeltaSpec,
  type V1IRModule,
  type V1IRProgram,
} from "../src/behavior-ir-v2/index.ts";

function buildProgram(modules: readonly V1IRModule[]): V1IRProgram {
  return linkBehaviorProgram(modules);
}

function makeSimpleModule(
  file: string,
  procs: V1IRModule["procs"],
): V1IRModule {
  return {
    version: "behavior-ir-v1",
    language: "ts",
    file,
    owner: "module",
    initialState: {},
    procs,
  };
}

describe("BehaviorIR v2 delta-spec (Step 1: Requirements -> State_{n+1} -> Exact Delta)", () => {
  const beforeProg = buildProgram([
    makeSimpleModule("src/config.ts", {
      loadConfig: {
        name: "loadConfig",
        owner: "module",
        params: ["localPath"],
        entry: "n0",
        nodes: {
          n0: {
            id: "n0",
            kind: "exit_ok",
            value: { op: "lit", value: "global" },
          },
        },
      },
      unrelatedHelper: {
        name: "unrelatedHelper",
        owner: "module",
        params: ["x"],
        entry: "n0",
        nodes: {
          n0: {
            id: "n0",
            kind: "exit_ok",
            value: { op: "lit", value: 42 },
          },
        },
      },
    }),
  ]);

  const spec: BehavioralDeltaSpec = {
    id: "delta-config-local-priority",
    task: "Prioritize local config file and reject empty path; do not touch unrelatedHelper",
    allowedFiles: ["src/config.ts"],
    allowedProcs: ["loadConfig"],
    requirements: [
      {
        id: "R1",
        description: "loadConfig must change behavior and return an error path on invalid input",
        kind: "behavior_change",
        file: "src/config.ts",
        procName: "loadConfig",
        expectedOutcome: "error",
      },
    ],
  };

  it("reports missing requirement when patch does not change target proc", () => {
    const res = evaluateDeltaSpec(beforeProg, beforeProg, spec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.missing.length).toBe(1);
    expect(res.value.extras.length).toBe(0);
    expect(res.value.progress.completionRatio).toBe(0);
    expect(res.value.solverHint).toContain("0/1 satisfied");
  });

  it("passes when target proc satisfies State_{n+1} and zero extra procs diverge", () => {
    const goodAfter = buildProgram([
      makeSimpleModule("src/config.ts", {
        loadConfig: {
          name: "loadConfig",
          owner: "module",
          params: ["localPath"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "branch",
              cond: { op: "local", name: "localPath" },
              trueNext: "n1",
              falseNext: "n2",
            },
            n1: {
              id: "n1",
              kind: "exit_ok",
              value: { op: "lit", value: "local" },
            },
            n2: {
              id: "n2",
              kind: "exit_error",
              reason: "missing localPath",
            },
          },
        },
        unrelatedHelper: {
          name: "unrelatedHelper",
          owner: "module",
          params: ["x"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "exit_ok",
              value: { op: "lit", value: 42 },
            },
          },
        },
      }),
    ]);

    const res = evaluateDeltaSpec(beforeProg, goodAfter, spec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(true);
    expect(res.value.satisfied.length).toBe(1);
    expect(res.value.missing.length).toBe(0);
    expect(res.value.extras.length).toBe(0);
    expect(res.value.progress.completionRatio).toBe(1);
    expect(res.value.solverHint).toContain("1/1 satisfied");
    expect(res.value.solverHint).toContain("extra_drift=0");
  });

  it("rejects scope creep when an unlisted sibling procedure also diverges", () => {
    const scopeCreepAfter = buildProgram([
      makeSimpleModule("src/config.ts", {
        loadConfig: {
          name: "loadConfig",
          owner: "module",
          params: ["localPath"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "exit_error",
              reason: "missing localPath",
            },
          },
        },
        unrelatedHelper: {
          name: "unrelatedHelper",
          owner: "module",
          params: ["x"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "exit_ok",
              value: { op: "lit", value: 99 },
            },
          },
        },
      }),
    ]);

    const res = evaluateDeltaSpec(beforeProg, scopeCreepAfter, spec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.satisfied.length).toBe(1);
    expect(res.value.extras.length).toBe(1);
    expect(res.value.extras[0]!.kind).toBe("EXTRA_PROC_DRIFT");
    expect(res.value.extras[0]!.procKey).toContain("unrelatedHelper");
    expect(res.value.solverHint).toContain("extra_drift=1");
  });

  it("verifies new_proc obligations and catches drift in non-target files", () => {
    const newProcSpec: BehavioralDeltaSpec = {
      id: "delta-add-validator",
      task: "Add validateApiKey helper in src/config.ts",
      allowedFiles: ["src/config.ts"],
      allowedProcs: ["validateApiKey"],
      requirements: [
        {
          id: "R1",
          description: "Add validateApiKey raising error on invalid key",
          kind: "new_proc",
          file: "src/config.ts",
          procName: "validateApiKey",
          expectedOutcome: "error",
        },
      ],
    };

    const baseProcs = beforeProg.modules.get("src/config.ts::module")!.procs;
    const afterWithExtraFile = buildProgram([
      makeSimpleModule("src/config.ts", {
        loadConfig: baseProcs["loadConfig"]!,
        unrelatedHelper: baseProcs["unrelatedHelper"]!,
        validateApiKey: {
          name: "validateApiKey",
          owner: "module",
          params: ["key"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "branch",
              cond: { op: "local", name: "key" },
              trueNext: "n1",
              falseNext: "n2",
            },
            n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: true } },
            n2: { id: "n2", kind: "exit_error", reason: "bad key" },
          },
        },
      }),
      makeSimpleModule("src/rogue.ts", {
        sneaky: {
          name: "sneaky",
          owner: "module",
          params: [],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 1 } } },
        },
      }),
    ]);

    const res = evaluateDeltaSpec(beforeProg, afterWithExtraFile, newProcSpec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.satisfied.length).toBe(1);
    expect(res.value.extras.length).toBe(1);
    expect(res.value.extras[0]!.kind).toBe("EXTRA_FILE_DRIFT");
    expect(res.value.extras[0]!.file).toBe("src/rogue.ts");
  });

  it("matches multi-owner file::owner::proc and owner::proc patterns and enforces path boundaries", () => {
    const makeOwnedModule = (
      file: string,
      owner: string,
      procs: V1IRModule["procs"],
    ): V1IRModule => ({
      version: "behavior-ir-v1",
      language: "py",
      file,
      owner,
      initialState: {},
      procs,
    });

    const beforeMulti = buildProgram([
      makeOwnedModule("llama_index/embeddings/openai.py", "OpenAIEmbedding", {
        __init__: {
          name: "__init__",
          owner: "OpenAIEmbedding",
          params: ["api_key"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: null } } },
        },
      }),
      makeOwnedModule("llama_index/embeddings/openai.py", "OtherEmbedding", {
        __init__: {
          name: "__init__",
          owner: "OtherEmbedding",
          params: ["api_key"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: null } } },
        },
      }),
      makeOwnedModule("llama_index/llms/azure_openai.py", "AzureOpenAI", {
        __init__: {
          name: "__init__",
          owner: "AzureOpenAI",
          params: ["api_key"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: null } } },
        },
      }),
    ]);

    const afterMulti = buildProgram([
      makeOwnedModule("llama_index/embeddings/openai.py", "OpenAIEmbedding", {
        __init__: {
          name: "__init__",
          owner: "OpenAIEmbedding",
          params: ["api_key"],
          entry: "n0",
          nodes: {
            n0: {
              id: "n0",
              kind: "branch",
              cond: { op: "local", name: "api_key" },
              trueNext: "n1",
              falseNext: "n2",
            },
            n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: true } },
            n2: { id: "n2", kind: "exit_error", reason: "missing key" },
          },
        },
      }),
      makeOwnedModule("llama_index/embeddings/openai.py", "OtherEmbedding", {
        __init__: {
          name: "__init__",
          owner: "OtherEmbedding",
          params: ["api_key"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: "drifted" } } },
        },
      }),
      makeOwnedModule("llama_index/llms/azure_openai.py", "AzureOpenAI", {
        __init__: {
          name: "__init__",
          owner: "AzureOpenAI",
          params: ["api_key"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: "azure-drifted" } } },
        },
      }),
    ]);

    const multiSpec: BehavioralDeltaSpec = {
      id: "delta-multi-owner-boundary",
      task: "Only OpenAIEmbedding::__init__ in openai.py may diverge",
      allowedFiles: ["openai.py"],
      allowedProcs: ["llama_index/embeddings/openai.py::OpenAIEmbedding::__init__"],
      requirements: [
        {
          id: "R1",
          description: "OpenAIEmbedding::__init__ validates api_key",
          kind: "behavior_change",
          file: "openai.py",
          owner: "OpenAIEmbedding",
          procName: "__init__",
          expectedOutcome: "error",
        },
      ],
    };

    const res = evaluateDeltaSpec(beforeMulti, afterMulti, multiSpec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.satisfied.length).toBe(1);
    expect(res.value.satisfied[0]!.matchedProcs).toEqual([
      "llama_index/embeddings/openai.py::OpenAIEmbedding::__init__",
    ]);
    // OtherEmbedding::__init__ in same file -> EXTRA_PROC_DRIFT; azure_openai.py -> EXTRA_FILE_DRIFT (not matched by "openai.py")
    const extraKinds = res.value.extras.map((e) => `${e.kind}:${e.procKey}`).sort();
    expect(extraKinds).toEqual([
      "EXTRA_FILE_DRIFT:llama_index/llms/azure_openai.py::AzureOpenAI::__init__",
      "EXTRA_PROC_DRIFT:llama_index/embeddings/openai.py::OtherEmbedding::__init__",
    ]);
  });

  it("enforces strict allowedProcs even when a requirement omits procName", () => {
    const strictSpec: BehavioralDeltaSpec = {
      id: "delta-strict-allowed-procs",
      task: "Only loadConfig may diverge even if requirement is file-scoped",
      allowedFiles: ["src/config.ts"],
      allowedProcs: ["src/config.ts::module::loadConfig"],
      requirements: [
        {
          id: "R1",
          description: "At least one procedure in src/config.ts changes with error path",
          kind: "behavior_change",
          file: "src/config.ts",
          expectedOutcome: "error",
        },
      ],
    };

    const afterBothDiverged = buildProgram([
      makeSimpleModule("src/config.ts", {
        loadConfig: {
          name: "loadConfig",
          owner: "module",
          params: ["localPath"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_error", reason: "invalid" } },
        },
        unrelatedHelper: {
          name: "unrelatedHelper",
          owner: "module",
          params: ["x"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 99 } } },
        },
      }),
    ]);

    const res = evaluateDeltaSpec(beforeProg, afterBothDiverged, strictSpec);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.satisfied.length).toBe(1);
    expect(res.value.extras.length).toBe(1);
    expect(res.value.extras[0]!.kind).toBe("EXTRA_PROC_DRIFT");
    expect(res.value.extras[0]!.procKey).toBe("src/config.ts::module::unrelatedHelper");
  });

  it("deduplicates EXTRA_FILE_DRIFT to one crisp finding per non-target file across multi-proc files", () => {
    const afterWithLargeRogueFile = buildProgram([
      makeSimpleModule("src/config.ts", {
        loadConfig: {
          name: "loadConfig",
          owner: "module",
          params: ["localPath"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_error", reason: "invalid" } },
        },
        unrelatedHelper: {
          name: "unrelatedHelper",
          owner: "module",
          params: ["x"],
          entry: "n0",
          nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 42 } } },
        },
      }),
      makeSimpleModule("src/rogue.ts", {
        fn1: { name: "fn1", owner: "module", params: [], entry: "n0", nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 1 } } } },
        fn2: { name: "fn2", owner: "module", params: [], entry: "n0", nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 2 } } } },
        fn3: { name: "fn3", owner: "module", params: [], entry: "n0", nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 3 } } } },
      }),
    ]);

    const res = evaluateDeltaSpec(beforeProg, afterWithLargeRogueFile, {
      id: "delta-dedup-extra-file",
      task: "Update loadConfig only",
      allowedFiles: ["src/config.ts"],
      allowedProcs: ["src/config.ts::module::loadConfig"],
      requirements: [
        {
          id: "R1",
          description: "loadConfig errors on invalid input",
          kind: "behavior_change",
          file: "src/config.ts",
          procName: "loadConfig",
          expectedOutcome: "error",
        },
      ],
    });
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.passed).toBe(false);
    expect(res.value.extras.length).toBe(1);
    expect(res.value.extras[0]!.kind).toBe("EXTRA_FILE_DRIFT");
    expect(res.value.extras[0]!.file).toBe("src/rogue.ts");
    expect(res.value.extras[0]!.detail).toContain("(3 procs)");
  });
});
