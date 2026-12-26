import { describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkBehaviorProgram, type IRModule } from "../src/graph-evaluator.ts";
import {
  evaluatePreWriteBehavioralGateFromIR,
  formatBehavioralGateFeedback,
} from "../src/behavioral-pre-write-gate.ts";
import { deriveDeltaSpecFromTask } from "../src/behavior-ir-v2/delta-planner.ts";
import {
  createDeltaSession,
  evaluateStopReadiness,
  formatSessionProgressHint,
  recordDeltaCheckpoint,
} from "../src/behavior-ir-v2/delta-session.ts";
import {
  createDefaultV2GateRegistry,
  type V1IRModule,
  type V1IRProgram,
} from "../src/behavior-ir-v2/index.ts";

function buildProgram(modules: readonly V1IRModule[]): V1IRProgram {
  return linkBehaviorProgram(modules);
}

function makeModule(
  file: string,
  owner: string,
  procs: V1IRModule["procs"],
): V1IRModule {
  return {
    version: "behavior-ir-v1",
    language: "ts",
    file,
    owner,
    initialState: {},
    procs,
  };
}

describe("BehaviorIR v2 delta-planner (Step 2: Task -> BehavioralDeltaSpec)", () => {
  const beforeProg = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: {
        name: "loadConfig",
        owner: "ConfigService",
        params: ["localPath"],
        entry: "n0",
        nodes: {
          n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: "global" } },
        },
      },
      saveConfig: {
        name: "saveConfig",
        owner: "ConfigService",
        params: ["data"],
        entry: "n0",
        nodes: {
          n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: true } },
        },
      },
      unrelatedHelper: {
        name: "unrelatedHelper",
        owner: "ConfigService",
        params: ["x"],
        entry: "n0",
        nodes: {
          n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 42 } },
        },
      },
    }),
  ]);

  it("derives allowedFiles, allowedProcs, error obligations, new_proc, exclusions, and forbid_effect from task text", () => {
    const res = deriveDeltaSpecFromTask({
      id: "plan-config-hardening",
      task: [
        "Update `src/config.ts` (`ConfigService.loadConfig`) to reject invalid paths and implement `validatePath`.",
        "Requirements:",
        "- In `src/config.ts`, implement `validatePath(raw)` raising ValueError on invalid path.",
        "- Update `ConfigService.loadConfig` to validate using `validatePath` and reject empty paths.",
        "- Do not touch `unrelatedHelper`.",
        "- Never db.query inside a loop.",
      ].join("\n"),
      beforeProgram: beforeProg,
    });

    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    const spec = res.value;
    expect(spec.allowedFiles).toEqual(["src/config.ts"]);
    expect(spec.allowedProcs).toContain("src/config.ts::ConfigService::loadConfig");
    expect(spec.allowedProcs.some((p) => p.includes("validatePath"))).toBe(true);
    expect(spec.allowedProcs.some((p) => p.includes("unrelatedHelper"))).toBe(false);

    const loadReq = spec.requirements.find((r) => r.procName === "loadConfig");
    expect(loadReq?.kind).toBe("behavior_change");
    expect(loadReq?.expectedOutcome).toBe("error");
    expect(loadReq?.requiredEffectSubstr).toContain("validatePath");

    const newReq = spec.requirements.find((r) => r.procName === "validatePath");
    expect(newReq?.kind).toBe("new_proc");
    expect(newReq?.expectedOutcome).toBe("error");

    const forbidReq = spec.requirements.find((r) => r.kind === "forbid_effect");
    expect(forbidReq?.forbidLoopEffectSubstr).toEqual(["db.query"]);
  });

  it("respects explicit targetFiles, targetProcs, and explicitRequirements overrides", () => {
    const res = deriveDeltaSpecFromTask({
      id: "plan-explicit-targets",
      task: "Refactor configuration loading and add a helper",
      beforeProgram: beforeProg,
      targetFiles: ["src/config.ts"],
      targetProcs: ["ConfigService::loadConfig", "src/config.ts::ConfigService::validatePath"],
    });
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.requirements.length).toBe(2);
    expect(res.value.requirements[0]!.kind).toBe("behavior_change");
    expect(res.value.requirements[0]!.procName).toBe("loadConfig");
    expect(res.value.requirements[1]!.kind).toBe("new_proc");
    expect(res.value.requirements[1]!.procName).toBe("validatePath");
    expect(res.value.allowedProcs).toEqual([
      "src/config.ts::ConfigService::loadConfig",
      "src/config.ts::ConfigService::validatePath",
    ]);

    const overrideRes = deriveDeltaSpecFromTask({
      id: "plan-explicit-reqs",
      task: "Custom contract",
      beforeProgram: beforeProg,
      explicitRequirements: [
        {
          id: "CUSTOM-1",
          description: "Save must change",
          kind: "behavior_change",
          file: "src/config.ts",
          owner: "ConfigService",
          procName: "saveConfig",
        },
      ],
    });
    expect(overrideRes.tag).toBe("Ok");
    if (overrideRes.tag !== "Ok") return;
    expect(overrideRes.value.requirements[0]!.id).toBe("CUSTOM-1");
    expect(overrideRes.value.allowedFiles).toEqual(["src/config.ts"]);
    expect(overrideRes.value.allowedProcs).toEqual(["src/config.ts::ConfigService::saveConfig"]);
  });

  it("returns typed DeltaPlanError on empty id, empty task, or unmatchable task", () => {
    const e1 = deriveDeltaSpecFromTask({ id: "  ", task: "x", beforeProgram: beforeProg });
    expect(e1.tag).toBe("Err");
    if (e1.tag === "Err") expect(e1.error.kind).toBe("EmptySpecId");

    const e2 = deriveDeltaSpecFromTask({ id: "id1", task: "   ", beforeProgram: beforeProg });
    expect(e2.tag).toBe("Err");
    if (e2.tag === "Err") expect(e2.error.kind).toBe("EmptyTask");

    const e3 = deriveDeltaSpecFromTask({
      id: "id2",
      task: "Make things cleaner overall",
      beforeProgram: beforeProg,
    });
    expect(e3.tag).toBe("Err");
    if (e3.tag === "Err") expect(e3.error.kind).toBe("NoCandidateRequirements");
  });
});

describe("BehaviorIR v2 delta-session (Step 2: Live Edit Loop & Stop Readiness)", () => {
  const baseLoadProc: V1IRModule["procs"][string] = {
    name: "loadConfig",
    owner: "ConfigService",
    params: ["localPath"],
    entry: "n0",
    nodes: {
      n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: "global" } },
    },
  };
  const baseSaveProc: V1IRModule["procs"][string] = {
    name: "saveConfig",
    owner: "ConfigService",
    params: ["data"],
    entry: "n0",
    nodes: {
      n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: true } },
    },
  };
  const baseUnrelatedProc: V1IRModule["procs"][string] = {
    name: "unrelatedHelper",
    owner: "ConfigService",
    params: ["x"],
    entry: "n0",
    nodes: {
      n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 42 } },
    },
  };

  const updatedLoadProc: V1IRModule["procs"][string] = {
    name: "loadConfig",
    owner: "ConfigService",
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
      n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: "local" } },
      n2: { id: "n2", kind: "exit_error", reason: "empty localPath" },
    },
  };

  const updatedSaveProc: V1IRModule["procs"][string] = {
    name: "saveConfig",
    owner: "ConfigService",
    params: ["data"],
    entry: "n0",
    nodes: {
      n0: {
        id: "n0",
        kind: "branch",
        cond: { op: "local", name: "data" },
        trueNext: "n1",
        falseNext: "n2",
      },
      n1: { id: "n1", kind: "exit_ok", value: { op: "lit", value: "saved" } },
      n2: { id: "n2", kind: "exit_error", reason: "invalid data" },
    },
  };

  const driftedUnrelatedProc: V1IRModule["procs"][string] = {
    name: "unrelatedHelper",
    owner: "ConfigService",
    params: ["x"],
    entry: "n0",
    nodes: {
      n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 999 } },
    },
  };

  const state0 = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: baseLoadProc,
      saveConfig: baseSaveProc,
      unrelatedHelper: baseUnrelatedProc,
    }),
  ]);

  const statePartial = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: updatedLoadProc,
      saveConfig: baseSaveProc,
      unrelatedHelper: baseUnrelatedProc,
    }),
  ]);

  const stateScopeCreep = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: updatedLoadProc,
      saveConfig: updatedSaveProc,
      unrelatedHelper: driftedUnrelatedProc,
    }),
  ]);

  const stateExtraFile = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: updatedLoadProc,
      saveConfig: updatedSaveProc,
      unrelatedHelper: baseUnrelatedProc,
    }),
    makeModule("src/rogue.ts", "Rogue", {
      sneaky: {
        name: "sneaky",
        owner: "Rogue",
        params: [],
        entry: "n0",
        nodes: { n0: { id: "n0", kind: "exit_ok", value: { op: "lit", value: 1 } } },
      },
    }),
  ]);

  const stateConverged = buildProgram([
    makeModule("src/config.ts", "ConfigService", {
      loadConfig: updatedLoadProc,
      saveConfig: updatedSaveProc,
      unrelatedHelper: baseUnrelatedProc,
    }),
  ]);

  it("tracks State_0 -> partial -> scope_creep -> extra_file -> converged with Lyapunov potential and stop gate", () => {
    const specRes = deriveDeltaSpecFromTask({
      id: "session-multi-step",
      task: "Update `ConfigService.loadConfig` and `ConfigService.saveConfig` in `src/config.ts` to reject invalid input. Do not touch `unrelatedHelper`.",
      beforeProgram: state0,
    });
    expect(specRes.tag).toBe("Ok");
    if (specRes.tag !== "Ok") return;

    const sessRes = createDeltaSession(specRes.value, state0);
    expect(sessRes.tag).toBe("Ok");
    if (sessRes.tag !== "Ok") return;

    // Pre-stop before any edit -> BLOCK
    const stop0 = evaluateStopReadiness(sessRes.value);
    expect(stop0.allowStop).toBe(false);
    expect(stop0.satisfiedCount).toBe(0);
    expect(stop0.requiredCount).toBe(2);
    expect(stop0.remainingHints.length).toBe(2);

    // Step 1: State_0 (no change) -> stalled, V=2 (delta 0)
    const step1Res = recordDeltaCheckpoint(sessRes.value, state0, "empty");
    expect(step1Res.tag).toBe("Ok");
    if (step1Res.tag !== "Ok") return;
    expect(step1Res.value.checkpoint.trend).toBe("stalled");
    expect(step1Res.value.checkpoint.lyapunovPotential).toBe(2);
    expect(step1Res.value.checkpoint.lyapunovDelta).toBe(0);

    // Step 2: partial (R1 satisfied, R2 missing) -> improving, V=1 (delta -1)
    const step2Res = recordDeltaCheckpoint(step1Res.value.session, statePartial, "partial");
    expect(step2Res.tag).toBe("Ok");
    if (step2Res.tag !== "Ok") return;
    const cp2 = step2Res.value.checkpoint;
    expect(cp2.trend).toBe("improving");
    expect(cp2.lyapunovPotential).toBe(1);
    expect(cp2.lyapunovDelta).toBe(-1);
    expect(cp2.newlySatisfiedIds).toEqual(["R1"]);
    expect(cp2.newlyIntroducedExtras.length).toBe(0);
    expect(formatSessionProgressHint(cp2)).toContain("[improving V=1 (-1)]");
    expect(evaluateStopReadiness(step2Res.value.session).allowStop).toBe(false);

    // Step 3: scope_creep (R1+R2 satisfied, EXTRA_PROC_DRIFT on unrelatedHelper) -> regressing, V=2 (delta +1)
    const step3Res = recordDeltaCheckpoint(step2Res.value.session, stateScopeCreep, "scope_creep");
    expect(step3Res.tag).toBe("Ok");
    if (step3Res.tag !== "Ok") return;
    const cp3 = step3Res.value.checkpoint;
    expect(cp3.trend).toBe("regressing");
    expect(cp3.lyapunovPotential).toBe(2);
    expect(cp3.lyapunovDelta).toBe(1);
    expect(cp3.newlySatisfiedIds).toEqual(["R2"]);
    expect(cp3.newlyIntroducedExtras.length).toBe(1);
    expect(cp3.newlyIntroducedExtras[0]!.kind).toBe("EXTRA_PROC_DRIFT");
    expect(cp3.progressHint).toContain("NEW_DRIFT=[EXTRA_PROC_DRIFT(");
    const stopCreep = evaluateStopReadiness(step3Res.value.session);
    expect(stopCreep.allowStop).toBe(false);
    expect(stopCreep.revertExtraHints.length).toBe(1);
    expect(stopCreep.revertExtraHints[0]).toContain("unrelatedHelper");

    // Step 4: extra_file (reverted unrelatedHelper, added rogue file) -> NEW_DRIFT EXTRA_FILE_DRIFT
    const step4Res = recordDeltaCheckpoint(step3Res.value.session, stateExtraFile, "extra_file");
    expect(step4Res.tag).toBe("Ok");
    if (step4Res.tag !== "Ok") return;
    const cp4 = step4Res.value.checkpoint;
    expect(cp4.trend).toBe("regressing");
    expect(cp4.newlyIntroducedExtras.some((e) => e.kind === "EXTRA_FILE_DRIFT")).toBe(true);
    expect(cp4.resolvedExtras.some((e) => e.kind === "EXTRA_PROC_DRIFT")).toBe(true);
    expect(evaluateStopReadiness(step4Res.value.session).allowStop).toBe(false);

    // Step 5: converged (2/2 satisfied, 0 extras) -> converged, V=0, allowStop=true
    const step5Res = recordDeltaCheckpoint(step4Res.value.session, stateConverged, "converged");
    expect(step5Res.tag).toBe("Ok");
    if (step5Res.tag !== "Ok") return;
    const cp5 = step5Res.value.checkpoint;
    expect(cp5.trend).toBe("converged");
    expect(cp5.lyapunovPotential).toBe(0);
    expect(cp5.lyapunovDelta).toBe(-2);
    expect(cp5.resolvedExtras.some((e) => e.kind === "EXTRA_FILE_DRIFT")).toBe(true);
    const stopFinal = evaluateStopReadiness(step5Res.value.session);
    expect(stopFinal.allowStop).toBe(true);
    expect(stopFinal.remainingHints).toEqual([]);
    expect(stopFinal.revertExtraHints).toEqual([]);
    expect(stopFinal.summary).toContain("pre-stop ALLOW");
  });

  it("integrates optionally into evaluatePreWriteBehavioralGateFromIR with zero impact when omitted", () => {
    const beforeMod = makeModule("src/config.ts", "ConfigService", {
      loadConfig: baseLoadProc,
      saveConfig: baseSaveProc,
      unrelatedHelper: baseUnrelatedProc,
    });
    const creepMod = makeModule("src/config.ts", "ConfigService", {
      loadConfig: updatedLoadProc,
      saveConfig: updatedSaveProc,
      unrelatedHelper: driftedUnrelatedProc,
    });

    // Without deltaSession: delta fields remain undefined
    const plainRes = evaluatePreWriteBehavioralGateFromIR({
      editedFile: "src/config.ts",
      beforeModules: [beforeMod],
      afterModules: [creepMod],
      mode: "advisory",
    });
    expect(plainRes.nextDeltaSession).toBeUndefined();
    expect(plainRes.deltaVerification).toBeUndefined();
    expect(plainRes.deltaCheckpoint).toBeUndefined();
    expect(plainRes.deltaHint).toBeUndefined();

    // With deltaSession: emits checkpoint, nextDeltaSession, and deltaHint in feedback
    const specRes = deriveDeltaSpecFromTask({
      id: "gate-delta-wire",
      task: "Update `ConfigService.loadConfig` and `ConfigService.saveConfig` in `src/config.ts` to reject invalid input.",
      beforeProgram: state0,
    });
    expect(specRes.tag).toBe("Ok");
    if (specRes.tag !== "Ok") return;
    const sessRes = createDeltaSession(specRes.value, state0);
    expect(sessRes.tag).toBe("Ok");
    if (sessRes.tag !== "Ok") return;

    const gateRes = evaluatePreWriteBehavioralGateFromIR({
      editedFile: "src/config.ts",
      beforeModules: [beforeMod],
      afterModules: [creepMod],
      mode: "advisory",
      deltaSession: sessRes.value,
    });
    expect(gateRes.deltaCheckpoint).toBeDefined();
    expect(gateRes.deltaCheckpoint?.trend).toBe("regressing");
    expect(gateRes.deltaCheckpoint?.newlyIntroducedExtras[0]?.kind).toBe("EXTRA_PROC_DRIFT");
    expect(gateRes.nextDeltaSession?.checkpoints.length).toBe(1);
    const feedback = formatBehavioralGateFeedback(gateRes);
    expect(feedback).toContain("NEW_DRIFT=[EXTRA_PROC_DRIFT(");
  });

  it("flags regressed requirements when a subsequent edit reverts a previously satisfied obligation", () => {
    const specRes = deriveDeltaSpecFromTask({
      id: "session-regression-check",
      task: "Update `ConfigService.loadConfig` and `ConfigService.saveConfig` in `src/config.ts` to reject invalid input.",
      beforeProgram: state0,
    });
    expect(specRes.tag).toBe("Ok");
    if (specRes.tag !== "Ok") return;

    const sessRes = createDeltaSession(specRes.value, state0);
    expect(sessRes.tag).toBe("Ok");
    if (sessRes.tag !== "Ok") return;

    const s1 = recordDeltaCheckpoint(sessRes.value, statePartial, "partial");
    expect(s1.tag).toBe("Ok");
    if (s1.tag !== "Ok") return;
    expect(s1.value.checkpoint.trend).toBe("improving");

    const s2 = recordDeltaCheckpoint(s1.value.session, state0, "reverted");
    expect(s2.tag).toBe("Ok");
    if (s2.tag !== "Ok") return;
    expect(s2.value.checkpoint.trend).toBe("regressing");
    expect(s2.value.checkpoint.regressedRequirementIds).toEqual(["R1"]);
    expect(s2.value.checkpoint.progressHint).toContain("-regressed=[R1]");
  });
});

/* =========================================================================
 * Real Polyglot OSS Step 2 End-to-End Verification (redmine-cli, opencode, llama_index)
 * ========================================================================= */

const OSS_BASE = process.env["AILERON_OSS_STEP1_DIR"] ?? "";

function hasWingboxAndOssFixtures(): boolean {
  if (!existsSync(join(OSS_BASE, "prompts", "redmine-cli.txt"))) return false;
  const probe = spawnSync("wingbox", ["--version"], { encoding: "utf8" });
  return probe.status === 0;
}

function extractOssModules(files: Readonly<Record<string, string>>): readonly IRModule[] {
  const proc = spawnSync("wingbox", ["behavior-ir", "--stdin"], {
    input: JSON.stringify(files),
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
  if (proc.status !== 0) {
    throw new Error(`wingbox behavior-ir failed: ${proc.stderr}`);
  }
  const parsed: unknown = JSON.parse(proc.stdout);
  if (Array.isArray(parsed)) return parsed as readonly IRModule[];
  if (
    parsed &&
    typeof parsed === "object" &&
    "modules" in parsed &&
    Array.isArray((parsed as { readonly modules: unknown }).modules)
  ) {
    return (parsed as { readonly modules: readonly IRModule[] }).modules;
  }
  throw new Error("Unexpected wingbox behavior-ir output format");
}

function readRepoFiles(
  repoDir: string,
  relPaths: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of relPaths) {
    out[rel] = readFileSync(join(repoDir, rel), "utf8");
  }
  return out;
}

function applyPatchToRepoFiles(
  repoDir: string,
  patchPath: string,
  relPaths: readonly string[],
): Record<string, string> {
  const tmpDir = mkdtempSync(join(tmpdir(), "oss-step2-verify-"));
  try {
    execFileSync("git", ["clone", "--quiet", repoDir, tmpDir]);
    execFileSync("git", ["-C", tmpDir, "apply", patchPath]);
    return readRepoFiles(tmpDir, relPaths);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

interface OssStep2Case {
  readonly name: string;
  readonly language: string;
  readonly files: readonly string[];
  readonly promptFile: string;
  readonly goldPatch: string;
  readonly codexPatch: string;
  readonly expectedReqCount: number;
  readonly expectedCreepProcSubstr: string;
  readonly injectScopeCreep: (files: Readonly<Record<string, string>>) => Record<string, string>;
}

const OSS_CASES: readonly OssStep2Case[] = [
  {
    name: "redmine-cli",
    language: "Go",
    files: ["internal/config/config.go"],
    promptFile: join(OSS_BASE, "prompts", "redmine-cli.txt"),
    goldPatch: join(OSS_BASE, "gold", "redmine-cli.patch"),
    codexPatch: join(OSS_BASE, "codex", "redmine-cli.patch"),
    expectedReqCount: 1,
    expectedCreepProcSubstr: "SetEditor",
    injectScopeCreep(files) {
      const target = "internal/config/config.go";
      const src = files[target]!;
      const needle =
        "func (r *Red_t) SetEditor(v string) error {\n\tr.Config.Editor = v\n\treturn nil\n}";
      return {
        ...files,
        [target]: src.replace(
          needle,
          'func (r *Red_t) SetEditor(v string) error {\n\tif v == "" {\n\t\treturn errors.New("empty editor")\n\t}\n\tr.Config.Editor = v\n\treturn nil\n}',
        ),
      };
    },
  },
  {
    name: "opencode",
    language: "TypeScript",
    files: ["packages/opencode/src/snapshot/index.ts"],
    promptFile: join(OSS_BASE, "prompts", "opencode.txt"),
    goldPatch: join(OSS_BASE, "gold", "opencode.patch"),
    codexPatch: join(OSS_BASE, "codex", "opencode.patch"),
    expectedReqCount: 3,
    expectedCreepProcSubstr: "Snapshot::restore",
    injectScopeCreep(files) {
      const target = "packages/opencode/src/snapshot/index.ts";
      const src = files[target]!;
      const needle =
        '  export async function restore(snapshot: string) {\n    log.info("restore", { commit: snapshot })';
      return {
        ...files,
        [target]: src.replace(
          needle,
          '  export async function restore(snapshot: string) {\n    if (!snapshot) throw new Error("empty snapshot")\n    log.info("restore", { commit: snapshot })',
        ),
      };
    },
  },
  {
    name: "llama_index",
    language: "Python",
    files: [
      "llama_index/llms/openai_utils.py",
      "llama_index/llms/openai.py",
      "llama_index/embeddings/openai.py",
    ],
    promptFile: join(OSS_BASE, "prompts", "llama_index.txt"),
    goldPatch: join(OSS_BASE, "gold", "llama_index.patch"),
    codexPatch: join(OSS_BASE, "codex", "llama_index.patch"),
    expectedReqCount: 3,
    expectedCreepProcSubstr: "_get_query_embedding",
    injectScopeCreep(files) {
      const target = "llama_index/embeddings/openai.py";
      const src = files[target]!;
      const needle =
        '    def _get_query_embedding(self, query: str) -> List[float]:\n        """Get query embedding."""';
      return {
        ...files,
        [target]: src.replace(
          needle,
          '    def _get_query_embedding(self, query: str) -> List[float]:\n        """Get query embedding."""\n        if not query:\n            raise ValueError("empty query")',
        ),
      };
    },
  },
];

describe("BehaviorIR v2 Step 2 Real Polyglot OSS End-to-End Verification", () => {
  const runOss = hasWingboxAndOssFixtures();
  const testFn = runOss ? it : it.skip;

  testFn(
    "derives specs directly from raw OSS prompts and tracks empty -> scope_creep -> gold and codex_astra_high",
    () => {
      const registry = createDefaultV2GateRegistry();
      const summaryRows: string[] = [];

      for (const c of OSS_CASES) {
        const repoDir = join(OSS_BASE, c.name);
        const promptText = readFileSync(c.promptFile, "utf8");
        const baseFiles = readRepoFiles(repoDir, c.files);
        const goldFiles = applyPatchToRepoFiles(repoDir, c.goldPatch, c.files);
        const codexFiles = applyPatchToRepoFiles(repoDir, c.codexPatch, c.files);
        const creepFiles = c.injectScopeCreep(goldFiles);

        const beforeProg = linkBehaviorProgram(extractOssModules(baseFiles));
        const creepProg = linkBehaviorProgram(extractOssModules(creepFiles));
        const goldProg = linkBehaviorProgram(extractOssModules(goldFiles));
        const codexProg = linkBehaviorProgram(extractOssModules(codexFiles));

        // 1. Deterministic planner derives BehavioralDeltaSpec purely from raw task prompt + beforeProgram
        const specRes = deriveDeltaSpecFromTask({
          id: `step2-oss-${c.name}`,
          task: promptText,
          beforeProgram: beforeProg,
        });
        expect(specRes.tag).toBe("Ok");
        if (specRes.tag !== "Ok") continue;
        const spec = specRes.value;
        expect(spec.requirements.length).toBe(c.expectedReqCount);

        // 2. Trajectory A: empty -> scope_creep -> gold
        const sessRes = createDeltaSession(spec, beforeProg, { registry });
        expect(sessRes.tag).toBe("Ok");
        if (sessRes.tag !== "Ok") continue;

        const cpEmptyRes = recordDeltaCheckpoint(sessRes.value, beforeProg, "empty");
        expect(cpEmptyRes.tag).toBe("Ok");
        if (cpEmptyRes.tag !== "Ok") continue;
        const cpEmpty = cpEmptyRes.value.checkpoint;
        expect(cpEmpty.trend).toBe("stalled");
        expect(cpEmpty.verification.passed).toBe(false);
        expect(evaluateStopReadiness(cpEmptyRes.value.session).allowStop).toBe(false);

        const cpCreepRes = recordDeltaCheckpoint(cpEmptyRes.value.session, creepProg, "scope_creep");
        expect(cpCreepRes.tag).toBe("Ok");
        if (cpCreepRes.tag !== "Ok") continue;
        const cpCreep = cpCreepRes.value.checkpoint;
        expect(cpCreep.trend).toBe("regressing");
        expect(cpCreep.newlyIntroducedExtras.some((e) => e.kind === "EXTRA_PROC_DRIFT")).toBe(true);
        expect(
          cpCreep.newlyIntroducedExtras.some((e) => e.procKey.includes(c.expectedCreepProcSubstr)),
        ).toBe(true);
        const stopCreep = evaluateStopReadiness(cpCreepRes.value.session);
        expect(stopCreep.allowStop).toBe(false);
        expect(stopCreep.revertExtraHints.some((h) => h.includes(c.expectedCreepProcSubstr))).toBe(true);

        const cpGoldRes = recordDeltaCheckpoint(cpCreepRes.value.session, goldProg, "gold");
        expect(cpGoldRes.tag).toBe("Ok");
        if (cpGoldRes.tag !== "Ok") continue;
        const cpGold = cpGoldRes.value.checkpoint;
        expect(cpGold.trend).toBe("converged");
        expect(cpGold.lyapunovPotential).toBe(0);
        expect(cpGold.resolvedExtras.some((e) => e.kind === "EXTRA_PROC_DRIFT")).toBe(true);
        expect(evaluateStopReadiness(cpGoldRes.value.session).allowStop).toBe(true);

        // 3. Trajectory B: empty -> codex_astra_high
        const codexSessRes = createDeltaSession(spec, beforeProg, { registry });
        expect(codexSessRes.tag).toBe("Ok");
        if (codexSessRes.tag !== "Ok") continue;
        const cpCodexEmptyRes = recordDeltaCheckpoint(codexSessRes.value, beforeProg, "empty");
        expect(cpCodexEmptyRes.tag).toBe("Ok");
        if (cpCodexEmptyRes.tag !== "Ok") continue;
        const cpCodexRes = recordDeltaCheckpoint(
          cpCodexEmptyRes.value.session,
          codexProg,
          "codex_astra_high",
        );
        expect(cpCodexRes.tag).toBe("Ok");
        if (cpCodexRes.tag !== "Ok") continue;
        const cpCodex = cpCodexRes.value.checkpoint;
        expect(cpCodex.trend).toBe("converged");
        expect(cpCodex.lyapunovPotential).toBe(0);
        expect(evaluateStopReadiness(cpCodexRes.value.session).allowStop).toBe(true);

        summaryRows.push(
          `| ${c.name} | ${c.language} | ${spec.requirements.length} | empty (${cpEmpty.trend}, V=${cpEmpty.lyapunovPotential}, stop=BLOCK) -> scope_creep (${cpCreep.trend}, V=${cpCreep.lyapunovPotential}, NEW_DRIFT=${cpCreep.newlyIntroducedExtras.map((e) => e.procKey.split("::").slice(-2).join("::")).join(",")}, stop=BLOCK) -> gold (${cpGold.trend}, V=${cpGold.lyapunovPotential}, stop=ALLOW) | codex_astra_high (${cpCodex.trend}, V=${cpCodex.lyapunovPotential}, ${cpCodex.verification.progress.satisfiedCount}/${cpCodex.verification.progress.requiredCount}, extra=0, stop=ALLOW) |`,
        );
      }

      if (summaryRows.length > 0) {
        console.log("\n=== Step 2 Real OSS Planner + DeltaSession Verification ===");
        console.log("| Repo | Lang | Derived Reqs | Trajectory: empty -> scope_creep -> gold | Codex gpt-6.3-astra (high) |");
        console.log("|---|---|---|---|---|");
        for (const row of summaryRows) {
          console.log(row);
        }
      }
    },
    60_000,
  );
});
