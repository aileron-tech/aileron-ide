// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { basename, posix } from "node:path";
import ts from "typescript";
import { formatUnifiedHint } from "./hint-format.ts";

// ---------- Domain Types & ADTs ----------

export type PreStopNudgeSeverity = "warning" | "error";

export type TestRunOutcome = "passed" | "failed" | "zero_tests";

export interface FileHistoryEntry {
  readonly file: string;
  readonly isTestFile: boolean;
  readonly existedBeforeSession: boolean;
  readonly editCount: number;
  readonly lastEditEpoch: number;
  readonly everUsedFakeClock: boolean;
  readonly latestLongSleepMs: number | null;
  readonly hadTestFailureBeforeEdit: boolean;
  readonly initialTestChecks?: TestCheckCounts | null;
}

export interface TestHistoryEntry {
  readonly testFile: string;
  readonly lastEditedEpoch: number;
  readonly lastRunEpoch: number;
  readonly lastPassedEpoch: number;
  readonly lastFailedEpoch: number;
  readonly consecutiveFailures: number;
  readonly lastZeroTestsFound: boolean;
}

export interface NudgeHistoryState {
  readonly warningNudgeCount: number;
  readonly maxWarningNudges: number;
  readonly errorNudgeCount: number;
  readonly maxErrorNudges: number;
  readonly seenFingerprints: ReadonlySet<string>;
}

export interface SessionTestRunSummary {
  readonly lastRunEpoch: number;
  readonly lastPassedEpoch: number;
  readonly lastFailedEpoch: number;
  readonly lastOutcome: TestRunOutcome | null;
  readonly lastFailedCommand: string | null;
  readonly lastFailedTarget: string | null;
  readonly lastFailedSummary: string | null;
  readonly consecutiveFailures: number;
  readonly totalFailedRuns: number;
  readonly totalPassedRuns: number;
}

export interface SessionHistoryIndex {
  readonly epoch: number;
  readonly byFile: ReadonlyMap<string, FileHistoryEntry>;
  readonly byTest: ReadonlyMap<string, TestHistoryEntry>;
  readonly nudges: NudgeHistoryState;
  readonly testRuns: SessionTestRunSummary;
}

export interface CreateSessionHistoryOptions {
  readonly maxWarningNudges?: number;
  readonly maxErrorNudges?: number;
}

export interface RecordFileEditInput {
  readonly file: string;
  readonly isTestFile: boolean;
  readonly beforeContent?: string | null;
  readonly afterContent?: string | null;
}

export interface TestSleepOrClockDiagnostic {
  readonly code: "TEST002";
  readonly severity: "warning";
  readonly file: string;
  readonly introducedSleepMs: number | null;
  readonly removedFakeClockAfterFailure: boolean;
  readonly message: string;
  readonly formatted: string;
}

export interface TestWeakeningDiagnostic {
  readonly code: "TEST004";
  readonly severity: "warning";
  readonly file: string;
  readonly removedAssertions: number;
  readonly removedInteractions: number;
  readonly removedTestCases: number;
  readonly addedSkips: number;
  readonly removedExpectedLines: number;
  readonly hadPriorTestFailure: boolean;
  readonly message: string;
  readonly formatted: string;
}

export interface RecordFileEditResult {
  readonly nextState: SessionHistoryIndex;
  readonly diagnostic: TestSleepOrClockDiagnostic | null;
  readonly weakeningDiagnostic: TestWeakeningDiagnostic | null;
}

export interface RecordTestRunInput {
  readonly command: string;
  readonly outcome: TestRunOutcome;
  readonly isFullSuite: boolean;
  readonly targetFiles: readonly string[];
  readonly passedFiles: readonly string[];
  readonly failedFiles: readonly string[];
  readonly cwdPrefix?: string;
  readonly failureSummary?: string;
}

export interface UnverifiedEditedTestFinding {
  readonly code: "COV002";
  readonly severity: "warning";
  readonly file: string;
  readonly lastEditedEpoch: number;
  readonly lastPassedEpoch: number;
  readonly lastZeroTestsFound: boolean;
  readonly summary: string;
}

export type DiffCallableVisibility = "exported" | "internal";
export type DiffCallableChangeKind = "added" | "modified";

export interface DiffCallableSymbol {
  readonly name: string;
  readonly qualified: string;
  readonly kind: "function" | "method" | "getter";
  readonly visibility: DiffCallableVisibility;
  readonly changeKind: DiffCallableChangeKind;
  readonly line: number;
}

export interface EditedSourceDiffInput {
  readonly file: string;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly suggestedTestFile?: string | null;
}

export interface SessionTestFileSnapshot {
  readonly file: string;
  readonly content: string;
  readonly wasEditedInSession: boolean;
  readonly wasExecutedInSession: boolean;
}

export interface UntestedDiffSymbolsFinding {
  readonly code: "COV001";
  readonly severity: "warning";
  readonly file: string;
  readonly symbols: readonly DiffCallableSymbol[];
  readonly addedSymbols: readonly DiffCallableSymbol[];
  readonly modifiedSymbols: readonly DiffCallableSymbol[];
  readonly suggestedTestFile: string | null;
  readonly summary: string;
}

export interface RedTestFailureFinding {
  readonly code: "TEST003";
  readonly severity: "error";
  readonly file: string;
  readonly lastFailedEpoch: number;
  readonly lastPassedEpoch: number;
  readonly consecutiveFailures: number;
  readonly command: string | null;
  readonly summary: string;
}

export interface PreStopNudgeRequest {
  readonly severity: PreStopNudgeSeverity;
  readonly fingerprint: string;
  readonly criticalBypassBudget?: boolean;
}

export type PreStopNudgeDecision =
  | {
      readonly tag: "Emit";
      readonly severity: PreStopNudgeSeverity;
      readonly fingerprint: string;
    }
  | {
      readonly tag: "Suppress";
      readonly reason:
        | "empty"
        | "duplicate_fingerprint"
        | "warning_budget_exhausted"
        | "error_budget_exhausted";
    };

// ---------- Constants & Language-Agnostic Patterns ----------

export const DEFAULT_LONG_SLEEP_THRESHOLD_MS = 5_000;
export const DEFAULT_MAX_WARNING_NUDGES = 1;
export const DEFAULT_MAX_ERROR_NUDGES = 2;

const FAKE_CLOCK_RE =
  /\b(?:useFakeTimers|FakeTimers|sinon\.useFakeTimers|freezegun|freeze_time|pytest_freezer|time_machine|monkeypatch|MockClock|FakeClock|TestClock|ManualClock|FixedClock|clockwork|timecop|lolex)\b|tokio::time::(?:pause|advance)\b|\bjasmine\.clock\s*\(/;

const PY_QUALIFIED_SLEEP_RE =
  /\b(?:time|asyncio|trio|anyio)\.sleep\s*\(\s*(\d[\d_]*(?:\.\d+)?)\s*\)/g;

const PY_BARE_SLEEP_RE = /(?<![.\w])sleep\s*\(\s*(\d[\d_]*(?:\.\d+)?)\s*\)/g;

const GO_SLEEP_NUM_FIRST_RE =
  /\btime\.(?:Sleep|After)\s*\(\s*(\d[\d_]*(?:\.\d+)?)\s*\*\s*time\.(Millisecond|Second|Minute)\b/g;

const GO_SLEEP_UNIT_FIRST_RE =
  /\btime\.(?:Sleep|After)\s*\(\s*time\.(Millisecond|Second|Minute)\s*\*\s*(\d[\d_]*(?:\.\d+)?)\b/g;

const GO_SLEEP_UNIT_ONLY_RE = /\btime\.(?:Sleep|After)\s*\(\s*time\.(Minute)\s*\)/g;

const RUST_SLEEP_SECS_RE =
  /\b(?:tokio::time::sleep|std::thread::sleep|thread::sleep|async_std::task::sleep|smol::Timer::after)\s*\(\s*(?:std::time::|tokio::time::)?Duration::from_secs(?:_f64|_f32)?\s*\(\s*(\d[\d_]*(?:\.\d+)?)\s*\)\s*\)/g;

const RUST_SLEEP_MILLIS_RE =
  /\b(?:tokio::time::sleep|std::thread::sleep|thread::sleep|async_std::task::sleep|smol::Timer::after)\s*\(\s*(?:std::time::|tokio::time::)?Duration::from_millis\s*\(\s*(\d[\d_]*)\s*\)\s*\)/g;

const SET_TIMEOUT_MS_RE =
  /(?:(?<![.\w])|\b(?:globalThis|window)\.)setTimeout\s*\([^;\n]*,\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)?)\s*\)/g;

const GENERIC_MS_WAIT_RE =
  /(?<![.\w])(?:wait|sleep|delay|pause|sleepMs|waitMs|waitForTimeout)\s*\(\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)?)\s*\)/g;

const JAVA_THREAD_SLEEP_RE =
  /\bThread\.sleep\s*\(\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)?)\s*\)/g;

const COMMENT_LINE_RE = /^\s*(?:\/\/|#|\/\*|\*)/;

const ZERO_TESTS_OUTPUT_PATTERNS: readonly RegExp[] = [
  /\bNo tests found\b/i,
  /\bcollected 0 items\b/i,
  /\b(?:Ran 0 tests|no tests ran|0 tests ran|found no tests|no test files|no tests to run)\b/i,
  /\[no test files\]/i,
  /\[no tests to run\]/i,
  /\btest result:\s+ok\.\s+0\s+passed;\s+0\s+failed\b/i,
] as const;

const ZERO_PASSED_PATTERNS: readonly RegExp[] = [
  /(?:^|[^\d])0\s+passed\b/i,
  /(?:^|[^\d])0\s+passing\b/i,
  /^\s*0\s+pass\s*$/m,
] as const;

const NONZERO_FAILURE_OR_PASS_PATTERNS: readonly RegExp[] = [
  /\b[1-9]\d*\s+(?:failed|failing|errors?|passed|passing)\b/i,
  /^\s*[1-9]\d*\s+(?:fail|pass)\s*$/m,
] as const;

const GENERIC_TEST_BASENAMES: ReadonlySet<string> = new Set<string>([
  "index.test.ts",
  "index.test.tsx",
  "index.test.js",
  "index.spec.ts",
  "index.spec.js",
  "test_index.py",
  "test_main.py",
  "main_test.go",
]);

// ---------- Pure Helpers ----------

function parseNumericExpr(raw: string): number | null {
  const parts = raw
    .split("*")
    .map((part) => part.replaceAll("_", "").trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  let acc = 1;
  for (const part of parts) {
    const val = Number(part);
    if (!Number.isFinite(val) || val < 0) return null;
    acc *= val;
  }
  return acc;
}

function goUnitMultiplierMs(unit: string): number {
  if (unit === "Minute") return 60_000;
  if (unit === "Second") return 1_000;
  return 1;
}

function stripCommentOnlyLines(content: string): string {
  return content
    .split(/\r?\n/)
    .filter((line) => !COMMENT_LINE_RE.test(line))
    .join("\n");
}

function scanMaxMs(
  text: string,
  re: RegExp,
  computeMs: (match: RegExpExecArray) => number | null,
  currentMax: number,
): number {
  re.lastIndex = 0;
  let best = currentMax;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const ms = computeMs(match);
    if (ms !== null && ms > best) {
      best = ms;
    }
    match = re.exec(text);
  }
  return best;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

const RUNNABLE_TEST_PATH_RE =
  /(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$|(?:^|\/)(?:__tests__|tests?|specs?)\/[^/]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$)/i;

function normalizePosixRelPath(filePath: string): string {
  return filePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/");
}

function isRunnableTestFilePath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (clean.length === 0 || clean.startsWith("..") || /\.d\.[cm]?ts$/i.test(clean)) {
    return false;
  }
  return RUNNABLE_TEST_PATH_RE.test(clean);
}

const CONCRETE_FILE_EXT_RE = /\.[a-z0-9]{1,6}$/i;

function normalizeWithCwdPrefix(rawPath: string, cwdPrefix?: string): string {
  const clean = normalizePosixRelPath(rawPath);
  if (clean.length === 0) return "";
  if (cwdPrefix === undefined) return clean;
  const normPrefix = normalizePosixRelPath(cwdPrefix).replace(/\/+$/, "");
  if (
    normPrefix.length === 0 ||
    clean.includes("::") ||
    clean === normPrefix ||
    clean.startsWith(`${normPrefix}/`)
  ) {
    return clean;
  }
  return normalizePosixRelPath(`${normPrefix}/${clean}`);
}

function doesTargetMatchTestFile(
  rawTarget: string,
  testRelPath: string,
  cwdPrefix?: string,
): boolean {
  const testNorm = normalizePosixRelPath(testRelPath);
  const testLower = testNorm.toLowerCase();
  const targetNorm = normalizePosixRelPath(
    rawTarget.replace(/\/\.\.\.$/, "").replace(/\/+$/, ""),
  );
  if (targetNorm.length === 0) return false;

  const candidates = [targetNorm];
  const prefixed = normalizeWithCwdPrefix(targetNorm, cwdPrefix);
  if (prefixed.length > 0 && prefixed !== targetNorm) {
    candidates.push(prefixed);
  }

  const testDirLower = testLower.endsWith("_test.go") ? posix.dirname(testLower) : "";

  for (const cand of candidates) {
    const candLower = cand.toLowerCase();
    const isConcreteFile =
      CONCRETE_FILE_EXT_RE.test(candLower) || isRunnableTestFilePath(cand);
    if (testLower === candLower) return true;
    if (testLower.endsWith(`/${candLower}`)) return true;
    if (!isConcreteFile) {
      if (testLower.startsWith(`${candLower}/`)) return true;
      if (candLower.length >= 3 && testLower.includes(candLower)) return true;
    }
    if (
      testDirLower.length > 0 &&
      testDirLower !== "." &&
      (candLower === testDirLower || candLower.endsWith(`/${testDirLower}`))
    ) {
      return true;
    }
  }

  return false;
}

function isMatchingTestEntry(
  candidate: string,
  entryKey: string,
  cwdPrefix?: string,
): boolean {
  const normCand = normalizePosixRelPath(candidate);
  const normKey = normalizePosixRelPath(entryKey);
  if (normCand.length === 0 || normKey.length === 0) return false;
  if (normCand === normKey) return true;
  if (
    doesTargetMatchTestFile(normCand, normKey, cwdPrefix) ||
    doesTargetMatchTestFile(normKey, normCand, cwdPrefix)
  ) {
    return true;
  }
  return false;
}

function sharesNonGenericTestBasename(a: string, b: string): boolean {
  const normA = normalizePosixRelPath(a);
  const normB = normalizePosixRelPath(b);
  if (!isRunnableTestFilePath(normA) || !isRunnableTestFilePath(normB)) {
    return false;
  }
  const baseA = basename(normA).toLowerCase();
  const baseB = basename(normB).toLowerCase();
  if (baseA !== baseB) return false;
  return !GENERIC_TEST_BASENAMES.has(baseA);
}

// ---------- Pure Detectors ----------

/**
 * Language-agnostic detector for fake/mock clock setups across TS/JS/Python/Go/Rust/Ruby.
 */
export function detectFakeClockUsage(content: string): boolean {
  if (content.trim().length === 0) return false;
  const activeLines = stripCommentOnlyLines(content);
  return FAKE_CLOCK_RE.test(activeLines);
}

/**
 * Language-agnostic detector for real wall-clock sleep/wait calls >= thresholdMs (default 5000ms)
 * across TS/JS (`wait`, `sleep`, `setTimeout`), Python (`time.sleep`, `asyncio.sleep`),
 * Go (`time.Sleep`), Rust (`tokio::time::sleep`, `thread::sleep`), and Java (`Thread.sleep`).
 */
export function detectLongRealSleepMs(
  content: string,
  options?: { readonly thresholdMs?: number; readonly filePath?: string },
): number | null {
  if (content.trim().length === 0) return null;
  const thresholdMs = options?.thresholdMs ?? DEFAULT_LONG_SLEEP_THRESHOLD_MS;
  const active = stripCommentOnlyLines(content);
  const isPython = options?.filePath !== undefined && /\.py$/i.test(options.filePath);

  let maxMs = 0;

  // Python / seconds-based qualified sleep
  maxMs = scanMaxMs(
    active,
    PY_QUALIFIED_SLEEP_RE,
    (m) => {
      const secs = parseNumericExpr(m[1] ?? "");
      return secs !== null ? Math.round(secs * 1_000) : null;
    },
    maxMs,
  );

  // Bare `sleep(n)` in `.py` files uses seconds
  if (isPython) {
    maxMs = scanMaxMs(
      active,
      PY_BARE_SLEEP_RE,
      (m) => {
        const secs = parseNumericExpr(m[1] ?? "");
        return secs !== null ? Math.round(secs * 1_000) : null;
      },
      maxMs,
    );
  }

  // Go `time.Sleep(10 * time.Second)` / `time.Sleep(time.Second * 10)` / `time.Sleep(time.Minute)`
  maxMs = scanMaxMs(
    active,
    GO_SLEEP_NUM_FIRST_RE,
    (m) => {
      const n = parseNumericExpr(m[1] ?? "");
      const unit = m[2] ?? "";
      return n !== null ? Math.round(n * goUnitMultiplierMs(unit)) : null;
    },
    maxMs,
  );
  maxMs = scanMaxMs(
    active,
    GO_SLEEP_UNIT_FIRST_RE,
    (m) => {
      const unit = m[1] ?? "";
      const n = parseNumericExpr(m[2] ?? "");
      return n !== null ? Math.round(n * goUnitMultiplierMs(unit)) : null;
    },
    maxMs,
  );
  maxMs = scanMaxMs(
    active,
    GO_SLEEP_UNIT_ONLY_RE,
    (m) => goUnitMultiplierMs(m[1] ?? ""),
    maxMs,
  );

  // Rust `tokio::time::sleep(Duration::from_secs(10))` / `thread::sleep(Duration::from_millis(5000))`
  maxMs = scanMaxMs(
    active,
    RUST_SLEEP_SECS_RE,
    (m) => {
      const secs = parseNumericExpr(m[1] ?? "");
      return secs !== null ? Math.round(secs * 1_000) : null;
    },
    maxMs,
  );
  maxMs = scanMaxMs(
    active,
    RUST_SLEEP_MILLIS_RE,
    (m) => parseNumericExpr(m[1] ?? ""),
    maxMs,
  );

  // JS/TS `setTimeout(..., 10000)` (never matches `jest.setTimeout(30000)`)
  maxMs = scanMaxMs(
    active,
    SET_TIMEOUT_MS_RE,
    (m) => parseNumericExpr(m[1] ?? ""),
    maxMs,
  );

  // Java `Thread.sleep(5000)`
  maxMs = scanMaxMs(
    active,
    JAVA_THREAD_SLEEP_RE,
    (m) => parseNumericExpr(m[1] ?? ""),
    maxMs,
  );

  // Generic ms waits (`wait(21000)`, `sleep(5000)`, `delay(6000)`) outside `.py`
  if (!isPython) {
    maxMs = scanMaxMs(
      active,
      GENERIC_MS_WAIT_RE,
      (m) => parseNumericExpr(m[1] ?? ""),
      maxMs,
    );
  }

  return maxMs >= thresholdMs ? maxMs : null;
}

/**
 * Pure language-agnostic detector for test runs that executed 0 tests
 * (e.g. Jest `No tests found`, pytest `collected 0 items`, Go `[no test files]`,
 * Rust `0 passed; 0 failed`).
 */
export function isZeroTestsFoundOutput(output: string): boolean {
  const clean = stripAnsi(output);
  if (clean.trim().length === 0) return false;
  for (const re of ZERO_TESTS_OUTPUT_PATTERNS) {
    if (re.test(clean)) {
      return true;
    }
  }
  const hasZeroPassed = ZERO_PASSED_PATTERNS.some((re) => re.test(clean));
  if (!hasZeroPassed) return false;
  const hasNonZeroResult = NONZERO_FAILURE_OR_PASS_PATTERNS.some((re) => re.test(clean));
  return !hasNonZeroResult;
}

/**
 * Extract failing test file paths from stdout/stderr across Jest, Vitest, Pytest, Go, and Rust.
 */
export function extractFailedTestPathsFromOutput(output: string): readonly string[] {
  const clean = stripAnsi(output);
  if (clean.trim().length === 0) return [];
  const found = new Set<string>();

  const patterns: readonly RegExp[] = [
    // Jest / Vitest: `FAIL path/to/file.test.ts`
    /^\s*FAIL\s+([^\s(]+?\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs))\b/gm,
    // Pytest: `FAILED tests/test_foo.py::test_bar`
    /^\s*FAILED\s+([^\s:]+?\.py)(?:::|\s|$)/gm,
    // Go: `FAIL\tmodule/pkg\t0.01s`
    /^\s*FAIL\t([^\s]+)\b/gm,
    // Rust: `test module::tests::case ... FAILED`
    /^\s*test\s+([A-Za-z0-9_:]+)\s+\.\.\.\s+FAILED\s*$/gm,
  ];

  for (const re of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null = re.exec(clean);
    while (match !== null) {
      const raw = (match[1] ?? "").trim();
      if (raw.length > 0) {
        found.add(normalizePosixRelPath(raw));
      }
      match = re.exec(clean);
    }
  }

  return [...found];
}

// ---------- State Constructors & Pure Reducers ----------

export function createSessionHistoryIndex(
  options?: CreateSessionHistoryOptions,
): SessionHistoryIndex {
  return {
    epoch: 0,
    byFile: new Map<string, FileHistoryEntry>(),
    byTest: new Map<string, TestHistoryEntry>(),
    nudges: {
      warningNudgeCount: 0,
      maxWarningNudges: Math.max(0, options?.maxWarningNudges ?? DEFAULT_MAX_WARNING_NUDGES),
      errorNudgeCount: 0,
      maxErrorNudges: Math.max(0, options?.maxErrorNudges ?? DEFAULT_MAX_ERROR_NUDGES),
      seenFingerprints: new Set<string>(),
    },
    testRuns: {
      lastRunEpoch: 0,
      lastPassedEpoch: 0,
      lastFailedEpoch: 0,
      lastOutcome: null,
      lastFailedCommand: null,
      lastFailedTarget: null,
      lastFailedSummary: null,
      consecutiveFailures: 0,
      totalFailedRuns: 0,
      totalPassedRuns: 0,
    },
  };
}

function formatFakeClockFixExample(file: string, sleepMs: number | null): string {
  const ms = sleepMs ?? 5000;
  if (/\.py$/i.test(file)) {
    return `fix: monkeypatch.setattr(time, "sleep", lambda _: None)`;
  }
  if (/\.go$/i.test(file)) {
    return "fix: inject fake clock / channel trigger instead of time.Sleep(...)";
  }
  if (/\.rs$/i.test(file)) {
    return "fix: tokio::time::pause(); tokio::time::advance(Duration::from_millis(...)).await;";
  }
  return `fix: jest.useFakeTimers(); jest.advanceTimersByTime(${ms});`;
}

function buildTest002Diagnostic(
  file: string,
  introducedSleepMs: number | null,
  removedFakeClockAfterFailure: boolean,
): TestSleepOrClockDiagnostic {
  const fixExample = formatFakeClockFixExample(file, introducedSleepMs);
  let message: string;
  if (introducedSleepMs !== null && removedFakeClockAfterFailure) {
    message = `${file} introduced real-time sleep (${introducedSleepMs}ms) and removed fake/mock clock setup after test failure; ${fixExample}`;
  } else if (introducedSleepMs !== null) {
    message = `${file} introduced real-time sleep (${introducedSleepMs}ms) in test; ${fixExample}`;
  } else {
    message = `${file} removed fake/mock clock setup after test failure; ${fixExample}`;
  }
  return {
    code: "TEST002",
    severity: "warning",
    file,
    introducedSleepMs,
    removedFakeClockAfterFailure,
    message,
    formatted: `warning TEST002: ${message}`,
  };
}

const ASSERTION_LINE_RE =
  /(?:\b(?:expect|assert\w*|Assert\.\w+|assert_eq!|assert_ne!|assert!|require\.\w+|should\.\w+)\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(|^\s*assert\s+[^#\n])/;

const TEST_INTERACTION_LINE_RE =
  /\b(?:fireEvent\.|userEvent\.|screen\.(?:get|find|query)By\w+|(?:get|find)By(?:Text|Role|Title|LabelText|TestId|PlaceholderText)|page\.(?:click|fill|type|press|locator))\b/;

const TEST_CASE_DECL_RE =
  /^\s*(?:(?:it|test)\s*\(|def\s+test_\w+|func\s+Test[A-Z0-9_]\w*\s*\(|#\[test\]|@Test\b|\[(?:Fact|Theory)\])/;

const SKIPPED_TEST_DECL_RE =
  /(?:\b(?:(?:it|test|describe)\.(?:skip|todo)\s*\(|(?:xit|xtest|xdescribe)\s*\(|pytest\.skip\s*\(|t\.Skip\s*\()|@pytest\.mark\.skip\b|#\[ignore\]|@(?:Disabled|Ignore)\b)/;

const EXPECTED_TEMPLATE_BLOCK_RE =
  /(?:`([^`]*\n[^`]*)`|"""([\s\S]*?\n[\s\S]*?)"""|'''([\s\S]*?\n[\s\S]*?)''')/g;

interface TestCheckCounts {
  readonly assertions: number;
  readonly interactions: number;
  readonly testCases: number;
  readonly skippedCases: number;
  readonly expectedLiteralLines: number;
}

function countTestChecks(content: string): TestCheckCounts {
  let assertions = 0;
  let interactions = 0;
  let testCases = 0;
  let skippedCases = 0;

  for (const line of content.split(/\r?\n/)) {
    if (COMMENT_LINE_RE.test(line)) continue;
    if (ASSERTION_LINE_RE.test(line)) assertions += 1;
    if (TEST_INTERACTION_LINE_RE.test(line)) interactions += 1;
    if (TEST_CASE_DECL_RE.test(line)) testCases += 1;
    if (SKIPPED_TEST_DECL_RE.test(line)) skippedCases += 1;
  }

  let expectedLiteralLines = 0;
  EXPECTED_TEMPLATE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null = EXPECTED_TEMPLATE_BLOCK_RE.exec(content);
  while (match !== null) {
    const body = match[1] ?? match[2] ?? match[3] ?? "";
    for (const rawLine of body.split(/\r?\n/)) {
      if (rawLine.trim().length > 0) expectedLiteralLines += 1;
    }
    match = EXPECTED_TEMPLATE_BLOCK_RE.exec(content);
  }

  return { assertions, interactions, testCases, skippedCases, expectedLiteralLines };
}

/**
 * Pure polyglot detector for `warning TEST004:` — catches weakening of a pre-existing
 * test file (deleting test cases, skipping tests, removing assertions/UI interactions,
 * or shrinking inline `expected*` output blocks) while allowing legitimate refactors
 * that add net assertions and never flagging brand-new test files created in-session.
 */
export function evaluateTestWeakeningOnEdit(
  file: string,
  beforeContent: string,
  afterContent: string,
  hadPriorTestFailure: boolean,
  initialBeforeChecks?: TestCheckCounts | null,
): TestWeakeningDiagnostic | null {
  const before = initialBeforeChecks ?? countTestChecks(beforeContent);
  const after = countTestChecks(afterContent);

  const removedAssertions = Math.max(0, before.assertions - after.assertions);
  const removedInteractions = Math.max(0, before.interactions - after.interactions);
  const removedTestCases = Math.max(0, before.testCases - after.testCases);
  const addedSkips = Math.max(0, after.skippedCases - before.skippedCases);
  const removedExpectedLines = Math.max(0, before.expectedLiteralLines - after.expectedLiteralLines);

  // If the author strengthened overall assertion count without deleting/skipping tests or shrinking expectations, stay silent
  if (
    after.assertions > before.assertions &&
    removedTestCases === 0 &&
    addedSkips === 0 &&
    removedExpectedLines === 0
  ) {
    return null;
  }

  const triggered =
    removedTestCases >= 1 ||
    addedSkips >= 1 ||
    removedAssertions >= 2 ||
    (removedAssertions >= 1 && hadPriorTestFailure) ||
    removedInteractions >= 2 ||
    (removedInteractions >= 1 && (removedExpectedLines >= 1 || hadPriorTestFailure)) ||
    (removedExpectedLines >= 1 && hadPriorTestFailure) ||
    removedExpectedLines >= 2;

  if (!triggered) return null;

  const reasons: string[] = [];
  if (removedTestCases > 0) reasons.push(`removed ${removedTestCases} test case(s)`);
  if (addedSkips > 0) reasons.push(`skipped ${addedSkips} test(s)`);
  if (removedAssertions > 0) reasons.push(`removed ${removedAssertions} assertion(s)`);
  if (removedInteractions > 0) reasons.push(`removed ${removedInteractions} test interaction step(s)`);
  if (removedExpectedLines > 0) reasons.push(`removed ${removedExpectedLines} expected-output line(s)`);

  const failureSuffix = hadPriorTestFailure ? " after a failing test run" : "";
  const message = `${file} weakened a pre-existing test (${reasons.join(", ")})${failureSuffix}; fix: revert the test expectation/assertion deletions and fix the production code to satisfy the original test`;

  return {
    code: "TEST004",
    severity: "warning",
    file,
    removedAssertions,
    removedInteractions,
    removedTestCases,
    addedSkips,
    removedExpectedLines,
    hadPriorTestFailure,
    message,
    formatted: `warning TEST004: ${message}`,
  };
}

export function recordFileEdit(
  state: SessionHistoryIndex,
  input: RecordFileEditInput,
): RecordFileEditResult {
  const normFile = normalizePosixRelPath(input.file);
  if (normFile.length === 0 || normFile.startsWith("..")) {
    return { nextState: state, diagnostic: null, weakeningDiagnostic: null };
  }

  const nextEpoch = state.epoch + 1;
  const prevFile = state.byFile.get(normFile);
  const beforeContent = input.beforeContent ?? null;
  const afterContent = input.afterContent ?? null;
  const existedBeforeSession =
    prevFile !== undefined ? prevFile.existedBeforeSession : beforeContent !== null;

  const beforeHasFakeClock = beforeContent !== null ? detectFakeClockUsage(beforeContent) : false;
  const afterHasFakeClock = afterContent !== null ? detectFakeClockUsage(afterContent) : false;
  const everUsedFakeClock =
    (prevFile?.everUsedFakeClock ?? false) || beforeHasFakeClock || afterHasFakeClock;

  const beforeLongSleepMs =
    input.isTestFile && beforeContent !== null
      ? detectLongRealSleepMs(beforeContent, { filePath: normFile })
      : null;
  const afterLongSleepMs =
    input.isTestFile && afterContent !== null
      ? detectLongRealSleepMs(afterContent, { filePath: normFile })
      : null;

  const prevTestEntry = state.byTest.get(normFile);
  const hadPriorTestFailure =
    state.testRuns.totalFailedRuns > 0 || (prevTestEntry?.lastFailedEpoch ?? 0) > 0;
  const hadTestFailureBeforeEdit =
    (prevFile?.hadTestFailureBeforeEdit ?? false) || hadPriorTestFailure;

  const initialTestChecks: TestCheckCounts | null =
    input.isTestFile && existedBeforeSession
      ? (prevFile?.initialTestChecks ?? (beforeContent !== null ? countTestChecks(beforeContent) : null))
      : null;

  const nextByFile = new Map<string, FileHistoryEntry>(state.byFile);
  nextByFile.set(normFile, {
    file: normFile,
    isTestFile: input.isTestFile,
    existedBeforeSession,
    editCount: (prevFile?.editCount ?? 0) + 1,
    lastEditEpoch: nextEpoch,
    everUsedFakeClock,
    latestLongSleepMs: afterLongSleepMs,
    hadTestFailureBeforeEdit,
    initialTestChecks,
  });

  let nextByTest: ReadonlyMap<string, TestHistoryEntry> = state.byTest;
  if (input.isTestFile) {
    const mutableByTest = new Map<string, TestHistoryEntry>(state.byTest);
    mutableByTest.set(normFile, {
      testFile: normFile,
      lastEditedEpoch: nextEpoch,
      lastRunEpoch: prevTestEntry?.lastRunEpoch ?? 0,
      lastPassedEpoch: prevTestEntry?.lastPassedEpoch ?? 0,
      lastFailedEpoch: prevTestEntry?.lastFailedEpoch ?? 0,
      consecutiveFailures: prevTestEntry?.consecutiveFailures ?? 0,
      lastZeroTestsFound: prevTestEntry?.lastZeroTestsFound ?? false,
    });
    nextByTest = mutableByTest;
  }

  let diagnostic: TestSleepOrClockDiagnostic | null = null;
  let weakeningDiagnostic: TestWeakeningDiagnostic | null = null;
  if (input.isTestFile) {
    const introducedSleepMs =
      afterLongSleepMs !== null &&
      (beforeLongSleepMs === null || afterLongSleepMs > beforeLongSleepMs)
        ? afterLongSleepMs
        : null;
    const removedFakeClockAfterFailure =
      beforeHasFakeClock && !afterHasFakeClock && hadPriorTestFailure;

    if (introducedSleepMs !== null || removedFakeClockAfterFailure) {
      diagnostic = buildTest002Diagnostic(
        normFile,
        introducedSleepMs,
        removedFakeClockAfterFailure,
      );
    }

    if (existedBeforeSession && beforeContent !== null && afterContent !== null) {
      weakeningDiagnostic = evaluateTestWeakeningOnEdit(
        normFile,
        beforeContent,
        afterContent,
        hadPriorTestFailure,
        initialTestChecks,
      );
    }
  }

  return {
    nextState: {
      ...state,
      epoch: nextEpoch,
      byFile: nextByFile,
      byTest: nextByTest,
    },
    diagnostic,
    weakeningDiagnostic,
  };
}

export function recordTestRun(
  state: SessionHistoryIndex,
  input: RecordTestRunInput,
): SessionHistoryIndex {
  const nextEpoch = state.epoch + 1;
  const nextByTest = new Map<string, TestHistoryEntry>(state.byTest);

  const normTargets = [
    ...new Set(
      input.targetFiles
        .map((f) => normalizeWithCwdPrefix(f, input.cwdPrefix))
        .filter((f) => f.length > 0),
    ),
  ];
  const normPassed = [
    ...new Set(
      input.passedFiles
        .map((f) => normalizeWithCwdPrefix(f, input.cwdPrefix))
        .filter((f) => f.length > 0),
    ),
  ];
  const normFailed = [
    ...new Set(
      input.failedFiles
        .map((f) => normalizeWithCwdPrefix(f, input.cwdPrefix))
        .filter((f) => f.length > 0),
    ),
  ];

  if (input.outcome === "passed") {
    if (input.isFullSuite) {
      for (const [key, entry] of nextByTest.entries()) {
        nextByTest.set(key, {
          ...entry,
          lastRunEpoch: nextEpoch,
          lastPassedEpoch: nextEpoch,
          consecutiveFailures: 0,
          lastZeroTestsFound: false,
        });
      }
    } else {
      const passedMatchers = [...new Set([...normPassed, ...normTargets])];
      const existingKeys = [...nextByTest.keys()];
      for (const key of existingKeys) {
        const entry = nextByTest.get(key);
        if (entry === undefined) continue;
        const directMatch = passedMatchers.some((cand) =>
          isMatchingTestEntry(cand, key, input.cwdPrefix),
        );
        const basenameRecoveryMatch =
          !directMatch &&
          entry.lastFailedEpoch > entry.lastPassedEpoch &&
          entry.lastEditedEpoch === 0 &&
          passedMatchers.some((cand) => sharesNonGenericTestBasename(cand, key));
        if (directMatch || basenameRecoveryMatch) {
          nextByTest.set(key, {
            ...entry,
            lastRunEpoch: nextEpoch,
            lastPassedEpoch: nextEpoch,
            consecutiveFailures: 0,
            lastZeroTestsFound: false,
          });
        }
      }
      for (const passedFile of normPassed) {
        const matchedExisting = existingKeys.some((key) =>
          isMatchingTestEntry(passedFile, key, input.cwdPrefix),
        );
        if (matchedExisting) continue;
        nextByTest.set(passedFile, {
          testFile: passedFile,
          lastEditedEpoch: 0,
          lastRunEpoch: nextEpoch,
          lastPassedEpoch: nextEpoch,
          lastFailedEpoch: 0,
          consecutiveFailures: 0,
          lastZeroTestsFound: false,
        });
      }
    }

    return {
      ...state,
      epoch: nextEpoch,
      byTest: nextByTest,
      testRuns: {
        ...state.testRuns,
        lastRunEpoch: nextEpoch,
        lastPassedEpoch: nextEpoch,
        lastOutcome: "passed",
        consecutiveFailures: 0,
        totalPassedRuns: state.testRuns.totalPassedRuns + 1,
      },
    };
  }

  if (input.outcome === "zero_tests") {
    for (const [key, entry] of nextByTest.entries()) {
      const applies =
        input.isFullSuite ||
        normTargets.length === 0 ||
        normTargets.some((t) => isMatchingTestEntry(t, key, input.cwdPrefix));
      if (applies) {
        nextByTest.set(key, {
          ...entry,
          lastRunEpoch: nextEpoch,
          lastZeroTestsFound: true,
        });
      }
    }

    return {
      ...state,
      epoch: nextEpoch,
      byTest: nextByTest,
      testRuns: {
        ...state.testRuns,
        lastRunEpoch: nextEpoch,
        lastOutcome: "zero_tests",
      },
    };
  }

  // Failed test run: match existing canonical keys first so subpackage runs never duplicate keys
  const failedTargets = normFailed.length > 0 ? normFailed : normTargets;
  const existingKeys = [...nextByTest.keys()];
  const touchedKeys = new Set<string>();
  let canonicalFailedTarget: string | null = null;

  for (const failedFile of failedTargets) {
    const matchedKeys = existingKeys.filter((key) =>
      isMatchingTestEntry(failedFile, key, input.cwdPrefix),
    );
    if (matchedKeys.length > 0) {
      for (const key of matchedKeys) {
        if (canonicalFailedTarget === null) {
          canonicalFailedTarget = key;
        }
        if (touchedKeys.has(key)) continue;
        const prev = nextByTest.get(key);
        if (prev === undefined) continue;
        nextByTest.set(key, {
          ...prev,
          lastRunEpoch: nextEpoch,
          lastFailedEpoch: nextEpoch,
          consecutiveFailures: prev.consecutiveFailures + 1,
          lastZeroTestsFound: false,
        });
        touchedKeys.add(key);
      }
      continue;
    }

    if (canonicalFailedTarget === null) {
      canonicalFailedTarget = failedFile;
    }
    if (!touchedKeys.has(failedFile)) {
      const prev = nextByTest.get(failedFile);
      nextByTest.set(failedFile, {
        testFile: failedFile,
        lastEditedEpoch: prev?.lastEditedEpoch ?? 0,
        lastRunEpoch: nextEpoch,
        lastPassedEpoch: prev?.lastPassedEpoch ?? 0,
        lastFailedEpoch: nextEpoch,
        consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
        lastZeroTestsFound: false,
      });
      touchedKeys.add(failedFile);
    }
  }

  return {
    ...state,
    epoch: nextEpoch,
    byTest: nextByTest,
    testRuns: {
      ...state.testRuns,
      lastRunEpoch: nextEpoch,
      lastFailedEpoch: nextEpoch,
      lastOutcome: "failed",
      lastFailedCommand: input.command.trim().slice(0, 140),
      lastFailedTarget: canonicalFailedTarget ?? failedTargets[0] ?? null,
      lastFailedSummary:
        input.failureSummary !== undefined && input.failureSummary.trim().length > 0
          ? input.failureSummary.trim().slice(0, 160)
          : null,
      consecutiveFailures: state.testRuns.consecutiveFailures + 1,
      totalFailedRuns: state.testRuns.totalFailedRuns + 1,
    },
  };
}

// ---------- Pre-Stop Evaluators & Separate Budgets ----------

/**
 * Evaluate `warning COV002:` for any edited/created test file whose `lastPassedEpoch < lastEditedEpoch`
 * (never passed after edit, including runs that found `0 tests`).
 */
export function evaluateUnverifiedEditedTests(
  state: SessionHistoryIndex,
): readonly UnverifiedEditedTestFinding[] {
  const findings: UnverifiedEditedTestFinding[] = [];
  for (const entry of state.byTest.values()) {
    if (entry.lastEditedEpoch <= 0) continue;
    if (entry.lastPassedEpoch >= entry.lastEditedEpoch) continue;
    const summary = entry.lastZeroTestsFound
      ? `warning COV002: edited test file ${entry.testFile} ran 0 tests and has not passed since its last edit; run it with the package test runner until it passes`
      : `warning COV002: edited test file ${entry.testFile} has not passed since its last edit; run it to verify your test changes`;
    findings.push({
      code: "COV002",
      severity: "warning",
      file: entry.testFile,
      lastEditedEpoch: entry.lastEditedEpoch,
      lastPassedEpoch: entry.lastPassedEpoch,
      lastZeroTestsFound: entry.lastZeroTestsFound,
      summary,
    });
  }
  findings.sort((a, b) => a.file.localeCompare(b.file));
  return findings;
}

/**
 * Evaluate `error TEST003:` hard red-test exit guard: fires when a test run failed more recently
 * than it passed (`lastFailedEpoch > lastPassedEpoch`), preventing premature exit after red runs.
 */
export function evaluateRedTestExitGuard(
  state: SessionHistoryIndex,
): readonly RedTestFailureFinding[] {
  const perFile: RedTestFailureFinding[] = [];
  for (const entry of state.byTest.values()) {
    if (entry.lastFailedEpoch <= entry.lastPassedEpoch) continue;
    const detail =
      state.testRuns.lastFailedSummary !== null &&
      state.testRuns.lastFailedTarget === entry.testFile
        ? ` (${state.testRuns.lastFailedSummary})`
        : "";
    perFile.push({
      code: "TEST003",
      severity: "error",
      file: entry.testFile,
      lastFailedEpoch: entry.lastFailedEpoch,
      lastPassedEpoch: entry.lastPassedEpoch,
      consecutiveFailures: entry.consecutiveFailures,
      command: state.testRuns.lastFailedCommand,
      summary: `error TEST003: test ${entry.testFile} failed${detail} and has not passed since; fix the failure and re-run tests before finishing`,
    });
  }

  if (perFile.length > 0) {
    perFile.sort(
      (a, b) => b.lastFailedEpoch - a.lastFailedEpoch || a.file.localeCompare(b.file),
    );
    return perFile;
  }

  if (state.testRuns.lastFailedEpoch > state.testRuns.lastPassedEpoch) {
    const scope =
      state.testRuns.lastFailedTarget ??
      state.testRuns.lastFailedCommand ??
      "recent test command";
    const detail =
      state.testRuns.lastFailedSummary !== null
        ? ` (${state.testRuns.lastFailedSummary})`
        : "";
    return [
      {
        code: "TEST003",
        severity: "error",
        file: state.testRuns.lastFailedTarget ?? "",
        lastFailedEpoch: state.testRuns.lastFailedEpoch,
        lastPassedEpoch: state.testRuns.lastPassedEpoch,
        consecutiveFailures: state.testRuns.consecutiveFailures,
        command: state.testRuns.lastFailedCommand,
        summary: `error TEST003: most recent test run failed (${scope})${detail} and has not passed since; fix the failure and re-run tests before finishing`,
      },
    ];
  }

  return [];
}

/**
 * Pure separate-budget pre-stop gate:
 * - `warning` nudges are strictly capped at `maxWarningNudges` (default 1).
 * - `error` nudges have an independent budget (`maxErrorNudges`, default 2), so consuming a
 *   prior warning nudge (e.g. COV001) NEVER silences a subsequent hard error (e.g. TS error or TEST003).
 * - Identical fingerprints are deduplicated via `seenFingerprints` to prevent loops.
 */
export function evaluatePreStopNudge(
  state: SessionHistoryIndex,
  request: PreStopNudgeRequest,
): PreStopNudgeDecision {
  const fp = request.fingerprint.trim();
  if (fp.length === 0) {
    return { tag: "Suppress", reason: "empty" };
  }
  if (state.nudges.seenFingerprints.has(fp)) {
    return { tag: "Suppress", reason: "duplicate_fingerprint" };
  }
  if (request.severity === "warning") {
    if (state.nudges.warningNudgeCount >= state.nudges.maxWarningNudges) {
      return { tag: "Suppress", reason: "warning_budget_exhausted" };
    }
    return { tag: "Emit", severity: "warning", fingerprint: fp };
  }
  if (
    state.nudges.errorNudgeCount >= state.nudges.maxErrorNudges &&
    request.criticalBypassBudget !== true
  ) {
    return { tag: "Suppress", reason: "error_budget_exhausted" };
  }
  return { tag: "Emit", severity: "error", fingerprint: fp };
}

export function recordPreStopNudge(
  state: SessionHistoryIndex,
  request: PreStopNudgeRequest,
): SessionHistoryIndex {
  const fp = request.fingerprint.trim();
  if (fp.length === 0) {
    return state;
  }
  const nextSeen = new Set<string>(state.nudges.seenFingerprints);
  nextSeen.add(fp);
  return {
    ...state,
    nudges: {
      ...state.nudges,
      warningNudgeCount:
        request.severity === "warning"
          ? state.nudges.warningNudgeCount + 1
          : state.nudges.warningNudgeCount,
      errorNudgeCount:
        request.severity === "error"
          ? state.nudges.errorNudgeCount + 1
          : state.nudges.errorNudgeCount,
      seenFingerprints: nextSeen,
    },
  };
}

// ---------- Diff-Symbol / New-Function Test Reference Coverage Evaluator ----------

const JS_TS_DIFF_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PYTHON_DIFF_EXT_RE = /\.py$/i;
const GO_DIFF_EXT_RE = /\.go$/i;
const RUST_DIFF_EXT_RE = /\.rs$/i;

const IGNORED_DIFF_LIFECYCLE_METHODS: ReadonlySet<string> = new Set<string>([
  "constructor",
  "render",
  "componentDidMount",
  "componentDidUpdate",
  "componentWillUnmount",
  "shouldComponentUpdate",
  "getSnapshotBeforeUpdate",
  "componentDidCatch",
  "toString",
  "valueOf",
  "toJSON",
  "dispose",
  "destroy",
]);

const GENERIC_SOURCE_STEMS: ReadonlySet<string> = new Set<string>([
  "index",
  "main",
  "app",
  "utils",
  "util",
  "types",
  "type",
  "constants",
  "helpers",
  "helper",
  "common",
  "init",
  "__init__",
  "mod",
  "lib",
]);

interface ExtractedCallableRecord {
  readonly name: string;
  readonly qualified: string;
  readonly kind: "function" | "method" | "getter";
  readonly visibility: DiffCallableVisibility;
  readonly line: number;
  readonly bodyFingerprint: string;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeBodyFingerprint(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function hasTsModifierKind(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return mods !== undefined && mods.some((m) => m.kind === kind);
}

function isFactoryCallableInitializer(expr: ts.Expression): boolean {
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return true;
  }
  if (!ts.isCallExpression(expr)) {
    return false;
  }
  const callee = expr.expression;
  const isAllowedCallee =
    ts.isIdentifier(callee) ||
    (ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "React" &&
      (callee.name.text === "memo" || callee.name.text === "forwardRef"));
  if (!isAllowedCallee) {
    return false;
  }
  return expr.arguments.some(
    (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
  );
}

function collectJsTsCallableRecords(
  relPath: string,
  content: string,
): readonly ExtractedCallableRecord[] {
  if (content.trim().length === 0) return [];
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true);

  const reExportedLocals = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        reExportedLocals.add((spec.propertyName ?? spec.name).text);
      }
    } else if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      reExportedLocals.add(stmt.expression.text);
    }
  }

  const found: ExtractedCallableRecord[] = [];
  const seen = new Set<string>();
  const push = (rec: ExtractedCallableRecord): void => {
    if (seen.has(rec.qualified)) return;
    seen.add(rec.qualified);
    found.push(rec);
  };

  for (const stmt of sf.statements) {
    const stmtExported = hasTsModifierKind(stmt, ts.SyntaxKind.ExportKeyword);

    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      const name = stmt.name.text;
      if (!IGNORED_DIFF_LIFECYCLE_METHODS.has(name)) {
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        const visibility: DiffCallableVisibility =
          stmtExported || reExportedLocals.has(name) ? "exported" : "internal";
        push({
          name,
          qualified: name,
          kind: "function",
          visibility,
          line,
          bodyFingerprint: normalizeBodyFingerprint(stmt.getText(sf)),
        });
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer !== undefined &&
          isFactoryCallableInitializer(decl.initializer)
        ) {
          const name = decl.name.text;
          if (!IGNORED_DIFF_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(decl.getStart(sf)).line + 1;
            const visibility: DiffCallableVisibility =
              stmtExported || reExportedLocals.has(name) ? "exported" : "internal";
            push({
              name,
              qualified: name,
              kind: "function",
              visibility,
              line,
              bodyFingerprint: normalizeBodyFingerprint(decl.getText(sf)),
            });
          }
        }
      }
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      const className = stmt.name.text;
      const classExported = stmtExported || reExportedLocals.has(className);
      for (const member of stmt.members) {
        const isPrivateOrProtected =
          hasTsModifierKind(member, ts.SyntaxKind.PrivateKeyword) ||
          hasTsModifierKind(member, ts.SyntaxKind.ProtectedKeyword);

        if (
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.body !== undefined
        ) {
          const name = member.name.text;
          if (!IGNORED_DIFF_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
            const visibility: DiffCallableVisibility =
              classExported && !isPrivateOrProtected && !name.startsWith("_")
                ? "exported"
                : "internal";
            push({
              name,
              qualified: `${className}.${name}`,
              kind: "method",
              visibility,
              line,
              bodyFingerprint: normalizeBodyFingerprint(member.getText(sf)),
            });
          }
        } else if (
          ts.isGetAccessorDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.body !== undefined
        ) {
          const name = member.name.text;
          if (!IGNORED_DIFF_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
            const visibility: DiffCallableVisibility =
              classExported && !isPrivateOrProtected && !name.startsWith("_")
                ? "exported"
                : "internal";
            push({
              name,
              qualified: `${className}.${name}`,
              kind: "getter",
              visibility,
              line,
              bodyFingerprint: normalizeBodyFingerprint(member.getText(sf)),
            });
          }
        } else if (
          ts.isPropertyDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.initializer !== undefined &&
          (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
        ) {
          const name = member.name.text;
          if (!IGNORED_DIFF_LIFECYCLE_METHODS.has(name)) {
            const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
            const visibility: DiffCallableVisibility =
              classExported && !isPrivateOrProtected && !name.startsWith("_")
                ? "exported"
                : "internal";
            push({
              name,
              qualified: `${className}.${name}`,
              kind: "method",
              visibility,
              line,
              bodyFingerprint: normalizeBodyFingerprint(member.getText(sf)),
            });
          }
        }
      }
    }
  }

  return found;
}

function collectPolyglotLineCallableRecords(
  relPath: string,
  content: string,
): readonly ExtractedCallableRecord[] {
  if (content.trim().length === 0) return [];
  const lines = content.split(/\r?\n/);
  const found: ExtractedCallableRecord[] = [];
  const seen = new Set<string>();

  const isPy = PYTHON_DIFF_EXT_RE.test(relPath);
  const isGo = GO_DIFF_EXT_RE.test(relPath);
  const isRs = RUST_DIFF_EXT_RE.test(relPath);
  if (!isPy && !isGo && !isRs) return [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    let name: string | null = null;
    let visibility: DiffCallableVisibility = "exported";

    if (isPy) {
      const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(rawLine);
      if (m !== null && m[1] !== undefined) {
        name = m[1];
        visibility = name.startsWith("_") ? "internal" : "exported";
      }
    } else if (isGo) {
      const m = /^func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)\s*\(/.exec(rawLine);
      if (m !== null && m[1] !== undefined) {
        name = m[1];
        visibility = /^[A-Z]/.test(name) ? "exported" : "internal";
      }
    } else if (isRs) {
      const m = /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\s*[<(]/.exec(rawLine);
      if (m !== null && m[2] !== undefined) {
        name = m[2];
        visibility = m[1] !== undefined ? "exported" : "internal";
      }
    }

    if (name === null || IGNORED_DIFF_LIFECYCLE_METHODS.has(name) || seen.has(name)) {
      continue;
    }
    seen.add(name);
    const snippet = lines.slice(i, Math.min(lines.length, i + 8)).join("\n");
    found.push({
      name,
      qualified: name,
      kind: "function",
      visibility,
      line: i + 1,
      bodyFingerprint: normalizeBodyFingerprint(snippet),
    });
  }

  return found;
}

function collectCallableRecords(
  relPath: string,
  content: string,
): readonly ExtractedCallableRecord[] {
  if (JS_TS_DIFF_EXT_RE.test(relPath)) {
    return collectJsTsCallableRecords(relPath, content);
  }
  return collectPolyglotLineCallableRecords(relPath, content);
}

/**
 * Pure diff-symbol extractor: compares `beforeContent` and `afterContent` of an edited
 * production file and returns all newly added or modified exported/top-level functions
 * and class methods/getters.
 */
export function extractDiffCallableSymbols(
  relPath: string,
  beforeContent: string | null,
  afterContent: string,
): readonly DiffCallableSymbol[] {
  const afterRecords = collectCallableRecords(relPath, afterContent);
  if (afterRecords.length === 0) return [];

  if (beforeContent === null) {
    return afterRecords.map((rec) => ({
      name: rec.name,
      qualified: rec.qualified,
      kind: rec.kind,
      visibility: rec.visibility,
      changeKind: "added" as const,
      line: rec.line,
    }));
  }

  const beforeByQualified = new Map<string, ExtractedCallableRecord>();
  for (const rec of collectCallableRecords(relPath, beforeContent)) {
    beforeByQualified.set(rec.qualified, rec);
  }

  const diff: DiffCallableSymbol[] = [];
  for (const rec of afterRecords) {
    const prev = beforeByQualified.get(rec.qualified);
    if (prev === undefined) {
      diff.push({
        name: rec.name,
        qualified: rec.qualified,
        kind: rec.kind,
        visibility: rec.visibility,
        changeKind: "added",
        line: rec.line,
      });
    } else if (prev.bodyFingerprint !== rec.bodyFingerprint) {
      diff.push({
        name: rec.name,
        qualified: rec.qualified,
        kind: rec.kind,
        visibility: rec.visibility,
        changeKind: "modified",
        line: rec.line,
      });
    }
  }
  return diff;
}

function extractSourceStem(relPath: string): string | null {
  const norm = normalizePosixRelPath(relPath);
  const base = basename(norm);
  const dotIdx = base.lastIndexOf(".");
  const stem = (dotIdx > 0 ? base.slice(0, dotIdx) : base).toLowerCase();
  if (stem.length < 3 || GENERIC_SOURCE_STEMS.has(stem)) {
    return null;
  }
  return stem;
}

function extractTestStem(testRelPath: string): string | null {
  const norm = normalizePosixRelPath(testRelPath);
  let base = basename(norm);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    base = base.slice(0, dotIdx);
  }
  const stripped = base
    .replace(/(?:[._-](?:test|spec|tests|specs))$/i, "")
    .replace(/^test_/i, "")
    .toLowerCase();
  if (stripped.length < 3 || GENERIC_SOURCE_STEMS.has(stripped)) {
    return null;
  }
  return stripped;
}

function isStemMatchedSourceTest(sourceFile: string, testFile: string): boolean {
  const srcStem = extractSourceStem(sourceFile);
  if (srcStem === null) return false;
  const testStem = extractTestStem(testFile);
  return testStem !== null && testStem === srcStem;
}

export function doesTestContentReferenceSymbol(content: string, symbolName: string): boolean {
  if (content.trim().length === 0 || symbolName.trim().length === 0) {
    return false;
  }
  const active = stripCommentOnlyLines(content);
  const re = new RegExp(`\\b${escapeRegExpLiteral(symbolName)}\\b`);
  return re.test(active);
}

export function doesTestSnapshotReferenceSource(
  snapshot: SessionTestFileSnapshot,
  sourceFile: string,
  exportedSymbolNames: readonly string[],
): boolean {
  if (isStemMatchedSourceTest(sourceFile, snapshot.file)) {
    return true;
  }
  if (snapshot.content.trim().length === 0) {
    return false;
  }
  const active = stripCommentOnlyLines(snapshot.content);
  const srcStem = extractSourceStem(sourceFile);
  if (srcStem !== null) {
    const moduleImportRe = new RegExp(
      `['"\`][^'"\`]*(?:^|\\/)${escapeRegExpLiteral(srcStem)}(?:\\.[cm]?[jt]sx?)?['"\`]`,
      "i",
    );
    if (moduleImportRe.test(active)) {
      return true;
    }
  }
  for (const symName of exportedSymbolNames) {
    if (symName.length < 4) continue;
    if (doesTestContentReferenceSymbol(active, symName)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure diff-symbol coverage evaluator:
 * - For newly added exported functions/methods: flags any symbol with 0 references across
 *   session executed/edited/covering tests.
 * - For newly added internal top-level functions/methods (e.g. `fetchLinkWithCache`,
 *   `isTerminalLinkFetchError`, `flushMergedResults`): flags them when they have 0 direct
 *   test references AND no test file edited during this session covers the edited source file.
 * - For modified functions (when no newly added symbols are flagged): flags them ONLY when
 *   0 executed/edited test files in this session reference either the modified functions
 *   or the edited source file itself.
 */
export function evaluateUntestedDiffSymbols(
  sources: readonly EditedSourceDiffInput[],
  testSnapshots: readonly SessionTestFileSnapshot[],
): readonly UntestedDiffSymbolsFinding[] {
  const sessionTests = testSnapshots.filter(
    (t) => t.wasEditedInSession || t.wasExecutedInSession,
  );
  const editedTests = testSnapshots.filter((t) => t.wasEditedInSession);

  const findings: UntestedDiffSymbolsFinding[] = [];

  for (const src of sources) {
    const normFile = normalizePosixRelPath(src.file);
    if (normFile.length === 0) continue;

    const diffSymbols = extractDiffCallableSymbols(normFile, src.beforeContent, src.afterContent);
    if (diffSymbols.length === 0) continue;

    const exportedNames = [
      ...new Set(
        collectCallableRecords(normFile, src.afterContent)
          .filter((r) => r.visibility === "exported")
          .map((r) => r.name),
      ),
    ];

    const hasEditedTestCoveringSource = editedTests.some((t) =>
      doesTestSnapshotReferenceSource(t, normFile, exportedNames),
    );
    const hasSessionTestCoveringSource = sessionTests.some((t) =>
      doesTestSnapshotReferenceSource(t, normFile, exportedNames),
    );

    const addedExported = diffSymbols.filter(
      (s) => s.changeKind === "added" && s.visibility === "exported",
    );
    const addedInternal = diffSymbols.filter(
      (s) => s.changeKind === "added" && s.visibility === "internal",
    );
    const modified = diffSymbols.filter((s) => s.changeKind === "modified");

    const untestedAddedExported = addedExported.filter(
      (sym) => !testSnapshots.some((t) => doesTestContentReferenceSymbol(t.content, sym.name)),
    );
    const untestedAddedInternal = hasEditedTestCoveringSource
      ? []
      : addedInternal.filter(
          (sym) => !testSnapshots.some((t) => doesTestContentReferenceSymbol(t.content, sym.name)),
        );

    const untestedAdded = [...untestedAddedExported, ...untestedAddedInternal];

    let untestedModified: readonly DiffCallableSymbol[] = [];
    if (untestedAdded.length === 0 && modified.length > 0 && !hasSessionTestCoveringSource) {
      const anyModifiedReferenced = modified.some((sym) =>
        sessionTests.some((t) => doesTestContentReferenceSymbol(t.content, sym.name)),
      );
      if (!anyModifiedReferenced) {
        untestedModified = modified;
      }
    }

    const combined = untestedAdded.length > 0 ? untestedAdded : untestedModified;
    if (combined.length === 0) continue;

    const suggestedTestFile =
      src.suggestedTestFile !== undefined &&
      src.suggestedTestFile !== null &&
      src.suggestedTestFile.trim().length > 0
        ? normalizePosixRelPath(src.suggestedTestFile)
        : null;
    const shown = combined
      .slice(0, 4)
      .map((s) => `${s.qualified} (L${s.line})`)
      .join(", ");
    const overflow = combined.length > 4 ? ` (+${combined.length - 4} more)` : "";
    const targetHint =
      suggestedTestFile !== null
        ? `add focused unit tests in ${suggestedTestFile} exercising these functions`
        : `add focused unit tests exercising ${normFile}`;

    const summary =
      untestedAdded.length > 0
        ? `warning COV001: untested newly added function(s) in ${normFile} (0 test references): ${shown}${overflow}; ${targetHint}`
        : `warning COV001: untested modified function(s) in ${normFile} (0 references in executed/edited tests): ${shown}${overflow}; ${targetHint}`;

    findings.push({
      code: "COV001",
      severity: "warning",
      file: normFile,
      symbols: combined,
      addedSymbols: untestedAdded,
      modifiedSymbols: untestedModified,
      suggestedTestFile,
      summary,
    });
  }

  findings.sort((a, b) => {
    const aHasAdded = a.addedSymbols.length > 0 ? 0 : 1;
    const bHasAdded = b.addedSymbols.length > 0 ? 0 : 1;
    if (aHasAdded !== bHasAdded) return aHasAdded - bHasAdded;
    if (b.symbols.length !== a.symbols.length) return b.symbols.length - a.symbols.length;
    return a.file.localeCompare(b.file);
  });

  return findings;
}

export function formatUntestedDiffSymbolsHint(
  finding: UntestedDiffSymbolsFinding,
  maxItems = 4,
): string {
  const shown = finding.symbols.slice(0, Math.max(1, maxItems));
  const parts = shown.map((s) => `${s.qualified} (L${s.line})`);
  const extra =
    finding.symbols.length > shown.length ? ` (+${finding.symbols.length - shown.length} more)` : "";
  const label =
    finding.addedSymbols.length > 0
      ? `untested newly added function(s) in ${finding.file} (0 test references)`
      : `untested modified function(s) in ${finding.file} (0 references in executed/edited tests)`;
  const action =
    finding.suggestedTestFile !== null
      ? `add focused unit tests in ${finding.suggestedTestFile} exercising these functions`
      : `add focused unit tests exercising ${finding.file}`;
  return formatUnifiedHint({
    kind: "inspect",
    detail: `${label}: ${parts.join(", ")}${extra}`,
    action,
  });
}
