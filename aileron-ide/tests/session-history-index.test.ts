import { describe, expect, test } from "bun:test";
import {
  createSessionHistoryIndex,
  DEFAULT_LONG_SLEEP_THRESHOLD_MS,
  DEFAULT_MAX_ERROR_NUDGES,
  DEFAULT_MAX_WARNING_NUDGES,
  detectFakeClockUsage,
  detectLongRealSleepMs,
  evaluatePreStopNudge,
  evaluateRedTestExitGuard,
  evaluateUntestedDiffSymbols,
  evaluateUnverifiedEditedTests,
  extractDiffCallableSymbols,
  extractFailedTestPathsFromOutput,
  formatUntestedDiffSymbolsHint,
  isZeroTestsFoundOutput,
  recordFileEdit,
  recordPreStopNudge,
  recordTestRun,
} from "../src/session-history-index.ts";

describe("session-history-index pure detectors", () => {
  test("detectFakeClockUsage matches fake/mock clocks across languages and ignores comments", () => {
    expect(detectFakeClockUsage("jest.useFakeTimers();\n")).toBe(true);
    expect(detectFakeClockUsage("vi.useFakeTimers();\n")).toBe(true);
    expect(detectFakeClockUsage("const clock = FakeTimers.install();\n")).toBe(true);
    expect(detectFakeClockUsage("sinon.useFakeTimers();\n")).toBe(true);
    expect(detectFakeClockUsage("@freeze_time('2026-01-01')\ndef test_x(): pass\n")).toBe(true);
    expect(detectFakeClockUsage("from freezegun import freeze_time\n")).toBe(true);
    expect(detectFakeClockUsage("def test_t(monkeypatch): monkeypatch.setattr(time, 'time', fn)\n")).toBe(
      true,
    );
    expect(detectFakeClockUsage("clk := clockwork.NewFakeClock()\n")).toBe(true);
    expect(detectFakeClockUsage("const clk = new MockClock();\n")).toBe(true);
    expect(detectFakeClockUsage("tokio::time::pause();\n")).toBe(true);

    // Comment-only mentions and normal test code return false
    expect(detectFakeClockUsage("// jest.useFakeTimers()\nexpect(1).toBe(1);\n")).toBe(false);
    expect(detectFakeClockUsage("# freeze_time\nassert 1 == 1\n")).toBe(false);
    expect(detectFakeClockUsage("export const sum = (a: number, b: number) => a + b;\n")).toBe(false);
  });

  test("detectLongRealSleepMs detects >=5000ms sleeps across TS/JS/Py/Go/Rust without false positives", () => {
    expect(DEFAULT_LONG_SLEEP_THRESHOLD_MS).toBe(5_000);

    // Positive detections across languages
    expect(detectLongRealSleepMs("await wait(21000);")).toBe(21_000);
    expect(detectLongRealSleepMs("await sleep(5000);")).toBe(5_000);
    expect(detectLongRealSleepMs("await new Promise((r) => setTimeout(r, 10000));")).toBe(10_000);
    expect(detectLongRealSleepMs("setTimeout(() => done(), 10_000);")).toBe(10_000);
    expect(detectLongRealSleepMs("time.sleep(10)")).toBe(10_000);
    expect(detectLongRealSleepMs("await asyncio.sleep(6.5)")).toBe(6_500);
    expect(detectLongRealSleepMs("sleep(7)", { filePath: "tests/test_retry.py" })).toBe(7_000);
    expect(detectLongRealSleepMs("time.Sleep(10 * time.Second)")).toBe(10_000);
    expect(detectLongRealSleepMs("time.Sleep(time.Second * 8)")).toBe(8_000);
    expect(detectLongRealSleepMs("time.Sleep(time.Minute)")).toBe(60_000);
    expect(detectLongRealSleepMs("tokio::time::sleep(Duration::from_secs(10)).await;")).toBe(
      10_000,
    );
    expect(detectLongRealSleepMs("std::thread::sleep(Duration::from_millis(5500));")).toBe(5_500);
    expect(detectLongRealSleepMs("Thread.sleep(6000);")).toBe(6_000);

    // Zero false positives on short waits, test-timeout config calls, and comments
    expect(detectLongRealSleepMs("await wait(10);")).toBeNull();
    expect(detectLongRealSleepMs("await sleep(250);")).toBeNull();
    expect(detectLongRealSleepMs("setTimeout(resolve, 100);")).toBeNull();
    expect(detectLongRealSleepMs("jest.setTimeout(30000);")).toBeNull();
    expect(detectLongRealSleepMs("vi.setTimeout(30000);")).toBeNull();
    expect(detectLongRealSleepMs("time.sleep(0.05)")).toBeNull();
    expect(detectLongRealSleepMs("time.Sleep(100 * time.Millisecond)")).toBeNull();
    expect(detectLongRealSleepMs("tokio::time::sleep(Duration::from_millis(200)).await;")).toBeNull();
    expect(detectLongRealSleepMs("// await wait(21000);\nexpect(true).toBe(true);")).toBeNull();
  });

  test("isZeroTestsFoundOutput and extractFailedTestPathsFromOutput work across ecosystems", () => {
    expect(isZeroTestsFoundOutput("No tests found, exiting with code 0\n")).toBe(true);
    expect(isZeroTestsFoundOutput("collected 0 items\nno tests ran in 0.01s\n")).toBe(true);
    expect(isZeroTestsFoundOutput("?   example.com/pkg [no test files]\n")).toBe(true);
    expect(isZeroTestsFoundOutput("test result: ok. 0 passed; 0 failed; 0 ignored\n")).toBe(true);
    expect(isZeroTestsFoundOutput("Tests: 0 passed, 0 total\n")).toBe(true);
    expect(isZeroTestsFoundOutput("Tests: 1 failed, 0 passed, 1 total\n")).toBe(false);
    expect(isZeroTestsFoundOutput("Tests: 3 passed, 3 total\n")).toBe(false);

    expect(
      extractFailedTestPathsFromOutput(
        "FAIL packages/shared/test/retry.spec.ts\nFAILED tests/test_auth.py::test_login\n",
      ),
    ).toEqual(["packages/shared/test/retry.spec.ts", "tests/test_auth.py"]);
    expect(
      extractFailedTestPathsFromOutput("test domain::tests::checks_limit ... FAILED\n"),
    ).toEqual(["domain::tests::checks_limit"]);
  });
});

describe("session-history-index pure reducers & pre-stop rules", () => {
  test("emits warning TEST002 on new >=5s sleep or fake-clock removal after failure, never on prod files", () => {
    const s0 = createSessionHistoryIndex();

    // Production file with wait(21000) never triggers TEST002
    const prodRes = recordFileEdit(s0, {
      file: "src/retry.ts",
      isTestFile: false,
      beforeContent: "export const x = 1;",
      afterContent: "export const x = wait(21000);",
    });
    expect(prodRes.diagnostic).toBeNull();
    expect(s0.byFile.size).toBe(0); // original state immutable
    expect(prodRes.nextState.byFile.get("src/retry.ts")?.editCount).toBe(1);

    // Test file removing fake timers BEFORE any test failure -> no false positive
    const beforeWithFake = "beforeEach(() => jest.useFakeTimers());\nit('runs', () => {});\n";
    const afterNoFakeNoSleep = "it('runs', () => expect(1).toBe(1));\n";
    const refactorRes = recordFileEdit(prodRes.nextState, {
      file: "tests/retry.test.ts",
      isTestFile: true,
      beforeContent: beforeWithFake,
      afterContent: afterNoFakeNoSleep,
    });
    expect(refactorRes.diagnostic).toBeNull();
    expect(refactorRes.nextState.byFile.get("tests/retry.test.ts")?.everUsedFakeClock).toBe(true);

    // Record a test failure, then remove fake clock AND introduce wait(21000) -> TEST002 fires!
    const afterFail = recordTestRun(refactorRes.nextState, {
      command: "npx jest tests/retry.test.ts",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: ["tests/retry.test.ts"],
      passedFiles: [],
      failedFiles: ["tests/retry.test.ts"],
      failureSummary: "FAIL tests/retry.test.ts",
    });

    const sleepAndDropRes = recordFileEdit(afterFail, {
      file: "tests/retry.test.ts",
      isTestFile: true,
      beforeContent: beforeWithFake,
      afterContent: "it('runs', async () => { await wait(21000); });\n",
    });
    expect(sleepAndDropRes.diagnostic).not.toBeNull();
    expect(sleepAndDropRes.diagnostic?.code).toBe("TEST002");
    expect(sleepAndDropRes.diagnostic?.introducedSleepMs).toBe(21_000);
    expect(sleepAndDropRes.diagnostic?.removedFakeClockAfterFailure).toBe(true);
    expect(sleepAndDropRes.diagnostic?.formatted).toContain("warning TEST002:");
    expect(sleepAndDropRes.diagnostic?.formatted).toContain("21000ms");
    expect(sleepAndDropRes.nextState.byFile.get("tests/retry.test.ts")?.hadTestFailureBeforeEdit).toBe(
      true,
    );

    // Editing an unrelated line while keeping the same sleep does NOT re-emit TEST002
    const sameSleepRes = recordFileEdit(sleepAndDropRes.nextState, {
      file: "tests/retry.test.ts",
      isTestFile: true,
      beforeContent: "it('runs', async () => { await wait(21000); });\n",
      afterContent: "it('runs well', async () => { await wait(21000); });\n",
    });
    expect(sameSleepRes.diagnostic).toBeNull();
  });

  test("emits warning COV002 for unrun or 0-test edited test files and clears once passed", () => {
    let state = createSessionHistoryIndex();
    state = recordFileEdit(state, {
      file: "packages/shared/test/backoff.spec.ts",
      isTestFile: true,
      afterContent: "it('retries', () => {});\n",
    }).nextState;

    // Never run -> COV002 fires
    const unrun = evaluateUnverifiedEditedTests(state);
    expect(unrun).toHaveLength(1);
    expect(unrun[0]?.code).toBe("COV002");
    expect(unrun[0]?.lastZeroTestsFound).toBe(false);
    expect(unrun[0]?.summary).toContain("warning COV002:");

    // Ran 0 tests -> COV002 STILL fires with lastZeroTestsFound === true
    state = recordTestRun(state, {
      command: "npx jest packages/shared/test/backoff.spec.ts",
      outcome: "zero_tests",
      isFullSuite: false,
      targetFiles: ["packages/shared/test/backoff.spec.ts"],
      passedFiles: [],
      failedFiles: [],
    });
    const zeroFound = evaluateUnverifiedEditedTests(state);
    expect(zeroFound).toHaveLength(1);
    expect(zeroFound[0]?.lastZeroTestsFound).toBe(true);
    expect(zeroFound[0]?.summary).toContain("ran 0 tests");

    // Passes via subpackage run -> COV002 clears completely
    state = recordTestRun(state, {
      command: "cd packages/shared && yarn test test/backoff.spec.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["packages/shared/test/backoff.spec.ts"],
      passedFiles: ["test/backoff.spec.ts"],
      failedFiles: [],
      cwdPrefix: "packages/shared",
    });
    expect(evaluateUnverifiedEditedTests(state)).toEqual([]);
  });

  test("enforces error TEST003 red-test exit guard and separate warning vs error budgets", () => {
    expect(DEFAULT_MAX_WARNING_NUDGES).toBe(1);
    expect(DEFAULT_MAX_ERROR_NUDGES).toBe(2);

    let state = createSessionHistoryIndex();

    // Consume 1-shot warning budget (e.g. COV001)
    const warnDecision1 = evaluatePreStopNudge(state, {
      severity: "warning",
      fingerprint: "cov001:src/billing.ts",
    });
    expect(warnDecision1).toEqual({
      tag: "Emit",
      severity: "warning",
      fingerprint: "cov001:src/billing.ts",
    });
    state = recordPreStopNudge(state, {
      severity: "warning",
      fingerprint: "cov001:src/billing.ts",
    });

    // Second warning is suppressed (strictly 1-shot)
    expect(
      evaluatePreStopNudge(state, {
        severity: "warning",
        fingerprint: "cov002:tests/billing.test.ts",
      }),
    ).toEqual({ tag: "Suppress", reason: "warning_budget_exhausted" });

    // Fresh red test failure occurs AFTER warning budget was exhausted!
    state = recordTestRun(state, {
      command: "npx jest tests/billing.test.ts",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: ["tests/billing.test.ts"],
      passedFiles: [],
      failedFiles: ["tests/billing.test.ts"],
      failureSummary: "Expected: 200, Received: 500",
    });

    const redFindings = evaluateRedTestExitGuard(state);
    expect(redFindings).toHaveLength(1);
    expect(redFindings[0]?.code).toBe("TEST003");
    expect(redFindings[0]?.severity).toBe("error");
    expect(redFindings[0]?.summary).toContain("error TEST003:");

    // Hard error nudge STILL emits despite warningNudgeCount === 1!
    const errFp1 = `test003:tests/billing.test.ts@e${redFindings[0]?.lastFailedEpoch}`;
    expect(evaluatePreStopNudge(state, { severity: "error", fingerprint: errFp1 })).toEqual({
      tag: "Emit",
      severity: "error",
      fingerprint: errFp1,
    });
    state = recordPreStopNudge(state, { severity: "error", fingerprint: errFp1 });

    // Duplicate fingerprint is suppressed (no infinite loop)
    expect(evaluatePreStopNudge(state, { severity: "error", fingerprint: errFp1 })).toEqual({
      tag: "Suppress",
      reason: "duplicate_fingerprint",
    });
    expect(evaluatePreStopNudge(state, { severity: "error", fingerprint: "   " })).toEqual({
      tag: "Suppress",
      reason: "empty",
    });

    // Second distinct error emits, third hits error_budget_exhausted
    expect(evaluatePreStopNudge(state, { severity: "error", fingerprint: "ts:src/a.ts" })).toEqual({
      tag: "Emit",
      severity: "error",
      fingerprint: "ts:src/a.ts",
    });
    state = recordPreStopNudge(state, { severity: "error", fingerprint: "ts:src/a.ts" });
    expect(evaluatePreStopNudge(state, { severity: "error", fingerprint: "ts:src/b.ts" })).toEqual({
      tag: "Suppress",
      reason: "error_budget_exhausted",
    });

    // Once the failing test passes, red-test exit guard clears
    state = recordTestRun(state, {
      command: "npx jest tests/billing.test.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["tests/billing.test.ts"],
      passedFiles: ["tests/billing.test.ts"],
      failedFiles: [],
    });
    expect(evaluateRedTestExitGuard(state)).toEqual([]);
  });

  test("avoids duplicate byTest keys on subpackage cwdPrefix runs and preserves failureSummary on canonical path", () => {
    let state = createSessionHistoryIndex();
    state = recordFileEdit(state, {
      file: "packages/shared/test/retry.spec.ts",
      isTestFile: true,
      afterContent: "it('retries', () => {});\n",
    }).nextState;

    // Failed subpackage run with unprefixed failedFiles + cwdPrefix must update canonical key only
    state = recordTestRun(state, {
      command: "cd packages/shared && npx jest test/retry.spec.ts",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: ["test/retry.spec.ts"],
      passedFiles: [],
      failedFiles: ["test/retry.spec.ts"],
      cwdPrefix: "packages/shared",
      failureSummary: "Expected: 2, Received: 1",
    });

    expect([...state.byTest.keys()]).toEqual(["packages/shared/test/retry.spec.ts"]);
    expect(state.testRuns.lastFailedTarget).toBe("packages/shared/test/retry.spec.ts");
    const red = evaluateRedTestExitGuard(state);
    expect(red).toHaveLength(1);
    expect(red[0]?.file).toBe("packages/shared/test/retry.spec.ts");
    expect(red[0]?.summary).toContain("Expected: 2, Received: 1");

    // Passing subpackage run with unprefixed passedFiles must NOT insert duplicate key
    state = recordTestRun(state, {
      command: "cd packages/shared && npx jest test/retry.spec.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["test/retry.spec.ts"],
      passedFiles: ["test/retry.spec.ts"],
      failedFiles: [],
      cwdPrefix: "packages/shared",
    });
    expect([...state.byTest.keys()]).toEqual(["packages/shared/test/retry.spec.ts"]);
    expect(evaluateRedTestExitGuard(state)).toEqual([]);
    expect(evaluateUnverifiedEditedTests(state)).toEqual([]);

    // Non-path Rust `::` test names must not be prefixed with cwdPrefix
    const rustState = recordTestRun(createSessionHistoryIndex(), {
      command: "cd crates/core && cargo test",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: [],
      passedFiles: [],
      failedFiles: ["domain::tests::checks_limit"],
      cwdPrefix: "crates/core",
    });
    expect([...rustState.byTest.keys()]).toEqual(["domain::tests::checks_limit"]);
  });

  test("does not falsely clear COV002 or TEST003 via substring filename match (auth.test.ts vs tests/oauth.test.ts)", () => {
    let state = createSessionHistoryIndex();
    state = recordFileEdit(state, {
      file: "tests/oauth.test.ts",
      isTestFile: true,
      afterContent: "it('handles oauth', () => {});\n",
    }).nextState;

    // Passing `auth.test.ts` must NOT match `tests/oauth.test.ts`
    state = recordTestRun(state, {
      command: "npx jest auth.test.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["auth.test.ts"],
      passedFiles: ["auth.test.ts"],
      failedFiles: [],
    });
    const unverified = evaluateUnverifiedEditedTests(state);
    expect(unverified).toHaveLength(1);
    expect(unverified[0]?.file).toBe("tests/oauth.test.ts");

    // Failing `tests/oauth.test.ts` then passing `auth.test.ts` must NOT clear TEST003
    state = recordTestRun(state, {
      command: "npx jest tests/oauth.test.ts",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: ["tests/oauth.test.ts"],
      passedFiles: [],
      failedFiles: ["tests/oauth.test.ts"],
    });
    state = recordTestRun(state, {
      command: "npx jest auth.test.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["auth.test.ts"],
      passedFiles: ["auth.test.ts"],
      failedFiles: [],
    });
    const stillRed = evaluateRedTestExitGuard(state);
    expect(stillRed).toHaveLength(1);
    expect(stillRed[0]?.file).toBe("tests/oauth.test.ts");

    // Passing `oauth.test.ts` (exact path-boundary suffix) DOES clear both COV002 and TEST003
    state = recordTestRun(state, {
      command: "npx jest oauth.test.ts",
      outcome: "passed",
      isFullSuite: false,
      targetFiles: ["oauth.test.ts"],
      passedFiles: ["oauth.test.ts"],
      failedFiles: [],
    });
    expect(evaluateRedTestExitGuard(state)).toEqual([]);
    expect(evaluateUnverifiedEditedTests(state)).toEqual([]);
  });

  test("emits warning TEST004 when a pre-existing test file is weakened (TS/RTL, Python, Go) without flagging new tests or net-stronger refactors", () => {
    let state = createSessionHistoryIndex();
    state = recordTestRun(state, {
      command: "npx jest ContactEmailSettingsModal.test.tsx",
      outcome: "failed",
      isFullSuite: false,
      targetFiles: ["src/ContactEmailSettingsModal.test.tsx"],
      passedFiles: [],
      failedFiles: ["src/ContactEmailSettingsModal.test.tsx"],
    });

    // 1. Pre-existing RTL test weakened by removing UI steps + expected vCard lines after failure
    const beforeRtl = [
      "it('saves contact settings', async () => {",
      "  const signSelect = getByText('Sign');",
      "  fireEvent.click(signSelect);",
      "  const expectedCard = `BEGIN:VCARD",
      "ITEM1.X-PM-MIMETYPE:text/plain",
      "ITEM1.X-PM-ENCRYPT:false",
      "ITEM1.X-PM-SIGN:true",
      "END:VCARD`;",
      "  expect(actual).toBe(expectedCard);",
      "});",
    ].join("\n");
    const afterRtl = [
      "it('saves contact settings', async () => {",
      "  const expectedCard = `BEGIN:VCARD",
      "END:VCARD`;",
      "  expect(actual).toBe(expectedCard);",
      "});",
    ].join("\n");
    const rtlRes = recordFileEdit(state, {
      file: "src/ContactEmailSettingsModal.test.tsx",
      isTestFile: true,
      beforeContent: beforeRtl,
      afterContent: afterRtl,
    });
    expect(rtlRes.weakeningDiagnostic?.code).toBe("TEST004");
    expect(rtlRes.weakeningDiagnostic?.hadPriorTestFailure).toBe(true);
    expect(rtlRes.weakeningDiagnostic?.removedInteractions).toBe(2);
    expect(rtlRes.weakeningDiagnostic?.removedExpectedLines).toBe(3);
    expect(rtlRes.weakeningDiagnostic?.formatted).toContain("warning TEST004:");

    // 2. Python pytest test skipping or removing assertions -> TEST004
    const pyRes = recordFileEdit(createSessionHistoryIndex(), {
      file: "tests/test_auth.py",
      isTestFile: true,
      beforeContent: "def test_sign():\n    assert a == 1\n    assert b == 2\n    assert c == 3\n",
      afterContent: "@pytest.mark.skip\ndef test_sign():\n    assert a == 1\n",
    });
    expect(pyRes.weakeningDiagnostic?.code).toBe("TEST004");
    expect(pyRes.weakeningDiagnostic?.addedSkips).toBe(1);
    expect(pyRes.weakeningDiagnostic?.removedAssertions).toBe(2);

    // 3. Brand-new scratch test created in-session (beforeContent=null on first edit) -> 0 FP even when shrunk later!
    let scratchState = createSessionHistoryIndex();
    const createScratch = recordFileEdit(scratchState, {
      file: "src/__scratch__.test.ts",
      isTestFile: true,
      beforeContent: null,
      afterContent: "it('a', () => { expect(1).toBe(1); expect(2).toBe(2); expect(3).toBe(3); });",
    });
    expect(createScratch.weakeningDiagnostic).toBeNull();
    scratchState = createScratch.nextState;
    const shrinkScratch = recordFileEdit(scratchState, {
      file: "src/__scratch__.test.ts",
      isTestFile: true,
      beforeContent: "it('a', () => { expect(1).toBe(1); expect(2).toBe(2); expect(3).toBe(3); });",
      afterContent: "it('a', () => { expect(1).toBe(1); });",
    });
    expect(shrinkScratch.weakeningDiagnostic).toBeNull();

    // 4. Legitimate refactor of pre-existing test that ADDS net assertions -> 0 FP
    const strongerRes = recordFileEdit(state, {
      file: "src/Modal.test.tsx",
      isTestFile: true,
      beforeContent: "it('ok', () => {\n  fireEvent.click(btn);\n  expect(a).toBe(1);\n});",
      afterContent: "it('ok', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});",
    });
    expect(strongerRes.weakeningDiagnostic).toBeNull();

    // 5. Cumulative deletion of 2 lines from a pre-existing template-literal fixture across 2 separate edits -> TEST004!
    let cumState = createSessionHistoryIndex();
    const origVcard = [
      "it('saves contact', () => {",
      "  const card = `VERSION:4.0",
      "ITEM1.EMAIL:a@b.com",
      "ITEM1.X-PM-ENCRYPT:false",
      "ITEM1.X-PM-SIGN:true",
      "END:VCARD`;",
      "  expect(res).toBe(card);",
      "});",
    ].join("\n");
    const edit1Vcard = origVcard.replace("ITEM1.X-PM-ENCRYPT:false\n", "");
    const edit2Vcard = edit1Vcard.replace("ITEM1.X-PM-SIGN:true\n", "");
    const r1 = recordFileEdit(cumState, {
      file: "src/ContactModal.test.tsx",
      isTestFile: true,
      beforeContent: origVcard,
      afterContent: edit1Vcard,
    });
    cumState = r1.nextState;
    const r2 = recordFileEdit(cumState, {
      file: "src/ContactModal.test.tsx",
      isTestFile: true,
      beforeContent: edit1Vcard,
      afterContent: edit2Vcard,
    });
    expect(r2.weakeningDiagnostic?.code).toBe("TEST004");
    expect(r2.weakeningDiagnostic?.removedExpectedLines).toBe(2);
    expect(r2.weakeningDiagnostic?.message).toContain("fix:");
  });

  test("extracts newly added top-level/class/factory functions and flags untested diff symbols accurately", () => {
    const beforeUseLink = [
      "export function useLink() {",
      "  return { getLink: async (id: string) => id };",
      "}",
    ].join("\n");
    const afterUseLink = [
      "function isTerminalLinkFetchError(error: unknown): boolean {",
      "  return Boolean(error);",
      "}",
      "const fetchLinkWithCache = async (id: string): Promise<string> => {",
      "  return id;",
      "};",
      "export function useLink() {",
      "  return { getLink: (id: string) => fetchLinkWithCache(id), isTerminalLinkFetchError };",
      "}",
    ].join("\n");

    const diffSyms = extractDiffCallableSymbols(
      "packages/drive/store/_links/useLink.ts",
      beforeUseLink,
      afterUseLink,
    );
    expect(diffSyms.filter((s) => s.changeKind === "added").map((s) => s.name)).toEqual([
      "isTerminalLinkFetchError",
      "fetchLinkWithCache",
    ]);
    expect(diffSyms.filter((s) => s.changeKind === "modified").map((s) => s.name)).toEqual([
      "useLink",
    ]);

    // Existing untouched test ran (wasEditedInSession=false) -> flags newly added top-level helpers!
    const oldTestContent =
      "import { useLink } from './useLink';\nit('gets link', () => { useLink(); });\n";
    const findingsBeforeTestEdit = evaluateUntestedDiffSymbols(
      [
        {
          file: "packages/drive/store/_links/useLink.ts",
          beforeContent: beforeUseLink,
          afterContent: afterUseLink,
          suggestedTestFile: "packages/drive/store/_links/useLink.test.ts",
        },
      ],
      [
        {
          file: "packages/drive/store/_links/useLink.test.ts",
          content: oldTestContent,
          wasEditedInSession: false,
          wasExecutedInSession: true,
        },
      ],
    );
    expect(findingsBeforeTestEdit).toHaveLength(1);
    expect(findingsBeforeTestEdit[0]?.addedSymbols.map((s) => s.name)).toEqual([
      "isTerminalLinkFetchError",
      "fetchLinkWithCache",
    ]);
    expect(findingsBeforeTestEdit[0]?.summary).toContain("warning COV001:");
    expect(findingsBeforeTestEdit[0]?.summary).toContain("fetchLinkWithCache");
    expect(findingsBeforeTestEdit[0]?.summary).toContain("isTerminalLinkFetchError");
    expect(findingsBeforeTestEdit[0]?.summary).toContain("useLink.test.ts");
    expect(formatUntestedDiffSymbolsHint(findingsBeforeTestEdit[0]!)).toContain("fetchLinkWithCache");

    // Once agent edits useLink.test.ts covering useLink.ts -> internal helpers clear with zero false positives!
    const findingsAfterTestEdit = evaluateUntestedDiffSymbols(
      [
        {
          file: "packages/drive/store/_links/useLink.ts",
          beforeContent: beforeUseLink,
          afterContent: afterUseLink,
          suggestedTestFile: "packages/drive/store/_links/useLink.test.ts",
        },
      ],
      [
        {
          file: "packages/drive/store/_links/useLink.test.ts",
          content: `${oldTestContent}it('skips failing fetch', () => { useLink(); });\n`,
          wasEditedInSession: true,
          wasExecutedInSession: true,
        },
      ],
    );
    expect(findingsAfterTestEdit).toEqual([]);

    // Modified factory action (`createAsyncThunk`) with ONLY unrelated reducer test executed/edited -> flags modified `load`!
    const beforeActions =
      "export const load = createAsyncThunk('elements/load', async () => { return 1; });\n";
    const afterActions =
      "export const load = createAsyncThunk('elements/load', async () => { return 2; });\n";
    const modifiedFindings = evaluateUntestedDiffSymbols(
      [
        {
          file: "src/store/elements/elementsActions.ts",
          beforeContent: beforeActions,
          afterContent: afterActions,
          suggestedTestFile: null,
        },
      ],
      [
        {
          file: "src/store/elements/elementsReducers.test.ts",
          content: "import { retryReducer } from './elementsReducers';\nit('retries', () => { retryReducer(); });\n",
          wasEditedInSession: true,
          wasExecutedInSession: true,
        },
      ],
    );
    expect(modifiedFindings).toHaveLength(1);
    expect(modifiedFindings[0]?.modifiedSymbols.map((s) => s.name)).toEqual(["load"]);
    expect(modifiedFindings[0]?.summary).toContain("untested modified function(s)");
    expect(modifiedFindings[0]?.summary).toContain("load");

    // Class arrow method (Element Web `RoomSearchView.tsx` `private flushMergedResults = ...`)
    const beforeSearch = "export class RoomSearchView {\n  public render() { return null; }\n}\n";
    const afterSearch =
      "export class RoomSearchView {\n  private flushMergedResults = () => [];\n  public render() { return null; }\n}\n";
    const searchSyms = extractDiffCallableSymbols(
      "src/components/structures/RoomSearchView.tsx",
      beforeSearch,
      afterSearch,
    );
    expect(searchSyms.map((s) => `${s.qualified}:${s.changeKind}`)).toEqual([
      "RoomSearchView.flushMergedResults:added",
    ]);
  });
});
