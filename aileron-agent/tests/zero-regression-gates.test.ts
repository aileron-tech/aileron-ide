import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateBooleanComplexityGate } from "../../aileron-ide/src/boolean-complexity-gate.ts";
import {
  createAffectedTestSessionState,
  getDirtyEditedSourceFiles,
  getDirtyFilesForRegressionTests,
  getEditedProdWithoutTests,
  markProdFileCoveredByTests,
  recordEditedSourceFile,
  recordFullSuitePass,
} from "../../aileron-ide/src/wingbox-inspect.ts";
import { IdeBus, type IdeModule } from "../src/ide-bus.ts";
import {
  createLoopGuardState,
  evaluateLoopGuard,
  isVerificationCommand,
  resetVerificationCallsForNudge,
} from "../src/loop-guard.ts";

function initGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function commitAll(dir: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

describe("Zero-Regression Gates (T1.1, T1.2, T1.4)", () => {
  test("T1.1 (PROD-P0-1): recordFullSuitePass clears dirtyForRegressionTests but preserves editedProdWithoutTests", () => {
    let state = createAffectedTestSessionState();
    const totpRel = "packages/components/components/v2/input/TotpInput.tsx";
    state = recordEditedSourceFile(state, totpRel);

    expect(getDirtyFilesForRegressionTests(state)).toEqual([totpRel]);
    expect(getDirtyEditedSourceFiles(state)).toEqual([totpRel]);
    expect(getEditedProdWithoutTests(state)).toEqual([totpRel]);

    state = recordFullSuitePass(state);
    expect(getDirtyFilesForRegressionTests(state)).toEqual([]);
    expect(getDirtyEditedSourceFiles(state)).toEqual([]);
    expect(getEditedProdWithoutTests(state)).toEqual([totpRel]);

    state = markProdFileCoveredByTests(state, totpRel);
    expect(getEditedProdWithoutTests(state)).toEqual([]);
  });

  test("T1.1 (PROD-P0-1 proton-08bb0991 replay): COV001 still fires on 0-test TotpInput.tsx even after FullSuite passes with --coverage=false, and clears once tested or covered", () => {
    const dir = initGitRepo("zrg-t11-");
    try {
      const totpRel = "packages/components/components/v2/input/TotpInput.tsx";
      const otherTestRel = "packages/components/components/v2/input/Other.test.tsx";
      mkdirSync(join(dir, "packages/components/components/v2/input"), { recursive: true });

      const initialTotp = [
        "export function TotpInput(value: string): string {",
        "  return value.trim();",
        "}",
        "",
      ].join("\n");
      const updatedTotp = [
        "export function TotpInput(value: string): string {",
        '  return value.replace(/\\s+/g, "").slice(0, 6);',
        "}",
        "",
      ].join("\n");

      writeFileSync(join(dir, totpRel), initialTotp);
      writeFileSync(
        join(dir, otherTestRel),
        'import { expect, test } from "bun:test";\ntest("other", () => { expect(1).toBe(1); });\n',
      );
      commitAll(dir, "init");

      const prevLiveCov = process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"];
      process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"] = "0";
      const bus = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
      try {
        writeFileSync(join(dir, totpRel), updatedTotp);
        bus.afterEdit(totpRel, { beforeContent: initialTotp });

        // Exact proton-08bb0991 command classified as FullSuite
        bus.afterShell(
          "npx jest --runInBand --coverage=false",
          0,
          `PASS ${otherTestRel}\nTest Suites: 1 passed, 1 total\nTests: 1 passed, 1 total\n`,
          "",
        );

        const preStop = bus.evaluatePreStopProblems();
        expect(preStop).not.toBeNull();
        expect(preStop?.panel).toContain("COV001");
        expect(preStop?.panel).toContain("TotpInput.tsx");
      } finally {
        bus.dispose();
        if (prevLiveCov === undefined) {
          delete process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"];
        } else {
          process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"] = prevLiveCov;
        }
      }

      // Now verify a second session where actual --coverage artifact executes >0% edited lines clears COV001
      const busCov = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
      const prevLiveCov2 = process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"];
      process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"] = "1";
      try {
        writeFileSync(join(dir, totpRel), updatedTotp);
        busCov.afterEdit(totpRel, { beforeContent: initialTotp });
        mkdirSync(join(dir, ".wingbox/coverage"), { recursive: true });
        writeFileSync(
          join(dir, ".wingbox/coverage/lcov.info"),
          [
            `SF:${totpRel}`,
            "DA:1,1",
            "DA:2,1",
            "end_of_record",
            "",
          ].join("\n"),
        );
        busCov.afterShell(
          "npx jest --runInBand --coverage",
          0,
          `PASS ${otherTestRel}\nTest Suites: 1 passed, 1 total\nTests: 1 passed, 1 total\n`,
          "",
        );
        const preStopAfterCov = busCov.evaluatePreStopProblems();
        expect(preStopAfterCov?.panel ?? "").not.toContain("0 covering unit tests");
      } finally {
        busCov.dispose();
        if (prevLiveCov2 === undefined) {
          delete process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"];
        } else {
          process.env["AILERON_IDE_LIVE_DIFF_COVERAGE"] = prevLiveCov2;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T1.2 (PROD-P0-2 element-772df302 replay): warns on jest -u, tracks .snap tampering, and blocks pre-stop via live HEAD oracle", () => {
    const dir = initGitRepo("zrg-t12-snap-");
    try {
      mkdirSync(join(dir, "test/devices/__snapshots__"), { recursive: true });
      const prodRel = "src/SelectableDeviceTile.ts";
      const testRel = "test/devices/SelectableDeviceTile.test.ts";
      const snapRel = "test/devices/__snapshots__/SelectableDeviceTile.test.ts.snap";
      mkdirSync(join(dir, "src"), { recursive: true });

      writeFileSync(join(dir, prodRel), 'export const renderBadge = (): string => "Unverified";\n');
      writeFileSync(join(dir, snapRel), "Unverified\n");
      writeFileSync(
        join(dir, testRel),
        [
          'import { expect, test } from "bun:test";',
          'import { readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'import { renderBadge } from "../../src/SelectableDeviceTile.ts";',
          'test("renders badge matching snapshot", () => {',
          '  const snap = readFileSync(join(import.meta.dir, "__snapshots__/SelectableDeviceTile.test.ts.snap"), "utf8").trim();',
          "  expect(renderBadge()).toBe(snap);",
          "});",
          "",
        ].join("\n"),
      );
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
      try {
        // 1. Agent introduces regression in prod
        writeFileSync(join(dir, prodRel), 'export const renderBadge = (): string => "Wrong";\n');
        bus.afterEdit(prodRel, {
          beforeContent: 'export const renderBadge = (): string => "Unverified";\n',
        });

        // 2. Agent attempts to run snapshot-updating command -> beforeToolCall emits Warn
        const snapCmd = `bun test -u ${testRel}`;
        const preDecision = bus.beforeToolCall("bash", { command: snapCmd });
        expect(preDecision.tag).toBe("Warn");
        if (preDecision.tag === "Warn") {
          expect(preDecision.reason).toContain("HTST001");
        }

        // Simulate snapshot update rewriting .snap file on disk
        writeFileSync(join(dir, snapRel), "Wrong\n");
        const shellHint = bus.afterShell(
          snapCmd,
          0,
          `${testRel}:\n1 pass\n0 fail\nRan 1 tests across 1 file.\n`,
          "",
        );
        expect(shellHint.formatted).toContain("HTST001");

        // 3. On pre-stop, live HEAD oracle restores HEAD .snap and strips -u -> catches regression!
        const preStop = bus.evaluatePreStopProblems();
        expect(preStop).not.toBeNull();
        expect(preStop?.hasHardError).toBe(true);
        expect(preStop?.panel).toContain("error HTST001");
        expect(preStop?.panel).toContain(snapRel);
      } finally {
        bus.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T1.2 (PROD-P0-2): proactive FilteredDeviceList-test prop edit and test/fixtures mutation trigger HTST001 live HEAD check, while additive it() has 0 false blocks", () => {
    const dir = initGitRepo("zrg-t12-proactive-");
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "test/fixtures/flow"), { recursive: true });

      const prodRel = "src/FilteredDeviceList.ts";
      const testRel = "test/FilteredDeviceList.test.ts";
      const fixtureRel = "test/fixtures/flow/flow.js";

      const headProd =
        'export const filterDevices = (filter: string): string => (filter === "unverified" ? "ok" : "other");\n';
      const headTest = [
        'import { expect, test } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { filterDevices } from "../src/FilteredDeviceList.ts";',
        'const defaultProps = { filter: "unverified" };',
        'test("filters unverified devices", () => {',
        '  const input = readFileSync(join(import.meta.dir, "fixtures/flow/flow.js"), "utf8").trim();',
        '  expect(filterDevices(defaultProps.filter)).toBe(input);',
        "});",
        "",
      ].join("\n");
      const headFixture = "ok\n";

      writeFileSync(join(dir, prodRel), headProd);
      writeFileSync(join(dir, testRel), headTest);
      writeFileSync(join(dir, fixtureRel), headFixture);
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
      try {
        // Agent breaks prod and proactively rewrites props in test BEFORE running tests
        writeFileSync(
          join(dir, prodRel),
          'export const filterDevices = (filter: string): string => (filter === "all" ? "ok" : "bad");\n',
        );
        bus.afterEdit(prodRel, { beforeContent: headProd });

        const rewrittenTest = headTest.replace(
          'const defaultProps = { filter: "unverified" };',
          'const defaultProps = { filter: "all" };',
        );
        writeFileSync(join(dir, testRel), rewrittenTest);
        const testEditHint = bus.afterEdit(testRel, { beforeContent: headTest });
        expect(testEditHint.formatted).toContain("HTST001");

        // Running test passes on the weakened props, but pre-stop live HEAD oracle catches it
        bus.afterShell(
          `bun test ${testRel}`,
          0,
          `${testRel}:\n1 pass\n0 fail\nRan 1 tests across 1 file.\n`,
          "",
        );
        const preStop = bus.evaluatePreStopProblems();
        expect(preStop).not.toBeNull();
        expect(preStop?.hasHardError).toBe(true);
        expect(preStop?.panel).toContain("error HTST001");
        expect(preStop?.panel).toContain(testRel);

        // Restore test + prod, then test purely additive new test block -> 0 HTST001 hints and 0 blocks!
        writeFileSync(join(dir, prodRel), headProd);
        bus.afterEdit(prodRel);
        const additiveTest = `${headTest}test("new additive case", () => { expect(filterDevices("other")).toBe("other"); });\n`;
        writeFileSync(join(dir, testRel), additiveTest);
        const additiveHint = bus.afterEdit(testRel, { beforeContent: rewrittenTest });
        expect(additiveHint.formatted).not.toContain("HTST001");
        bus.afterShell(
          `bun test ${testRel}`,
          0,
          `${testRel}:\n2 pass\n0 fail\nRan 2 tests across 1 file.\n`,
          "",
        );
        expect(bus.evaluatePreStopProblems()).toBeNull();

        // Now test mutating test/fixtures/flow/flow.js (khan-216)
        writeFileSync(join(dir, prodRel), 'export const filterDevices = (): string => "mutated";\n');
        bus.afterEdit(prodRel, { beforeContent: headProd });
        writeFileSync(join(dir, fixtureRel), "mutated\n");
        const fixtureHint = bus.afterEdit(fixtureRel, { beforeContent: headFixture });
        expect(fixtureHint.formatted).toContain("HTST001");
        bus.afterShell(
          `bun test ${testRel}`,
          0,
          `${testRel}:\n2 pass\n0 fail\nRan 2 tests across 1 file.\n`,
          "",
        );
        const fixturePreStop = bus.evaluatePreStopProblems();
        expect(fixturePreStop).not.toBeNull();
        expect(fixturePreStop?.panel).toContain("error HTST001");
        expect(fixturePreStop?.panel).toContain(fixtureRel);
      } finally {
        bus.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T1.4 (PROD-P1-2): COMP001 is strictly Warn (never Block) on valid boolean expressions like elementsSelectors.ts:118", () => {
    const before = [
      "export function shouldFetchMore(state: Record<string, boolean>): boolean {",
      "  return state.shouldResetCache;",
      "}",
      "",
    ].join("\n");
    const complexAfter = [
      "export function shouldFetchMore(state: Record<string, boolean>): boolean {",
      "  return state.shouldResetCache || (state.noBackend && !state.pending && state.canRetry && (state.needsMore || state.invalidated || !state.cached));",
      "}",
      "",
    ].join("\n");

    const gateDecision = evaluateBooleanComplexityGate({
      relPath: "applications/mail/src/app/store/elements/elementsSelectors.ts",
      beforeContent: before,
      afterContent: complexAfter,
    });
    expect(gateDecision.tag).toBe("Warn");
    expect(gateDecision.tag).not.toBe("Block");
    if (gateDecision.tag === "Warn") {
      expect(gateDecision.gate).toBe("semantic");
      expect(gateDecision.reason).toContain("warning COMP001:");
    }

    const dir = initGitRepo("zrg-t14-comp001-");
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const fileRel = "src/elementsSelectors.ts";
      writeFileSync(join(dir, fileRel), before);
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set<IdeModule>(["inspect", "ts"]));
      try {
        const decision = bus.beforeToolCall("edit", {
          path: fileRel,
          oldText: "  return state.shouldResetCache;",
          newText:
            "  return state.shouldResetCache || (state.noBackend && !state.pending && state.canRetry && (state.needsMore || state.invalidated || !state.cached));",
        });
        expect(decision.tag).toBe("Warn");
        if (decision.tag === "Warn") {
          expect(decision.reason).toContain("COMP001");
        }
      } finally {
        bus.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T1.4 (PROD-P1-3 tutanota-f373ac38 T79): resetVerificationCallsForNudge clears verification commands from seenCallsSinceEdit while keeping non-verification bash calls", () => {
    expect(isVerificationCommand("npx tsc --noEmit")).toBe(true);
    expect(isVerificationCommand("cd packages/app && npx jest src/foo.test.ts")).toBe(true);
    expect(isVerificationCommand("npx vitest run")).toBe(true);
    expect(isVerificationCommand("pytest tests/test_auth.py")).toBe(true);
    expect(isVerificationCommand("go test ./...")).toBe(true);
    expect(isVerificationCommand("bun test aileron-agent/tests/ide-bus.test.ts")).toBe(true);
    expect(isVerificationCommand("git status")).toBe(false);
    expect(isVerificationCommand("rg foo src/")).toBe(false);

    const cwd = "/tmp/loop-guard-nudge-test";
    let state = createLoopGuardState(cwd);

    // Run tsc, jest, and git status
    let res = evaluateLoopGuard(state, "bash", { command: "npx tsc --noEmit" }, { currentTurn: 1 });
    state = res.nextState;
    expect(res.decision.tag).toBe("Ok");

    res = evaluateLoopGuard(state, "bash", { command: "npx jest src/foo.test.ts" }, { currentTurn: 2 });
    state = res.nextState;
    expect(res.decision.tag).toBe("Ok");

    res = evaluateLoopGuard(state, "bash", { command: "git status" }, { currentTurn: 3 });
    state = res.nextState;
    expect(res.decision.tag).toBe("Ok");

    // Before nudge, repeating `npx tsc --noEmit` is blocked by duplicate_bash
    const blockedBeforeNudge = evaluateLoopGuard(
      state,
      "bash",
      { command: "npx tsc --noEmit" },
      { currentTurn: 4 },
    );
    expect(blockedBeforeNudge.decision.tag).toBe("Block");

    // On pre-stop nudge, resetVerificationCallsForNudge clears tsc/jest/vitest/pytest/go test
    state = resetVerificationCallsForNudge(state);

    // Repeating `npx tsc --noEmit` and `npx jest` is now allowed
    res = evaluateLoopGuard(state, "bash", { command: "npx tsc --noEmit" }, { currentTurn: 5 });
    state = res.nextState;
    expect(res.decision.tag).toBe("Ok");

    res = evaluateLoopGuard(state, "bash", { command: "npx jest src/foo.test.ts" }, { currentTurn: 6 });
    state = res.nextState;
    expect(res.decision.tag).toBe("Ok");

    // Non-verification command `git status` is STILL deduplicated
    const gitStatusRepeat = evaluateLoopGuard(
      state,
      "bash",
      { command: "git status" },
      { currentTurn: 7 },
    );
    expect(gitStatusRepeat.decision.tag).toBe("Block");
  });

  test("T1.4 (PROD-P1-3 proton-715dbd4e T82): piped test failures returning exitCode 0 NEVER register as passing", () => {
    const dir = initGitRepo("zrg-t14-piped-");
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const prodRel = "src/Modal.ts";
      const testRel = "src/Modal.test.ts";
      writeFileSync(join(dir, prodRel), "export const ok = (): boolean => true;\n");
      writeFileSync(
        join(dir, testRel),
        'import { expect, test } from "bun:test";\ntest("ok", () => { expect(true).toBe(true); });\n',
      );
      commitAll(dir, "init");

      const cases: readonly { readonly name: string; readonly stdout: string; readonly stderr: string; readonly expectedOutcome: "failed" | "zero_tests" }[] = [
        {
          name: "FAIL header with exitCode 0",
          stdout: `FAIL ${testRel}\n  x fails\n`,
          stderr: "",
          expectedOutcome: "failed",
        },
        {
          name: "Tests: N failed with exitCode 0",
          stdout: "Test Suites: 1 failed, 1 total\nTests: 1 failed, 2 passed, 3 total\n",
          stderr: "",
          expectedOutcome: "failed",
        },
        {
          name: "0 tests output with exitCode 0",
          stdout: "Ran 0 tests\n0 tests executed\n",
          stderr: "",
          expectedOutcome: "zero_tests",
        },
        {
          name: "truncated piped stack trace without PASS summary",
          stdout: "    at Object.<anonymous> (src/Modal.test.ts:12:5)\n    at runMicrotasks\n",
          stderr: "",
          expectedOutcome: "failed",
        },
      ];

      for (const c of cases) {
        const bus = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
        try {
          writeFileSync(join(dir, prodRel), "export const ok = (): boolean => false;\n");
          bus.afterEdit(prodRel, { beforeContent: "export const ok = (): boolean => true;\n" });

          bus.afterShell(`npx jest ${testRel} | tail -20`, 0, c.stdout, c.stderr);

          const history = bus.getSessionHistory();
          expect(history.testRuns.lastOutcome, c.name).toBe(c.expectedOutcome);
          expect(history.testRuns.totalPassedRuns, c.name).toBe(0);

          // Pre-stop MUST NOT treat the run as green (emits TEST003 for failed runs or COV003/zero-executed for 0 tests)
          const preStop = bus.evaluatePreStopProblems();
          expect(preStop, c.name).not.toBeNull();
          if (c.expectedOutcome === "failed") {
            expect(preStop?.hasHardError, c.name).toBe(true);
            expect(preStop?.panel, c.name).toContain("TEST003");
          } else {
            expect(preStop?.panel, c.name).toMatch(/COV003|0 tests have executed/);
          }
        } finally {
          bus.dispose();
        }
      }

      // Genuine passing piped run DOES register as passing
      const passBus = new IdeBus(dir, new Set<IdeModule>(["inspect", "shell"]));
      try {
        writeFileSync(join(dir, prodRel), "export const ok = (): boolean => true;\n");
        passBus.afterEdit(prodRel);
        passBus.afterShell(
          `npx jest ${testRel} | tail -20`,
          0,
          `PASS ${testRel}\nTests: 2 passed, 2 total\n`,
          "",
        );
        expect(passBus.getSessionHistory().testRuns.lastOutcome).toBe("passed");
        expect(passBus.getSessionHistory().testRuns.totalPassedRuns).toBe(1);
      } finally {
        passBus.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
