import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../src/cli.ts";
import {
  extractInitialMapCandidateFiles,
  extractPromptCandidateFiles,
  initializeDeltaSessionForCli,
  parseBehavioralDeltaSpecValue,
  selectTurn0DeltaCandidateFiles,
} from "../src/delta-cli.ts";
import { IdeBus } from "../src/ide-bus.ts";
import { createHookServer } from "../../aileron-ide/src/hook-server.ts";
import {
  evaluateV3Gate,
  upgradeLegacyDeltaSpecToV3,
} from "../../aileron-ide/src/behavior-ir-v3/index.ts";
import {
  createDeltaSession,
  deriveDeltaSpecFromTask,
  type BehavioralDeltaSpec,
} from "../../aileron-ide/src/behavior-ir-v2/index.ts";
import { extractBehaviorIRFromFiles } from "../../aileron-ide/src/behavior-engine.ts";
import { linkBehaviorProgram } from "../../aileron-ide/src/graph-evaluator.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Step 3.1 CLI flags & pure delta-cli helpers", () => {
  it("parses --delta-auto, --delta-spec, and rejects combining both", () => {
    const autoRes = parseCliArgs(["--delta-auto", "--modules", "none", "Fix bug"]);
    expect(autoRes.tag).toBe("Ok");
    if (autoRes.tag === "Ok") {
      expect(autoRes.value.deltaAuto).toBe(true);
      expect(autoRes.value.deltaSpecPath).toBeUndefined();
    }

    const specRes = parseCliArgs(["--delta-spec", "spec.json", "Fix bug"]);
    expect(specRes.tag).toBe("Ok");
    if (specRes.tag === "Ok") {
      expect(specRes.value.deltaAuto).toBe(false);
      expect(specRes.value.deltaSpecPath?.endsWith("spec.json")).toBe(true);
    }

    const bothRes = parseCliArgs(["--delta-auto", "--delta-spec", "spec.json", "Fix bug"]);
    expect(bothRes.tag).toBe("Err");
  });

  it("validates BehavioralDeltaSpec JSON strictly via Result without throwing", () => {
    const okRes = parseBehavioralDeltaSpecValue({
      id: "spec-1",
      task: "Update loadConfig",
      allowedFiles: ["./src/config.ts"],
      allowedProcs: ["src/config.ts::Config::loadConfig"],
      allowTestFiles: true,
      requirements: [
        {
          id: "R1",
          description: "Validate path",
          kind: "behavior_change",
          file: "src/config.ts",
          procName: "loadConfig",
          expectedOutcome: "error",
        },
      ],
    });
    expect(okRes.tag).toBe("Ok");
    if (okRes.tag === "Ok") {
      expect(okRes.value.allowedFiles).toEqual(["src/config.ts"]);
      expect(okRes.value.allowTestFiles).toBe(true);
      expect(okRes.value.requirements.length).toBe(1);
    }

    expect(parseBehavioralDeltaSpecValue(null).tag).toBe("Err");
    expect(parseBehavioralDeltaSpecValue({ id: "", task: "x", requirements: [] }).tag).toBe("Err");
    expect(
      parseBehavioralDeltaSpecValue({
        id: "x",
        task: "y",
        requirements: [{ id: "R1", description: "d", kind: "invalid_kind" }],
      }).tag,
    ).toBe("Err");
  });

  it("extracts prompt and initialTaskMap candidate files while filtering private/test noise", () => {
    const promptFiles = extractPromptCandidateFiles(
      "Fix `src/config.ts` and internal/config/config.go without touching .wingbox/index.ts",
    );
    expect(promptFiles).toEqual(["src/config.ts", "internal/config/config.go"]);

    const mapFiles = extractInitialMapCandidateFiles(
      "map: src/core/runner.ts (used by src/cli.ts); tests: tests/runner.test.ts",
    );
    expect(mapFiles).toEqual(["src/core/runner.ts", "src/cli.ts"]);

    const selected = selectTurn0DeltaCandidateFiles({
      promptFiles,
      mapFiles,
      fileExists: (rel) => rel === "src/config.ts" || rel === "src/core/runner.ts",
    });
    expect(selected).toEqual(["src/config.ts", "src/core/runner.ts"]);
  });

  it("skips cleanly on unmatchable vague prompts in --delta-auto without creating .wingbox", () => {
    const root = createTempDir("delta-auto-skip-");
    writeFile(
      root,
      "src/app.ts",
      "export function greet(name: string): string { return 'hi ' + name; }\n",
    );

    const outcome = initializeDeltaSessionForCli({
      cwd: root,
      prompt: "Make the codebase cleaner overall",
      deltaAuto: true,
      initialMap: "map: src/app.ts",
    });
    expect(outcome.tag).toBe("Skipped");
    expect(existsSync(join(root, ".wingbox"))).toBe(false);
  });
});

describe("Step 3.1 IdeBus DeltaSession revert, test-file allowance, and v3 compatibility", () => {
  const baseConfigTs = [
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    return localPath || 'global';",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  const updatedConfigTs = [
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    if (!localPath) {",
    "      throw new Error('missing path');",
    "    }",
    "    return localPath;",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  const updatedWithPrivateHelperTs = [
    "function normalizeLocalPath(p: string): string {",
    "  return p.trim();",
    "}",
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    const norm = normalizeLocalPath(localPath);",
    "    if (!norm) {",
    "      throw new Error('missing path');",
    "    }",
    "    return norm;",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  it("does not flag test files when allowTestFiles=true, and clears EXTRA_FILE_DRIFT when non-target file is reverted", () => {
    const root = createTempDir("delta-idebus-");
    writeFile(root, "src/config.ts", baseConfigTs);
    writeFile(root, "src/other.ts", "export function ping(): number { return 1; }\n");

    const init = initializeDeltaSessionForCli({
      cwd: root,
      prompt:
        "Update `ConfigService.loadConfig` in `src/config.ts` to throw an error on empty path.",
      deltaAuto: true,
      initialMap: null,
    });
    expect(init.tag).toBe("Attached");
    if (init.tag !== "Attached") return;
    expect(init.spec.allowTestFiles).toBe(true);

    const checkpoints: number[] = [];
    const bus = new IdeBus(root, new Set(), {
      onDeltaCheckpoint: (cp) => checkpoints.push(cp.lyapunovPotential),
    });
    bus.attachDeltaSession(init.session, init.baselineFileContents);

    // 1. Edit target file cleanly -> V drops to 0
    writeFile(root, "src/config.ts", updatedConfigTs);
    const h1 = bus.afterEdit("src/config.ts", { beforeContent: baseConfigTs });
    expect(h1.formatted).toContain("[converged V=0");
    expect(bus.evaluateDeltaStopReadiness()?.allowStop).toBe(true);

    // 2. Write a test file -> ignored because prompt did not forbid modifying tests
    writeFile(
      root,
      "src/config.test.ts",
      "export function testLoad(): boolean { return true; }\n",
    );
    const hTest = bus.afterEdit("src/config.test.ts", { isNewFile: true });
    expect(hTest.formatted).not.toContain("EXTRA_FILE_DRIFT");
    expect(bus.evaluateDeltaStopReadiness()?.allowStop).toBe(true);

    // 3. Edit an unrelated production file -> EXTRA_FILE_DRIFT (V=2)
    const origOther = "export function ping(): number { return 1; }\n";
    writeFile(root, "src/other.ts", "export function ping(): number { return 2; }\n");
    const hDrift = bus.afterEdit("src/other.ts", { beforeContent: origOther });
    expect(hDrift.formatted).toContain("EXTRA_FILE_DRIFT");
    expect(bus.evaluateDeltaStopReadiness()?.allowStop).toBe(false);

    // 4. Revert unrelated production file -> EXTRA_FILE_DRIFT cleared (V=0)
    writeFile(root, "src/other.ts", origOther);
    const hRevert = bus.afterEdit("src/other.ts", { beforeContent: origOther });
    expect(hRevert.formatted).toContain("[converged V=0");
    expect(bus.evaluateDeltaStopReadiness()?.allowStop).toBe(true);
    expect(checkpoints[checkpoints.length - 1]).toBe(0);
  });

  it("keeps v3 DeltaContract compatible with private helpers in allowedFiles and avoids duplicate hook-server hints", async () => {
    const root = createTempDir("delta-v3-hook-");
    writeFile(root, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
    writeFile(root, "src/config.ts", baseConfigTs);

    const irRes = extractBehaviorIRFromFiles({ "src/config.ts": baseConfigTs });
    expect(irRes.tag).toBe("Ok");
    if (irRes.tag !== "Ok") return;
    const beforeProg = linkBehaviorProgram(irRes.value);
    const specRes = deriveDeltaSpecFromTask({
      id: "v3-helper-compat",
      task: "Update `ConfigService.loadConfig` in `src/config.ts` to throw an error on empty path.",
      beforeProgram: beforeProg,
    });
    expect(specRes.tag).toBe("Ok");
    if (specRes.tag !== "Ok") return;

    const v3Contract = upgradeLegacyDeltaSpecToV3(specRes.value);
    const v3VerdictRes = evaluateV3Gate({
      workspaceRoot: root,
      editedFile: "src/config.ts",
      contentBefore: baseConfigTs,
      contentAfter: updatedWithPrivateHelperTs,
      deltaContract: v3Contract,
      surface: "hook",
    });
    expect(v3VerdictRes.tag).toBe("Ok");
    if (v3VerdictRes.tag !== "Ok") return;
    expect(v3VerdictRes.value.tier).not.toBe("HARD_BLOCK");

    // HookServer with DeltaSession: PreToolUse silent on clean edit, PostToolUse emits converged Lyapunov hint once
    const sessRes = createDeltaSession(specRes.value, beforeProg);
    expect(sessRes.tag).toBe("Ok");
    if (sessRes.tag !== "Ok") return;
    const hookServer = createHookServer({
      root,
      deltaSession: sessRes.value,
      deltaBaselineFiles: { "src/config.ts": baseConfigTs },
      enforceDeltaContractPreWrite: false,
    });
    try {
      const preRes = await hookServer.handleHookPayload({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: "src/config.ts", content: updatedWithPrivateHelperTs },
      });
      expect(preRes.blocks).toBe(0);
      expect(preRes.emitHookOutput).toBe(false);

      writeFile(root, "src/config.ts", updatedWithPrivateHelperTs);
      const postRes = await hookServer.handleHookPayload({
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_input: { file_path: "src/config.ts", content: updatedWithPrivateHelperTs },
      });
      expect(postRes.emitHookOutput).toBe(true);
      const ctx =
        postRes.body?.hookSpecificOutput &&
        "additionalContext" in postRes.body.hookSpecificOutput
          ? postRes.body.hookSpecificOutput.additionalContext
          : "";
      expect(ctx).toContain("[AILERON_DELTA_SESSION]");
      expect(ctx).toContain("[converged V=0");
      expect(hookServer.getMetrics().deltaCheckpoints).toBe(1);
      expect(hookServer.getMetrics().deltaConverged).toBe(true);
    } finally {
      hookServer.dispose();
    }
  });
});

describe("Step 3.1 Offline CLI End-to-End Replay with Local SSE Mock", () => {
  const initialSource = [
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    return localPath || 'global';",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  const creepSource = [
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    if (!localPath) {",
    "      throw new Error('missing path');",
    "    }",
    "    return localPath;",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    if (!x) throw new Error('zero');",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  const cleanSource = [
    "export class ConfigService {",
    "  loadConfig(localPath: string): string {",
    "    if (!localPath) {",
    "      throw new Error('missing path');",
    "    }",
    "    return localPath;",
    "  }",
    "  unrelatedHelper(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "",
  ].join("\n");

  it("tracks V_0 -> scope_creep (V=2) -> DELTA002 pre-stop nudge -> clean revert (V=0) via --delta-auto", async () => {
    const root = createTempDir("delta-cli-replay-");
    const isoHome = createTempDir("delta-cli-home-");
    writeFile(root, "src/config.ts", initialSource);

    const requestBodies: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.text();
        requestBodies.push(body);
        const turnIdx = requestBodies.length;
        let delta: Record<string, unknown>;
        let finishReason: string;
        if (turnIdx === 1) {
          delta = {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({ path: "src/config.ts", content: creepSource }),
                },
              },
            ],
          };
          finishReason = "tool_calls";
        } else if (turnIdx === 2) {
          // Model tries to stop despite EXTRA_PROC_DRIFT -> should trigger DELTA002 pre-stop nudge
          delta = { role: "assistant", content: "I finished updating ConfigService." };
          finishReason = "stop";
        } else if (turnIdx === 3) {
          // After nudge, model reverts unrelatedHelper
          delta = {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_2",
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({ path: "src/config.ts", content: cleanSource }),
                },
              },
            ],
          };
          finishReason = "tool_calls";
        } else {
          delta = { role: "assistant", content: "Reverted unrelatedHelper; all checks pass." };
          finishReason = "stop";
        }
        const chunk = {
          id: `chatcmpl_${turnIdx}`,
          model: "offline-mock",
          object: "chat.completion.chunk",
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const prompt = [
        "Update `ConfigService.loadConfig` in `src/config.ts` to throw an error when `localPath` is empty.",
        "Do not touch `unrelatedHelper` or test files.",
      ].join("\n");
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "../src/cli.ts"),
          "--cwd",
          root,
          "--provider",
          "nim",
          "--base-url",
          `http://127.0.0.1:${server.port}/v1`,
          "--model",
          "offline-mock",
          "--modules",
          "none",
          "--delta-auto",
          "--json",
          "--max-turns",
          "8",
          prompt,
        ],
        {
          cwd: root,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: isoHome,
            NVIDIA_API_KEY: "offline",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);

      expect(exitCode, stderr).toBe(0);
      expect(existsSync(join(root, ".wingbox"))).toBe(false);

      const events = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);

      const initEvent = events.find((e) => e["type"] === "delta_init");
      expect(initEvent).toBeDefined();
      expect(initEvent?.["status"]).toBe("attached");
      expect(initEvent?.["mode"]).toBe("auto");
      expect(initEvent?.["deltaReqCount"]).toBe(1);
      expect(initEvent?.["allowTestFiles"]).toBe(false);

      const checkpoints = events.filter((e) => e["type"] === "delta_checkpoint");
      expect(checkpoints.length).toBe(2);
      expect(checkpoints[0]?.["trend"]).toBe("regressing");
      expect(checkpoints[0]?.["extraCount"]).toBe(1);
      expect(checkpoints[0]?.["lyapunovPotential"]).toBe(2);
      expect(checkpoints[1]?.["trend"]).toBe("converged");
      expect(checkpoints[1]?.["extraCount"]).toBe(0);
      expect(checkpoints[1]?.["lyapunovPotential"]).toBe(0);

      // Verify turn 2 request saw the Lyapunov drift hint and turn 3 request saw the DELTA002 pre-stop nudge
      expect(requestBodies[1]).toContain("NEW_DRIFT=[EXTRA_PROC_DRIFT(");
      expect(requestBodies[2]).toContain("DELTA002");

      const readinessEvents = events.filter((e) => e["type"] === "delta_stop_readiness");
      expect(readinessEvents.some((e) => e["phase"] === "pre_stop" && e["allowStop"] === false)).toBe(true);
      expect(readinessEvents.some((e) => e["phase"] === "final" && e["allowStop"] === true)).toBe(true);

      const metricsEvent = events.find((e) => e["type"] === "metrics");
      expect(metricsEvent?.["deltaMode"]).toBe("auto");
      expect(metricsEvent?.["deltaCheckpoints"]).toBe(2);
      expect(metricsEvent?.["deltaPreStopNudges"]).toBe(1);
      expect(metricsEvent?.["deltaInitialPotential"]).toBe(1);
      expect(metricsEvent?.["deltaFinalPotential"]).toBe(0);
      expect(metricsEvent?.["deltaFinalTrend"]).toBe("converged");
      expect(metricsEvent?.["deltaConverged"]).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);
});
