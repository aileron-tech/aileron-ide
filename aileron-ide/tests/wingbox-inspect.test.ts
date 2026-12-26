import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReverseImportGraph,
  buildWingboxSurfacesCliArgs,
  classifyTestCommand,
  createAffectedTestSessionState,
  evaluateAffectedTestInspection,
  evaluateBarrelExportInspection,
  evaluateNamedBarrelExportInspection,
  extractBarrelExportedStems,
  extractJsTsExportedValueSymbols,
  extractPassedTestsFromOutput,
  extractPythonExportedValueSymbols,
  formatBarrelExportHint,
  formatNamedBarrelExportHint,
  formatSurfaceFindingHint,
  hasPositiveTestPassEvidence,
  hasShellPipe,
  hasTestFailureOutput,
  inspectBarrelExportInWorkspace,
  inspectNewExportedSymbolsInBarrel,
  inspectSurfacesInWorkspace,
  isNamedBarrelSymbolResolvedInWorkspace,
  isRunnableTestDirectoryPath,
  isRunnableTestFilePath,
  isSurfaceInspectableFile,
  parseWingboxAffectedTestsJson,
  parseWingboxInspectJson,
  parseWingboxSurfacesJson,
  queryReverseGraphAffectedTests,
  queryWingboxSurfacesCli,
  recordEditedSourceFile,
  recordPassedTestsFromRun,
  stripJsTsComments,
  type AffectedTestsSummary,
} from "../src/wingbox-inspect.ts";
import {
  createOpenProblemsState,
  listOpenProblems,
  reconcileAffectedTestProblems,
} from "../src/open-problems.ts";
import { WingboxMemoryGraph } from "../src/wingbox-memory.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wingbox-inspect-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeTmpFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Barrel / Sibling Export Inspection (pure domain)", () => {
  it("strips line and block comments without corrupting string literals", () => {
    const src = [
      "// export * from './Commented';",
      "/* export * from './BlockCommented'; */",
      "export const url = 'https://example.com/*keep*/';",
      "export * from './RealSink';",
    ].join("\n");
    const stripped = stripJsTsComments(src);
    expect(stripped).not.toContain("Commented");
    expect(stripped).not.toContain("BlockCommented");
    expect(stripped).toContain("https://example.com/*keep*/");
    expect(stripped).toContain("./RealSink");
  });

  it("extracts ESM, TypeScript NodeNext .js, re-exported import, and CJS barrel stems", () => {
    const barrel = [
      "// export * from './Ignored';",
      "export * from './ConsoleSink';",
      "export { JsonSink } from './JsonSink.js';",
      "export type { SinkOptions } from './SinkOptions.ts';",
      "import FileSink from './FileSink';",
      "import InternalOnly from './InternalOnly';",
      "export * from './nested/DeepSink';",
      "export { FileSink };",
    ].join("\n");

    const { exportedStems, referencedStems } = extractBarrelExportedStems(barrel);
    expect(exportedStems.has("ConsoleSink")).toBe(true);
    expect(exportedStems.has("JsonSink")).toBe(true);
    expect(exportedStems.has("SinkOptions")).toBe(true);
    expect(exportedStems.has("FileSink")).toBe(true);
    expect(exportedStems.has("Ignored")).toBe(false);
    expect(exportedStems.has("DeepSink")).toBe(false);
    expect(exportedStems.has("InternalOnly")).toBe(false);
    expect(referencedStems.has("InternalOnly")).toBe(true);
  });

  it("detects unexported new file when siblings are re-exported and formats exact inspect hint", () => {
    const res = evaluateBarrelExportInspection({
      targetFile: "src/sinks/NoOpSink.ts",
      targetSource: "export class NoOpSink { write(): void {} }\n",
      barrelFile: "src/sinks/index.ts",
      barrelSource: "export * from './ConsoleSink';\nexport * from './JsonSink';\n",
      siblingFiles: [
        "src/sinks/index.ts",
        "src/sinks/ConsoleSink.ts",
        "src/sinks/JsonSink.ts",
        "src/sinks/NoOpSink.ts",
      ],
      isNewFile: true,
    });

    expect(res.tag).toBe("Ok");
    if (res.tag === "Ok") {
      expect(res.value).not.toBeNull();
      expect(formatBarrelExportHint(res.value!)).toBe(
        "warning: new file src/sinks/NoOpSink.ts not re-exported in src/sinks/index.ts (siblings are)",
      );
    }
  });

  it("stays silent when target is exported, imported in barrel, has no exports, is a test, or ratio is low", () => {
    // Already exported via NodeNext .js extension
    const alreadyExported = evaluateBarrelExportInspection({
      targetFile: "src/sinks/NoOpSink.ts",
      targetSource: "export class NoOpSink {}\n",
      barrelFile: "src/sinks/index.ts",
      barrelSource: "export * from './ConsoleSink.js';\nexport * from './NoOpSink.js';\n",
      siblingFiles: ["src/sinks/index.ts", "src/sinks/ConsoleSink.ts", "src/sinks/NoOpSink.ts"],
      isNewFile: true,
    });
    expect(alreadyExported).toEqual({ tag: "Ok", value: null });

    // Target has no exports
    const noExports = evaluateBarrelExportInspection({
      targetFile: "src/sinks/sideEffect.ts",
      targetSource: "console.log('init');\n",
      barrelFile: "src/sinks/index.ts",
      barrelSource: "export * from './ConsoleSink';\n",
      siblingFiles: ["src/sinks/index.ts", "src/sinks/ConsoleSink.ts", "src/sinks/sideEffect.ts"],
      isNewFile: true,
    });
    expect(noExports).toEqual({ tag: "Ok", value: null });

    // Test file
    const testFile = evaluateBarrelExportInspection({
      targetFile: "src/sinks/NoOpSink.test.ts",
      targetSource: "export const helper = 1;\n",
      barrelFile: "src/sinks/index.ts",
      barrelSource: "export * from './ConsoleSink';\n",
      siblingFiles: ["src/sinks/index.ts", "src/sinks/ConsoleSink.ts", "src/sinks/NoOpSink.test.ts"],
      isNewFile: true,
    });
    expect(testFile).toEqual({ tag: "Ok", value: null });

    // Low sibling export ratio (1 of 4 = 0.25 < 0.6)
    const lowRatio = evaluateBarrelExportInspection({
      targetFile: "src/core/NewHelper.ts",
      targetSource: "export const x = 1;\n",
      barrelFile: "src/core/index.ts",
      barrelSource: "export * from './PublicApi';\n",
      siblingFiles: [
        "src/core/index.ts",
        "src/core/PublicApi.ts",
        "src/core/internal1.ts",
        "src/core/internal2.ts",
        "src/core/internal3.ts",
        "src/core/NewHelper.ts",
      ],
      isNewFile: true,
    });
    expect(lowRatio).toEqual({ tag: "Ok", value: null });

    // Pre-existing unexported internal helper (isNewFile: false) when not 100% siblings exported
    const preExistingInternal = evaluateBarrelExportInspection({
      targetFile: "src/core/internal1.ts",
      targetSource: "export const x = 1;\n",
      barrelFile: "src/core/index.ts",
      barrelSource: "export * from './A';\nexport * from './B';\nexport * from './C';\n",
      siblingFiles: [
        "src/core/index.ts",
        "src/core/A.ts",
        "src/core/B.ts",
        "src/core/C.ts",
        "src/core/internal1.ts",
        "src/core/internal2.ts",
      ],
      isNewFile: false,
    });
    expect(preExistingInternal).toEqual({ tag: "Ok", value: null });

    // Pre-existing unexported file (isNewFile: false) MUST stay silent even when 100% of other siblings are exported
    const preExistingAllSiblingsExported = evaluateBarrelExportInspection({
      targetFile: "src/dsl/monitor.ts",
      targetSource: "export function monitor() { return 1; }\n",
      barrelFile: "src/dsl/index.ts",
      barrelSource: "export * from './journey';\nexport * from './step';\n",
      siblingFiles: [
        "src/dsl/index.ts",
        "src/dsl/journey.ts",
        "src/dsl/step.ts",
        "src/dsl/monitor.ts",
      ],
      isNewFile: false,
    });
    expect(preExistingAllSiblingsExported).toEqual({ tag: "Ok", value: null });
  });

  it("restricts inspectBarrelExportInWorkspace to newly created or git-untracked files only", () => {
    const root = createTempDir();
    writeTmpFile(root, "src/dsl/journey.ts", "export const journey = 1;\n");
    writeTmpFile(root, "src/dsl/step.ts", "export const step = 1;\n");
    writeTmpFile(root, "src/dsl/monitor.ts", "export const monitor = 1;\n");
    writeTmpFile(
      root,
      "src/dsl/index.ts",
      "export * from './journey';\nexport * from './step';\n",
    );

    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });

    // Pre-existing tracked file modified: silent both with explicit isNewFile: false and omitted option
    expect(
      inspectBarrelExportInWorkspace(root, "src/dsl/monitor.ts", { isNewFile: false }),
    ).toEqual({ tag: "Ok", value: null });
    expect(inspectBarrelExportInWorkspace(root, "src/dsl/monitor.ts")).toEqual({
      tag: "Ok",
      value: null,
    });

    // Newly created untracked file: fires both with explicit isNewFile: true and git-untracked inference
    writeTmpFile(root, "src/dsl/alert.ts", "export const alertRule = 1;\n");
    const explicitNew = inspectBarrelExportInWorkspace(root, "src/dsl/alert.ts", {
      isNewFile: true,
    });
    expect(explicitNew.tag).toBe("Ok");
    if (explicitNew.tag === "Ok") {
      expect(explicitNew.value).not.toBeNull();
      expect(explicitNew.value?.isNewFile).toBe(true);
      expect(formatBarrelExportHint(explicitNew.value!)).toBe(
        "warning: new file src/dsl/alert.ts not re-exported in src/dsl/index.ts (siblings are)",
      );
    }

    const inferredUntracked = inspectBarrelExportInWorkspace(root, "src/dsl/alert.ts");
    expect(inferredUntracked.tag).toBe("Ok");
    if (inferredUntracked.tag === "Ok") {
      expect(inferredUntracked.value).not.toBeNull();
      expect(inferredUntracked.value?.file).toBe("src/dsl/alert.ts");
    }

    // Explicit isNewFile: false overrides git untracked status (e.g. modifying an existing file in a non-git dir)
    expect(
      inspectBarrelExportInWorkspace(root, "src/dsl/alert.ts", { isNewFile: false }),
    ).toEqual({ tag: "Ok", value: null });
  });
});

describe("Affected-Test Inspection (pure domain)", () => {
  it("classifies non-test, full-suite, and targeted test commands accurately", () => {
    // Non-test
    expect(classifyTestCommand("git status")).toEqual({ kind: "NotTest" });
    expect(classifyTestCommand("npm run build")).toEqual({ kind: "NotTest" });
    expect(classifyTestCommand("npx tsc --noEmit")).toEqual({ kind: "NotTest" });
    expect(classifyTestCommand("rg verifyToken src/")).toEqual({ kind: "NotTest" });

    // Full suite
    expect(classifyTestCommand("npm test")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("npm run test")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("pnpm test")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("yarn test")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("bun test")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("npx jest")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("npx jest --runInBand --verbose")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("npm test -- --runInBand")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("npx vitest run")).toEqual({ kind: "FullSuite" });
    expect(classifyTestCommand("go test ./...")).toEqual({ kind: "FullSuite" });

    // Targeted
    expect(classifyTestCommand("npx jest __tests__/core/runner.test.ts")).toEqual({
      kind: "Targeted",
      targetArgs: ["__tests__/core/runner.test.ts"],
      hasNameFilter: false,
    });
    expect(
      classifyTestCommand(
        "NODE_ENV=test npx jest --config jest.config.js __tests__/core/runner.test.ts 2>&1 | tail -n 40",
      ),
    ).toEqual({
      kind: "Targeted",
      targetArgs: ["__tests__/core/runner.test.ts"],
      hasNameFilter: false,
    });
    expect(classifyTestCommand("npm test -- __tests__/core/runner.test.ts")).toEqual({
      kind: "Targeted",
      targetArgs: ["__tests__/core/runner.test.ts"],
      hasNameFilter: false,
    });
    expect(classifyTestCommand("cd packages/core && npx jest runner.test.ts")).toEqual({
      kind: "Targeted",
      targetArgs: ["runner.test.ts"],
      hasNameFilter: false,
      cwdPrefix: "packages/core",
    });
    expect(classifyTestCommand('npx jest -t "handles timeout"')).toEqual({
      kind: "Targeted",
      targetArgs: [],
      hasNameFilter: true,
    });
  });

  it("distinguishes runnable test files from test helpers and fixtures", () => {
    expect(isRunnableTestFilePath("__tests__/core/runner.test.ts")).toBe(true);
    expect(isRunnableTestFilePath("__tests__/core/index.test.ts")).toBe(true);
    expect(isRunnableTestFilePath("test/migrations.ts")).toBe(true);
    expect(isRunnableTestFilePath("src/foo.spec.tsx")).toBe(true);
    expect(isRunnableTestFilePath("__tests__/helpers/factory.ts")).toBe(false);
    expect(isRunnableTestFilePath("__tests__/fixtures/sample.ts")).toBe(false);
    expect(isRunnableTestFilePath("__tests__/index.ts")).toBe(false);
    expect(isRunnableTestFilePath("src/core/runner.ts")).toBe(false);
  });

  it("extracts passed test files from Jest, Vitest, and Bun output", () => {
    const out = [
      "\x1b[32mPASS\x1b[0m __tests__/core/runner.test.ts (1.42 s)",
      "✓ src/utils/format.spec.ts (4 tests)",
      "tests/ide-bus.test.ts:",
    ].join("\n");
    expect(extractPassedTestsFromOutput(out)).toEqual([
      "__tests__/core/runner.test.ts",
      "src/utils/format.spec.ts",
      "tests/ide-bus.test.ts",
    ]);
  });

  it("emits one deduplicated hint for untested affected tests and resets on full-suite pass", () => {
    let state = createAffectedTestSessionState();
    state = recordEditedSourceFile(state, "src/core/runner.ts");

    const affectedByFile = new Map<string, AffectedTestsSummary>([
      [
        "src/core/runner.ts",
        {
          editedFiles: ["src/core/runner.ts"],
          direct: ["__tests__/core/runner.test.ts"],
          transitive: ["__tests__/core/index.test.ts"],
          all: ["__tests__/core/runner.test.ts", "__tests__/core/index.test.ts"],
        },
      ],
    ]);

    // 1. Targeted pass on runner.test.ts -> hints untested index.test.ts
    const run1 = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npx jest __tests__/core/runner.test.ts"),
      stdout: "PASS __tests__/core/runner.test.ts\n",
      affectedTestsByFile: affectedByFile,
    });
    expect(run1.untestedTests).toEqual(["__tests__/core/index.test.ts"]);
    expect(run1.hint).toBe(
      "warning: untested affected test(s) for edited files: __tests__/core/index.test.ts",
    );
    state = run1.nextState;

    // 2. Repeating the same targeted test without editing -> deduplicated (null)
    const run2 = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npx jest __tests__/core/runner.test.ts"),
      stdout: "PASS __tests__/core/runner.test.ts\n",
      affectedTestsByFile: affectedByFile,
    });
    expect(run2.hint).toBeNull();
    state = run2.nextState;

    // 3. Re-editing runner.ts starts a new epoch; full-suite run clears dirty state with zero noise
    state = recordEditedSourceFile(state, "src/core/runner.ts");
    const fullRun = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npm test"),
      stdout: "Test Suites: 2 passed",
      affectedTestsByFile: affectedByFile,
    });
    expect(fullRun.hint).toBeNull();
    state = fullRun.nextState;

    // 4. Subsequent targeted test after full-suite pass stays silent
    const postFull = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npx jest __tests__/core/runner.test.ts"),
      stdout: "PASS __tests__/core/runner.test.ts\n",
      affectedTestsByFile: affectedByFile,
    });
    expect(postFull.hint).toBeNull();
  });

  it("detects test failures across major runners and suppresses affected-test hints on pipe-masked failures", () => {
    // Failing outputs from Jest, Vitest, Mocha, Bun, Pytest, Go, Cargo, and truncated tail diffs
    expect(hasTestFailureOutput("\x1b[31mFAIL\x1b[0m __tests__/index.test.ts\nTests: 1 failed, 2 passed")).toBe(true);
    expect(hasTestFailureOutput("Tests:       19 failed, 0 passed, 19 total")).toBe(true);
    expect(hasTestFailureOutput("Test Suites: 1 failed, 2 passed, 3 total")).toBe(true);
    expect(hasTestFailureOutput("Test Files  1 failed (1)\n     Tests  19 failed (19)")).toBe(true);
    expect(hasTestFailureOutput("  AssertionError: expected undefined to be false")).toBe(true);
    expect(hasTestFailureOutput("  2 failing\n")).toBe(true);
    expect(hasTestFailureOutput("FAILED tests/test_runner.py::test_before_all\n=== 1 failed, 3 passed in 0.12s ===")).toBe(true);
    expect(hasTestFailureOutput("--- FAIL: TestRunner (0.01s)\nFAIL\tgithub.com/org/pkg\t0.02s")).toBe(true);
    expect(hasTestFailureOutput("test runner::before_all ... FAILED\ntest result: FAILED. 0 passed; 1 failed;")).toBe(true);
    expect(hasTestFailureOutput("(fail) handles timeout [1.2ms]\n 1 fail\n")).toBe(true);
    expect(hasTestFailureOutput("Error: Failed to resolve import '@tanstack/router-core' from 'tests/routeKey.test.tsx'")).toBe(true);
    expect(hasTestFailureOutput("Expected: true\nReceived: false\n")).toBe(true);
    expect(hasTestFailureOutput("", "FAIL __tests__/index.test.ts\n")).toBe(true);

    // Passing outputs — including passing test titles mentioning failed/failing/AssertionError and 0 failed counts
    expect(
      hasTestFailureOutput(
        [
          "PASS __tests__/core/runner.test.ts (1.42 s)",
          "  ✓ should handle failed beforeAll hook (5 ms)",
          "  ✓ throws AssertionError on invalid input (2 ms)",
          "  ✓ reports failing journey status cleanly (3 ms)",
          "Test Suites: 0 failed, 1 passed, 1 total",
          "Tests:       0 failed, 3 passed, 3 total",
        ].join("\n"),
      ),
    ).toBe(false);
    expect(hasTestFailureOutput(" ✓ src/readOptions.test.ts (19 tests)\n Test Files  1 passed (1)\n      Tests  19 passed (19)")).toBe(false);
    expect(hasTestFailureOutput("  5 passing (10ms)\n  0 failing\n")).toBe(false);
    expect(hasTestFailureOutput("tests/ide-bus.test.ts:\n(pass) handles FAIL output [1.0ms]\n 12 pass\n 0 fail\n")).toBe(false);
    expect(hasTestFailureOutput("test handle_failed_conn ... ok\ntest result: ok. 12 passed; 0 failed;")).toBe(false);
    expect(hasTestFailureOutput("=== RUN TestFailedCase\n--- PASS: TestFailedCase (0.00s)\nPASS\nok github.com/org/pkg 0.01s")).toBe(false);

    // Pure state machine must suppress affected-tests AND must not mark FullSuite clean when output shows failures
    let state = createAffectedTestSessionState();
    state = recordEditedSourceFile(state, "src/core/runner.ts");
    const affectedByFile = new Map<string, AffectedTestsSummary>([
      [
        "src/core/runner.ts",
        {
          editedFiles: ["src/core/runner.ts"],
          direct: ["__tests__/core/runner.test.ts"],
          transitive: ["__tests__/core/index.test.ts"],
          all: ["__tests__/core/runner.test.ts", "__tests__/core/index.test.ts"],
        },
      ],
    ]);

    const pipedFailTargeted = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npx jest __tests__/core/runner.test.ts | tail -40"),
      stdout: "FAIL __tests__/core/runner.test.ts\nTests: 1 failed, 1 total\n",
      affectedTestsByFile: affectedByFile,
    });
    expect(pipedFailTargeted.hint).toBeNull();
    expect(pipedFailTargeted.untestedTests).toEqual([]);
    expect(pipedFailTargeted.nextState).toBe(state);

    const pipedFailFull = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("npm test | tail -30"),
      stdout: "FAIL __tests__/core/runner.test.ts\nTest Suites: 1 failed, 1 passed, 2 total\n",
      affectedTestsByFile: affectedByFile,
    });
    expect(pipedFailFull.hint).toBeNull();
    expect(pipedFailFull.nextState.fullSuiteEpoch).toBe(0);
  });

  it("builds pure JS/TS reverse import graph and finds multi-hop affected tests through barrels and helpers", () => {
    const files = new Map<string, string>([
      ["src/core/runner.ts", "export function run() { return 1; }"],
      ["src/core/index.ts", "export * from './runner.js';"],
      ["__tests__/helpers/factory.ts", "import { run } from '../../src/core';\nexport const mk = run;"],
      ["__tests__/core/runner.test.ts", "import { run } from '../../src/core/runner';\nrun();"],
      ["__tests__/core/index.test.ts", "import { mk } from '../helpers/factory';\nmk();"],
    ]);
    const rev = buildReverseImportGraph(files);
    const affected = queryReverseGraphAffectedTests(rev, ["src/core/runner.ts"], 4);
    expect(affected.direct).toEqual(["__tests__/core/runner.test.ts"]);
    expect(affected.transitive).toEqual(["__tests__/core/index.test.ts"]);
    expect(affected.all).toEqual(["__tests__/core/runner.test.ts", "__tests__/core/index.test.ts"]);
  });

  it("queries affected tests from WingboxMemoryGraph in memory", () => {
    const indexSexp = `(code-graph :schema 2)
(paths
  (src
    (core
      (n1 runner)
      (n2 index)))
  (__tests__
    (core
      (n3 runner.test)
      (n4 index.test))))
(node n1 ts)
(node n2 ts)
(node n3 ts)
(node n4 ts)
(imports n2 n1 :line 1)
(imports n3 n1 :line 1)
(imports n4 n2 :line 1)`;

    const graph = WingboxMemoryGraph.parseSexp(indexSexp, "");
    expect(graph.hasFile("src/core/runner.ts")).toBe(true);
    expect(graph.hasFile("src/core/new-file.ts")).toBe(false);

    const affected = graph.queryAffectedTests(["src/core/runner.ts"], 4);
    expect(affected.direct).toEqual(["__tests__/core/runner.test.ts"]);
    expect(affected.transitive).toEqual(["__tests__/core/index.test.ts"]);
  });

  it("parses wingbox v0.20.1 affected-tests and inspect JSON outputs deterministically", () => {
    const affectedJson = JSON.stringify({
      status: "ok",
      workspaceRoot: "/repo",
      inputFiles: ["src/core/runner.ts"],
      missingFiles: [],
      maxDepth: 0,
      counts: { total: 2, direct: 1, transitive: 1 },
      direct: ["__tests__/core/runner.test.ts"],
      transitive: ["__tests__/core/index.test.ts", "__tests__/helpers/setup.ts"],
      tests: ["__tests__/core/runner.test.ts", "__tests__/core/index.test.ts"],
      entries: [],
      elapsedMs: 2.45,
    });
    const parsed = parseWingboxAffectedTestsJson(affectedJson, ["src/core/runner.ts"]);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      expect(parsed.value.direct).toEqual(["__tests__/core/runner.test.ts"]);
      expect(parsed.value.transitive).toEqual(["__tests__/core/index.test.ts"]);
    }

    const inspectJson = JSON.stringify({
      status: "findings",
      workspaceRoot: "/repo",
      checkedFiles: ["src/sinks/NoOpSink.ts"],
      checks: ["barrel-export"],
      counts: { total: 1, barrelExport: 1 },
      elapsedMs: 4.12,
      findings: [
        {
          code: "INSP001",
          inspection: "barrel-export",
          severity: "warning",
          file: "src/sinks/NoOpSink.ts",
          directory: "src/sinks",
          barrel: "src/sinks/index.ts",
          language: "ts",
          reexportedSiblings: ["src/sinks/ConsoleSink.ts", "src/sinks/FileSink.ts"],
          reexportedCount: 2,
          totalSiblings: 3,
          coverage: 0.6667,
        },
      ],
    });
    const parsedInspect = parseWingboxInspectJson(inspectJson, true);
    expect(parsedInspect.tag).toBe("Ok");
    if (parsedInspect.tag === "Ok") {
      expect(parsedInspect.value.length).toBe(1);
      expect(formatBarrelExportHint(parsedInspect.value[0]!)).toBe(
        "warning: new file src/sinks/NoOpSink.ts not re-exported in src/sinks/index.ts (siblings are)",
      );
    }
  });

  it("supports Python, Go, and Rust test names, passed-test extraction, pipe-masked failures, and affected-test state machine", () => {
    // 1. Runnable test names including *_test.rs
    expect(isRunnableTestFilePath("src/domain_test.rs")).toBe(true);
    expect(isRunnableTestFilePath("tests/domain_test.rs")).toBe(true);
    expect(isRunnableTestFilePath("internal/domain/entity_test.go")).toBe(true);
    expect(isRunnableTestFilePath("app/test_domain.py")).toBe(true);
    expect(isRunnableTestFilePath("app/domain_test.py")).toBe(true);

    // 2. Passed test extraction for pytest, python -m unittest, go test, and cargo test
    expect(
      extractPassedTestsFromOutput(
        "tests/test_domain.py::test_entity PASSED [ 50%]\ntests/test_order.py ... [100%]\n",
      ),
    ).toEqual(["tests/test_domain.py", "tests/test_order.py"]);

    expect(
      extractPassedTestsFromOutput(
        "",
        "test_create (tests.test_domain.TestDomain) ... ok\n\nRan 1 test in 0.001s\nOK\n",
      ),
    ).toEqual(["tests/test_domain.py"]);

    expect(
      extractPassedTestsFromOutput(
        "ok  \texample.com/app/internal/domain\t0.012s\n?   \texample.com/app/cmd/api\t[no test files]\n",
      ),
    ).toEqual(["example.com/app/internal/domain"]);

    expect(
      extractPassedTestsFromOutput(
        [
          "     Running tests/domain_test.rs (target/debug/deps/domain_test-abc123)",
          "running 2 tests",
          "test test_a ... ok",
          "test test_b ... ok",
          "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out",
          "     Running tests/other_test.rs (target/debug/deps/other_test-def456)",
          "test test_c ... FAILED",
          "test result: FAILED. 0 passed; 1 failed; 0 ignored",
        ].join("\n"),
      ),
    ).toEqual(["tests/domain_test.rs"]);

    // 3. Pipe-masked failure detection for Python unittest/pytest, Go, and Rust
    expect(
      hasTestFailureOutput(
        "",
        "FAIL: test_order (tests.test_domain.TestDomain)\nTraceback (most recent call last):\n",
      ),
    ).toBe(true);
    expect(hasTestFailureOutput("FAIL\texample.com/app/internal/domain\t0.004s\n")).toBe(true);
    expect(
      hasTestFailureOutput(
        "thread 'domain::tests::test_bad' panicked at src/domain/entity.rs:14:9:\nassertion failed\n",
      ),
    ).toBe(true);
    expect(hasTestFailureOutput("error[E0308]: mismatched types\n")).toBe(true);

    // 4. End-to-end Go targeted test matching package path from `go test` output
    const state = recordEditedSourceFile(
      createAffectedTestSessionState(),
      "internal/domain/entity.go",
    );
    const affectedMap = new Map<string, AffectedTestsSummary>([
      [
        "internal/domain/entity.go",
        {
          editedFiles: ["internal/domain/entity.go"],
          direct: ["internal/domain/entity_test.go"],
          transitive: ["internal/app/service_test.go"],
          all: ["internal/domain/entity_test.go", "internal/app/service_test.go"],
        },
      ],
    ]);
    const goRes = evaluateAffectedTestInspection(state, {
      classification: classifyTestCommand("go test ./internal/domain/..."),
      stdout: "ok  \texample.com/app/internal/domain\t0.011s\n",
      affectedTestsByFile: affectedMap,
    });
    expect(goRes.untestedTests).toEqual(["internal/app/service_test.go"]);
    expect(goRes.hint).toContain("internal/app/service_test.go");
    expect(goRes.hint).not.toContain("internal/domain/entity_test.go");
  });

  it("auto-discovers wingbox from PATH for Python __init__.py and Rust mod.rs barrel inspections without env var", () => {
    const dir = mkdtempSync(join(tmpdir(), "wingbox-inspect-path-"));
    const binDir = join(dir, "bin");
    const prevAileron = process.env["AILERON_IDE_WINGBOX_BIN"];
    const prevCodex = process.env["CODEX_IDE_WINGBOX_BIN"];
    const prevPath = process.env["PATH"];
    try {
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(dir, ".wingbox"), { recursive: true });
      mkdirSync(join(dir, "pkg"), { recursive: true });
      mkdirSync(join(dir, "src/domain"), { recursive: true });
      writeFileSync(join(dir, ".wingbox/index.sexp"), "(code-graph :schema 2)\n", "utf8");
      writeFileSync(join(dir, "pkg/__init__.py"), "from .a import A\n", "utf8");
      writeFileSync(join(dir, "pkg/orphan.py"), "def orphan():\n    return 1\n", "utf8");
      writeFileSync(join(dir, "src/domain/mod.rs"), "pub mod a;\n", "utf8");
      writeFileSync(join(dir, "src/domain/orphan.rs"), "pub fn orphan() {}\n", "utf8");

      const fakeWingbox = join(binDir, "wingbox");
      writeFileSync(
        fakeWingbox,
        `#!/bin/sh
case "$*" in
  *pkg/orphan.py*)
    echo '{"status":"findings","findings":[{"code":"INSP001","inspection":"barrel-export","file":"pkg/orphan.py","barrel":"pkg/__init__.py","reexportedSiblings":["pkg/a.py"],"totalSiblings":2}]}'
    ;;
  *src/domain/orphan.rs*)
    echo '{"status":"findings","findings":[{"code":"INSP001","inspection":"barrel-export","file":"src/domain/orphan.rs","barrel":"src/domain/mod.rs","reexportedSiblings":["src/domain/a.rs"],"totalSiblings":2}]}'
    ;;
  *)
    echo '{"status":"clean","findings":[]}'
    ;;
esac
`,
        "utf8",
      );
      chmodSync(fakeWingbox, 0o755);

      delete process.env["AILERON_IDE_WINGBOX_BIN"];
      delete process.env["CODEX_IDE_WINGBOX_BIN"];
      process.env["PATH"] = `${binDir}:${prevPath ?? ""}`;

      const pyRes = inspectBarrelExportInWorkspace(dir, "pkg/orphan.py", { isNewFile: true });
      expect(pyRes.tag).toBe("Ok");
      if (pyRes.tag === "Ok") {
        expect(pyRes.value?.barrelFile).toBe("pkg/__init__.py");
        expect(pyRes.value?.file).toBe("pkg/orphan.py");
      }

      const rsRes = inspectBarrelExportInWorkspace(dir, "src/domain/orphan.rs", { isNewFile: true });
      expect(rsRes.tag).toBe("Ok");
      if (rsRes.tag === "Ok") {
        expect(rsRes.value?.barrelFile).toBe("src/domain/mod.rs");
        expect(rsRes.value?.file).toBe("src/domain/orphan.rs");
      }
    } finally {
      if (prevAileron === undefined) delete process.env["AILERON_IDE_WINGBOX_BIN"];
      else process.env["AILERON_IDE_WINGBOX_BIN"] = prevAileron;
      if (prevCodex === undefined) delete process.env["CODEX_IDE_WINGBOX_BIN"];
      else process.env["CODEX_IDE_WINGBOX_BIN"] = prevCodex;
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("3-Surface Tracking Inspection (wingbox surfaces / wingbox inspect --check surfaces)", () => {
  it("parses wingbox surfaces JSON with SURF001, SURF002, and SURF003 findings and formats unified hints", () => {
    const rawJson = JSON.stringify({
      status: "findings",
      workspaceRoot: "/tmp/demo",
      checkedFiles: ["web/src/api.ts", "api/routes/orders.ts", "packages/domain/src/user.ts"],
      counts: {
        services: 2,
        backendApi: 3,
        frontendApi: 4,
        dataAccess: 2,
        findings: 3,
        orphanFrontendCalls: 1,
        contractImpacts: 1,
        dataAccessLeaks: 1,
      },
      findings: [
        {
          code: "SURF001",
          inspection: "orphan-frontend-call",
          severity: "warning",
          surface: "frontend-api",
          file: "web/src/api.ts",
          line: 12,
          method: "GET",
          path: "/api/orderss",
          service: "web",
          message:
            "Frontend fetch call 'GET /api/orderss' has no matching backend route or OpenAPI endpoint",
          hint: "Closest backend routes: GET /api/orders",
          relatedRoutes: ["GET /api/orders"],
        },
        {
          code: "SURF002",
          inspection: "surface-contract-impact",
          severity: "warning",
          surface: "backend-api",
          file: "api/routes/orders.ts",
          line: 24,
          method: "POST",
          path: "/api/orders",
          service: "api",
          dependents: ["./web/src/checkout.ts", "web/src/orders.ts"],
          message:
            "Edited backend route 'POST /api/orders' in 'api/routes/orders.ts' impacts 2 frontend caller file(s): web/src/checkout.ts, web/src/orders.ts",
          hint: "Verify and update dependent frontend caller(s) for POST /api/orders: web/src/checkout.ts, web/src/orders.ts",
        },
        {
          code: "SURF003",
          inspection: "data-access-leak",
          severity: "warning",
          surface: "data-access",
          file: "packages/domain/src/user.ts",
          line: 8,
          capability: "sql",
          layer: "domain",
          service: "api",
          target: "SELECT * FROM users",
          message:
            "Data-access capability 'sql' leaks into layer 'domain' at packages/domain/src/user.ts:8 (allowed only in infra)",
          hint: "Move 'sql' data access out of layer 'domain' (allowed only in infra).",
        },
      ],
      elapsedMs: 14.2,
    });

    const parsed = parseWingboxSurfacesJson(rawJson);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    expect(parsed.value.status).toBe("findings");
    expect(parsed.value.counts.services).toBe(2);
    expect(parsed.value.counts.orphanFrontendCalls).toBe(1);
    expect(parsed.value.counts.contractImpacts).toBe(1);
    expect(parsed.value.counts.dataAccessLeaks).toBe(1);
    expect(parsed.value.findings).toHaveLength(3);

    const [f1, f2, f3] = parsed.value.findings;
    expect(f1?.code).toBe("SURF001");
    expect(f1?.relatedRoutes).toEqual(["GET /api/orders"]);
    expect(f2?.code).toBe("SURF002");
    expect(f2?.dependents).toEqual(["web/src/checkout.ts", "web/src/orders.ts"]);
    expect(f3?.code).toBe("SURF003");
    expect(f3?.capability).toBe("sql");
    expect(f3?.layer).toBe("domain");

    expect(formatSurfaceFindingHint(f1!)).toBe(
      "warning web/src/api.ts:12: SURF001 orphan-frontend-call: Frontend fetch call 'GET /api/orderss' has no matching backend route or OpenAPI endpoint; Closest backend routes: GET /api/orders",
    );
    expect(formatSurfaceFindingHint(f2!)).toContain(
      "warning api/routes/orders.ts:24: SURF002 surface-contract-impact:",
    );
    expect(formatSurfaceFindingHint(f3!)).toContain(
      "warning packages/domain/src/user.ts:8: SURF003 data-access-leak:",
    );
  });

  it("parses wingbox inspect --check surfaces JSON (filtering out INSP001) and returns Err on CLI error or bad JSON", () => {
    const mixedInspectJson = JSON.stringify({
      status: "findings",
      workspaceRoot: "/tmp/demo",
      checkedFiles: ["web/src/api.ts"],
      checks: ["barrel-export", "surfaces"],
      counts: { total: 2, barrelExport: 1, surfaces: 1 },
      elapsedMs: 9.5,
      findings: [
        {
          code: "INSP001",
          inspection: "barrel-export",
          file: "src/sinks/NoOpSink.ts",
          barrel: "src/sinks/index.ts",
          reexportedSiblings: ["src/sinks/ConsoleSink.ts"],
          totalSiblings: 2,
        },
        {
          code: "SURF001",
          inspection: "orphan-frontend-call",
          severity: "warning",
          surface: "frontend-api",
          file: "web/src/api.ts",
          line: 7,
          method: "DELETE",
          path: "/api/unknown",
          message: "Frontend fetch call 'DELETE /api/unknown' has no matching backend route",
          hint: "Define a backend route for DELETE /api/unknown or update the client endpoint.",
        },
      ],
    });

    const parsed = parseWingboxSurfacesJson(mixedInspectJson);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      expect(parsed.value.findings).toHaveLength(1);
      expect(parsed.value.findings[0]?.code).toBe("SURF001");
      expect(parsed.value.counts.orphanFrontendCalls).toBe(1);
      expect(parsed.value.counts.findings).toBe(1);
    }

    // Existing barrel parser continues to ignore SURF* entries cleanly
    const barrelOnly = parseWingboxInspectJson(mixedInspectJson, true);
    expect(barrelOnly.tag).toBe("Ok");
    if (barrelOnly.tag === "Ok") {
      expect(barrelOnly.value).toHaveLength(1);
      expect(barrelOnly.value[0]?.file).toBe("src/sinks/NoOpSink.ts");
    }

    // Error status and malformed payloads return typed Err results
    const cliErr = parseWingboxSurfacesJson(
      JSON.stringify({ status: "error", error: "workspace directory does not exist" }),
    );
    expect(cliErr.tag).toBe("Err");
    if (cliErr.tag === "Err") {
      expect(cliErr.error.kind).toBe("CliError");
    }

    const parseErr = parseWingboxSurfacesJson("not json at all");
    expect(parseErr.tag).toBe("Err");
    if (parseErr.tag === "Err") {
      expect(parseErr.error.kind).toBe("ParseError");
    }
  });

  it("builds deterministic CLI args for both surfaces and inspect --check surfaces modes and validates file extensions", () => {
    expect(
      buildWingboxSurfacesCliArgs({
        files: ["./web/src/api.ts", "db/schema.sql"],
        strict: true,
      }),
    ).toEqual([
      "surfaces",
      "--files",
      "web/src/api.ts",
      "db/schema.sql",
      "--strict",
      "--format",
      "json",
      "--no-refresh",
    ]);

    expect(
      buildWingboxSurfacesCliArgs({
        mode: "inspect",
        diffRef: "HEAD",
        noRefresh: false,
      }),
    ).toEqual(["inspect", "--check", "surfaces", "--diff", "HEAD", "--format", "json"]);

    expect(isSurfaceInspectableFile("web/src/api.ts")).toBe(true);
    expect(isSurfaceInspectableFile("db/schema.sql")).toBe(true);
    expect(isSurfaceInspectableFile("prisma/schema.prisma")).toBe(true);
    expect(isSurfaceInspectableFile("openapi.yaml")).toBe(true);
    expect(isSurfaceInspectableFile("web/src/api.test.ts")).toBe(false);
    expect(isSurfaceInspectableFile("types/global.d.ts")).toBe(false);
    expect(isSurfaceInspectableFile("README.md")).toBe(false);
  });

  it("executes queryWingboxSurfacesCli and inspectSurfacesInWorkspace across surfaces and inspect modes including --strict exit 1", () => {
    const dir = createTempDir();
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    writeTmpFile(dir, "web/src/api.ts", "fetch('/api/missing');\n");
    writeTmpFile(dir, "api/routes/orders.ts", "app.post('/api/orders', handler);\n");
    writeTmpFile(dir, "packages/domain/src/user.ts", "db.query('SELECT * FROM users');\n");

    const fakeWingbox = join(binDir, "wingbox");
    writeFileSync(
      fakeWingbox,
      `#!/bin/sh
if [ "$1" = "surfaces" ]; then
  echo '{"status":"findings","checkedFiles":["web/src/api.ts"],"counts":{"services":1,"backendApi":1,"frontendApi":1,"dataAccess":1,"findings":2,"orphanFrontendCalls":1,"contractImpacts":0,"dataAccessLeaks":1},"findings":[{"code":"SURF001","inspection":"orphan-frontend-call","severity":"warning","surface":"frontend-api","file":"web/src/api.ts","line":1,"method":"GET","path":"/api/missing","message":"Frontend fetch call has no matching backend route","hint":"Closest backend routes: POST /api/orders","relatedRoutes":["POST /api/orders"]},{"code":"SURF003","inspection":"data-access-leak","severity":"warning","surface":"data-access","file":"packages/domain/src/user.ts","line":1,"capability":"sql","layer":"domain","message":"Data-access capability sql leaks into layer domain","hint":"Move sql out of domain."}],"elapsedMs":4.2}'
  case "$*" in
    *--strict*) exit 1 ;;
    *) exit 0 ;;
  esac
elif [ "$1" = "inspect" ]; then
  echo '{"status":"findings","checkedFiles":["api/routes/orders.ts"],"checks":["surfaces"],"counts":{"total":1,"barrelExport":0,"surfaces":1},"findings":[{"code":"SURF002","inspection":"surface-contract-impact","severity":"warning","surface":"backend-api","file":"api/routes/orders.ts","line":1,"method":"POST","path":"/api/orders","dependents":["web/src/api.ts"],"message":"Edited backend route POST /api/orders impacts 1 frontend caller file(s): web/src/api.ts","hint":"Verify and update dependent frontend caller(s) for POST /api/orders: web/src/api.ts"}],"elapsedMs":3.1}'
  exit 0
fi
echo '{"status":"error","error":"unknown command"}'
exit 2
`,
      "utf8",
    );
    chmodSync(fakeWingbox, 0o755);

    // 1. Direct `wingbox surfaces --strict` returning exit code 1 with JSON stdout
    const strictRes = queryWingboxSurfacesCli(dir, {
      files: ["web/src/api.ts"],
      strict: true,
      wingboxBin: fakeWingbox,
    });
    expect(strictRes.tag).toBe("Ok");
    if (strictRes.tag === "Ok") {
      expect(strictRes.value.findings.map((f) => f.code)).toEqual(["SURF001", "SURF003"]);
    }

    // 2. `inspectSurfacesInWorkspace` via `wingbox inspect --check surfaces`
    const inspectRes = inspectSurfacesInWorkspace(dir, ["api/routes/orders.ts"], {
      mode: "inspect",
      wingboxBin: fakeWingbox,
    });
    expect(inspectRes.tag).toBe("Ok");
    if (inspectRes.tag === "Ok") {
      expect(inspectRes.value).toHaveLength(1);
      expect(inspectRes.value[0]?.code).toBe("SURF002");
      expect(inspectRes.value[0]?.dependents).toEqual(["web/src/api.ts"]);
    }

    // 3. Non-surface files return Ok([]) without invoking CLI
    expect(
      inspectSurfacesInWorkspace(dir, ["README.md"], { wingboxBin: fakeWingbox }),
    ).toEqual({ tag: "Ok", value: [] });

    // 4. Disabled CLI returns Ok([])
    expect(
      inspectSurfacesInWorkspace(dir, ["web/src/api.ts"], {
        useWingboxCli: false,
        wingboxBin: fakeWingbox,
      }),
    ).toEqual({ tag: "Ok", value: [] });
  });
});

describe("Symbol-Level Named-Barrel Export Inspection (INSP002)", () => {
  it("extracts TS/JS and Python public exported value symbols accurately", () => {
    const tsSrc = [
      "export interface InvoiceOptions { readonly currency: string; }",
      "export type InvoiceId = string;",
      "export function handleCheckout() { return 1; }",
      "export const DEFAULT_TAX = 10;",
      "export class CheckoutService {}",
      "export function _internalHelper() {}",
      "export default function main() {}",
      "const helperVal = 42;",
      "export { helperVal };",
      "export type { InvoiceId as Id };",
    ].join("\n");
    expect(extractJsTsExportedValueSymbols(tsSrc, "checkout.ts")).toEqual([
      "CheckoutService",
      "DEFAULT_TAX",
      "handleCheckout",
      "helperVal",
    ]);

    const pySrc = [
      '"""',
      "def not_a_real_func():",
      "    pass",
      '"""',
      "# def commented_out(): pass",
      "def handle_checkout():",
      "    def nested_helper():",
      "        pass",
      "    return 1",
      "",
      "async def handle_async_checkout():",
      "    return 2",
      "",
      "class InvoiceBuilder:",
      "    def method_inside_class(self):",
      "        pass",
      "",
      "def _private_helper():",
      "    return 0",
    ].join("\n");
    expect(extractPythonExportedValueSymbols(pySrc)).toEqual([
      "handle_async_checkout",
      "handle_checkout",
      "InvoiceBuilder",
    ]);
  });

  it("fires INSP002 for unexported new TS and Python symbols in named barrels and stays silent on wildcard, <80%, or called symbols", () => {
    // 1. Exact Nemotron ts_t1 scenario: existing checkout-controller.ts gains handleTimestampedCheckout
    const beforeTs = "export function handleCheckout(x: number) { return x; }\n";
    const afterTs = [
      "export function handleCheckout(x: number) { return x; }",
      "export function handleTimestampedCheckout(x: number) { return x; }",
      "export type CheckoutMetadata = { readonly ts: string };",
    ].join("\n");
    const barrelTs = 'export { handleCheckout } from "./checkout-controller.ts";\n';

    const tsRes = evaluateNamedBarrelExportInspection({
      targetFile: "packages/api/src/checkout-controller.ts",
      beforeContent: beforeTs,
      afterContent: afterTs,
      barrelFile: "packages/api/src/index.ts",
      barrelSource: barrelTs,
      otherSourceFiles: new Map<string, string>([
        ["tests/api.test.ts", 'import { handleTimestampedCheckout } from "../packages/api/src/index.ts";\n'],
      ]),
    });
    expect(tsRes.tag).toBe("Ok");
    if (tsRes.tag === "Ok") {
      expect(tsRes.value).toHaveLength(1);
      const finding = tsRes.value[0]!;
      expect(finding.code).toBe("INSP002");
      expect(finding.kind).toBe("barrel");
      expect(finding.file).toBe("packages/api/src/index.ts");
      expect(finding.barrelFile).toBe("packages/api/src/index.ts");
      expect(finding.sourceFile).toBe("packages/api/src/checkout-controller.ts");
      expect(finding.symbol).toBe("handleTimestampedCheckout");
      expect(finding.hint).toBe(
        "New exported symbol 'handleTimestampedCheckout' in packages/api/src/checkout-controller.ts is not re-exported from barrel packages/api/src/index.ts",
      );
      expect(formatNamedBarrelExportHint(finding)).toContain("warning packages/api/src/index.ts: INSP002:");
    }

    // 2. Wildcard `export *` barrel stays silent
    const wildcardRes = evaluateNamedBarrelExportInspection({
      targetFile: "packages/api/src/checkout-controller.ts",
      beforeContent: beforeTs,
      afterContent: afterTs,
      barrelFile: "packages/api/src/index.ts",
      barrelSource: 'export * from "./checkout-controller.ts";\n',
    });
    expect(wildcardRes).toEqual({ tag: "Ok", value: [] });

    // 3. Barrel re-exporting < 80% of prior exports (1 of 2 = 50%) stays silent
    const lowRatioRes = evaluateNamedBarrelExportInspection({
      targetFile: "packages/api/src/checkout-controller.ts",
      beforeContent:
        "export function handleCheckout() {}\nexport function internalHelper() {}\n",
      afterContent:
        "export function handleCheckout() {}\nexport function internalHelper() {}\nexport function newHelper() {}\n",
      barrelFile: "packages/api/src/index.ts",
      barrelSource: 'export { handleCheckout } from "./checkout-controller.ts";\n',
    });
    expect(lowRatioRes).toEqual({ tag: "Ok", value: [] });

    // 4. Symbol already called/imported in another non-test workspace source file stays silent
    const calledRes = evaluateNamedBarrelExportInspection({
      targetFile: "packages/api/src/checkout-controller.ts",
      beforeContent: beforeTs,
      afterContent: afterTs,
      barrelFile: "packages/api/src/index.ts",
      barrelSource: barrelTs,
      otherSourceFiles: new Map<string, string>([
        [
          "packages/api/src/router.ts",
          'import { handleTimestampedCheckout } from "./checkout-controller.ts";\nexport const route = handleTimestampedCheckout;\n',
        ],
      ]),
    });
    expect(calledRes).toEqual({ tag: "Ok", value: [] });

    // 5. Python module + __init__.py explicit named re-export
    const beforePy = "def create_invoice():\n    return 1\n";
    const afterPy = "def create_invoice():\n    return 1\n\ndef create_timestamped_invoice():\n    return 2\n";
    const pyRes = evaluateNamedBarrelExportInspection({
      targetFile: "billing/invoice.py",
      beforeContent: beforePy,
      afterContent: afterPy,
      barrelFile: "billing/__init__.py",
      barrelSource: "from .invoice import (\n    create_invoice,\n)\n",
    });
    expect(pyRes.tag).toBe("Ok");
    if (pyRes.tag === "Ok") {
      expect(pyRes.value).toHaveLength(1);
      expect(pyRes.value[0]?.code).toBe("INSP002");
      expect(pyRes.value[0]?.file).toBe("billing/__init__.py");
      expect(pyRes.value[0]?.sourceFile).toBe("billing/invoice.py");
      expect(pyRes.value[0]?.symbol).toBe("create_timestamped_invoice");
    }

    // 6. Python wildcard `from .invoice import *` stays silent
    const pyWildcard = evaluateNamedBarrelExportInspection({
      targetFile: "billing/invoice.py",
      beforeContent: beforePy,
      afterContent: afterPy,
      barrelFile: "billing/__init__.py",
      barrelSource: "from .invoice import *\n",
    });
    expect(pyWildcard).toEqual({ tag: "Ok", value: [] });

    // 7. Internal/test/barrel files stay silent
    expect(
      evaluateNamedBarrelExportInspection({
        targetFile: "packages/api/src/internal/helper.ts",
        beforeContent: beforeTs,
        afterContent: afterTs,
        barrelFile: "packages/api/src/internal/index.ts",
        barrelSource: 'export { handleCheckout } from "./helper.ts";\n',
      }),
    ).toEqual({ tag: "Ok", value: [] });
  });

  it("runs end-to-end inspectNewExportedSymbolsInBarrel and auto-resolves via isNamedBarrelSymbolResolvedInWorkspace", () => {
    const dir = createTempDir();
    const beforeTs = "export function handleCheckout(): number { return 1; }\n";
    const afterTs = [
      "export function handleCheckout(): number { return 1; }",
      "export function handleTimestampedCheckout(): number { return 2; }",
    ].join("\n");

    writeTmpFile(dir, "packages/api/src/checkout-controller.ts", afterTs);
    writeTmpFile(
      dir,
      "packages/api/src/index.ts",
      'export { handleCheckout } from "./checkout-controller.ts";\n',
    );
    writeTmpFile(
      dir,
      "tests/api.test.ts",
      'import { handleTimestampedCheckout } from "../packages/api/src/index.ts";\n',
    );

    const res1 = inspectNewExportedSymbolsInBarrel(
      dir,
      "packages/api/src/checkout-controller.ts",
      beforeTs,
      afterTs,
    );
    expect(res1.tag).toBe("Ok");
    if (res1.tag === "Ok") {
      expect(res1.value).toHaveLength(1);
      expect(res1.value[0]?.symbol).toBe("handleTimestampedCheckout");
    }

    expect(
      isNamedBarrelSymbolResolvedInWorkspace(
        dir,
        "packages/api/src/checkout-controller.ts",
        "packages/api/src/index.ts",
        "handleTimestampedCheckout",
      ),
    ).toEqual({ tag: "Ok", value: false });

    // Once barrel re-exports the new symbol, INSP002 auto-resolves
    writeTmpFile(
      dir,
      "packages/api/src/index.ts",
      'export { handleCheckout, handleTimestampedCheckout } from "./checkout-controller.ts";\n',
    );
    expect(
      isNamedBarrelSymbolResolvedInWorkspace(
        dir,
        "packages/api/src/checkout-controller.ts",
        "packages/api/src/index.ts",
        "handleTimestampedCheckout",
      ),
    ).toEqual({ tag: "Ok", value: true });

    // Also resolves if another non-test workspace source file imports it
    writeTmpFile(
      dir,
      "packages/api/src/index.ts",
      'export { handleCheckout } from "./checkout-controller.ts";\n',
    );
    writeTmpFile(
      dir,
      "packages/api/src/router.ts",
      'import { handleTimestampedCheckout } from "./checkout-controller.ts";\nexport const fn = handleTimestampedCheckout;\n',
    );
    expect(
      isNamedBarrelSymbolResolvedInWorkspace(
        dir,
        "packages/api/src/checkout-controller.ts",
        "packages/api/src/index.ts",
        "handleTimestampedCheckout",
      ),
    ).toEqual({ tag: "Ok", value: true });
  });
});

describe("Strict Test-Command Classification & Green-Checkpoint Validation", () => {
  it("excludes --listTests, --showConfig, --help, -h, --version, and --collect-only from classifyTestCommand", () => {
    const nonExecCommands: readonly string[] = [
      "npx jest --listTests",
      "npx jest packages/components/foo.test.tsx --listTests",
      "npm test -- --listTests",
      "yarn jest --showConfig",
      "npx jest --help",
      "pytest -h",
      "vitest --version",
      "pytest --collect-only tests/",
      "bun test --help",
    ];
    for (const cmd of nonExecCommands) {
      expect(classifyTestCommand(cmd)).toEqual({ kind: "NotTest" });
      expect(hasPositiveTestPassEvidence(cmd, 0, "PASS foo.test.ts\nTests: 1 passed, 1 total")).toBe(
        false,
      );
    }

    // Real test runs still classify accurately (including -t value containing "--help")
    expect(classifyTestCommand('npx jest -t "--help" src/cli.test.ts').kind).toBe("Targeted");
    expect(classifyTestCommand("pytest -v tests/test_a.py").kind).toBe("Targeted");
  });

  it("validates hasPositiveTestPassEvidence strictly for piped and unpiped commands", () => {
    expect(hasShellPipe("npx jest foo.test.ts")).toBe(false);
    expect(hasShellPipe('npx jest -t "foo|bar" foo.test.ts')).toBe(false);
    expect(hasShellPipe("npx jest foo.test.ts 2>&1 | head -80")).toBe(true);
    expect(hasShellPipe("npx jest foo.test.ts || true")).toBe(true);

    // 1. Piped Jest Babel crash (exitCode masked to 0 by `| head -80`) -> FALSE
    const babelCrashHead = [
      "Details:",
      "SyntaxError: /app/packages/components/TotpInput.test.tsx: Unexpected token (12:4)",
      "    at constructor (/app/node_modules/@babel/parser/lib/index.js:356:19)",
    ].join("\n");
    expect(
      hasPositiveTestPassEvidence(
        "npx jest packages/components/TotpInput.test.tsx 2>&1 | head -80",
        0,
        babelCrashHead,
      ),
    ).toBe(false);

    // 2. Piped output truncated before any pass summary -> FALSE
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts 2>&1 | head -20",
        0,
        "  console.log\n    starting suite...\n",
      ),
    ).toBe(false);

    // 3. Piped output with explicit positive pass summary and no failure markers -> TRUE
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts 2>&1 | tail -20",
        0,
        "PASS src/foo.test.ts\nTest Suites: 1 passed, 1 total\nTests:       10 passed, 10 total\n",
      ),
    ).toBe(true);
    expect(
      hasPositiveTestPassEvidence(
        "pytest tests/test_a.py | tail -5",
        0,
        "=== 3 passed in 0.12s ===",
      ),
    ).toBe(true);
    expect(
      hasPositiveTestPassEvidence(
        "bun test | tail -5",
        0,
        " 10 pass\n 0 fail\nRan 10 tests across 1 file.",
      ),
    ).toBe(true);
    expect(
      hasPositiveTestPassEvidence(
        "go test ./... | grep ok",
        0,
        "ok\texample.com/app/billing\t0.015s",
      ),
    ).toBe(true);

    // 4. Piped output with BOTH PASS and FAIL or Test Suites: failed -> FALSE
    expect(
      hasPositiveTestPassEvidence(
        "npx jest | tail -30",
        0,
        "PASS src/a.test.ts\nFAIL src/b.test.ts\nTest Suites: 1 failed, 1 passed, 2 total\n",
      ),
    ).toBe(false);

    // 5. Unpiped exitCode === 0 with 0 tests / No tests found / collected 0 items / Babel / SyntaxError -> FALSE
    expect(
      hasPositiveTestPassEvidence(
        'npx jest --testPathPattern="Totp"',
        0,
        "No tests found, exiting with code 0\n",
      ),
    ).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        "pytest -k nonexistent",
        0,
        "collected 0 items\n",
      ),
    ).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts",
        0,
        "Tests: 0 passed, 0 total\n",
      ),
    ).toBe(false);
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts",
        0,
        babelCrashHead,
      ),
    ).toBe(false);

    // 6. Unpiped exitCode === 0 with 10 passed (must NOT false-match `0 passed`!) -> TRUE
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts",
        0,
        "PASS src/foo.test.ts\nTests: 10 passed, 10 total\n",
      ),
    ).toBe(true);

    // 7. Non-zero exit code -> always FALSE
    expect(
      hasPositiveTestPassEvidence(
        "npx jest foo.test.ts",
        1,
        "PASS src/foo.test.ts\nTests: 1 passed, 1 total\n",
      ),
    ).toBe(false);
  });

  it("records passing test directory targets when piped through tail, while rejecting -t filtered and non-test paths", () => {
    expect(isRunnableTestDirectoryPath("test/voice-broadcast/")).toBe(true);
    expect(isRunnableTestDirectoryPath("test/voice-broadcast")).toBe(true);
    expect(isRunnableTestDirectoryPath("packages/web/__tests__/unit/")).toBe(true);
    expect(isRunnableTestDirectoryPath("tests/")).toBe(true);
    expect(isRunnableTestDirectoryPath("__tests__/")).toBe(true);
    expect(isRunnableTestDirectoryPath("test")).toBe(false);
    expect(isRunnableTestDirectoryPath("src/voice-broadcast/")).toBe(false);
    expect(isRunnableTestDirectoryPath("src/voice-broadcast/models/VoiceBroadcastPlayback.ts")).toBe(false);
    expect(isRunnableTestDirectoryPath("test/fixtures/")).toBe(false);
    expect(isRunnableTestDirectoryPath("test/voice-*")).toBe(false);
    expect(isRunnableTestDirectoryPath("../test/voice-broadcast")).toBe(false);

    const truncatedJestTailStdout = [
      "  ✓ renders playback controls (9 ms)",
      "Test Suites: 22 passed, 22 total",
      "Tests:       148 passed, 148 total",
      "Time:        8.12 s",
    ].join("\n");

    let state = createAffectedTestSessionState();
    state = recordEditedSourceFile(state, "src/voice-broadcast/models/VoiceBroadcastPlayback.ts");

    const affectedByFile = new Map<string, AffectedTestsSummary>([
      [
        "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
        {
          editedFiles: ["src/voice-broadcast/models/VoiceBroadcastPlayback.ts"],
          direct: [
            "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
            "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
          ],
          transitive: ["test/audio/Playback-test.ts"],
          all: [
            "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
            "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
            "test/audio/Playback-test.ts",
          ],
        },
      ],
    ]);

    // 1. Passing directory-targeted Jest run piped through `| tail -40` (individual PASS lines truncated)
    const dirCmd = classifyTestCommand("npx jest test/voice-broadcast/ | tail -40");
    expect(dirCmd.kind).toBe("Targeted");
    if (dirCmd.kind !== "Targeted") return;

    const dirRec = recordPassedTestsFromRun(state, dirCmd, truncatedJestTailStdout);
    expect(dirRec.passedTests).toEqual(["test/voice-broadcast"]);
    expect(dirRec.nextState.testedFilesEpoch.get("test/voice-broadcast")).toBe(state.editEpoch);

    // Reconciling OpenProblems clears tests inside `test/voice-broadcast/` but keeps unrelated tests open
    let openProblems = createOpenProblemsState();
    openProblems = reconcileAffectedTestProblems(openProblems, {
      untestedTests: [
        "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
        "test/audio/Playback-test.ts",
      ],
    });
    openProblems = reconcileAffectedTestProblems(openProblems, {
      passedTests: dirRec.passedTests,
    });
    expect(listOpenProblems(openProblems).map((p) => p.file)).toEqual([
      "test/audio/Playback-test.ts",
    ]);

    const dirEval = evaluateAffectedTestInspection(state, {
      classification: dirCmd,
      stdout: truncatedJestTailStdout,
      affectedTestsByFile: affectedByFile,
    });
    expect(dirEval.untestedTests).toEqual(["test/audio/Playback-test.ts"]);

    // 2. Same directory run WITH `-t` name filter MUST NOT clear whole directory or other tests in it
    const filteredCmd = classifyTestCommand(
      'npx jest test/voice-broadcast/ -t "starts playback" | tail -40',
    );
    expect(filteredCmd.kind).toBe("Targeted");
    if (filteredCmd.kind !== "Targeted") return;
    expect(filteredCmd.hasNameFilter).toBe(true);

    const filteredRec = recordPassedTestsFromRun(state, filteredCmd, truncatedJestTailStdout);
    expect(filteredRec.passedTests).toEqual([]);
    expect(filteredRec.nextState.testedFilesEpoch.has("test/voice-broadcast")).toBe(false);

    let filteredProblems = createOpenProblemsState();
    filteredProblems = reconcileAffectedTestProblems(filteredProblems, {
      untestedTests: [
        "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
        "test/audio/Playback-test.ts",
      ],
    });
    filteredProblems = reconcileAffectedTestProblems(filteredProblems, {
      passedTests: filteredRec.passedTests,
    });
    expect(listOpenProblems(filteredProblems).map((p) => p.file)).toEqual([
      "test/audio/Playback-test.ts",
      "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
    ]);

    const filteredEval = evaluateAffectedTestInspection(state, {
      classification: filteredCmd,
      stdout: truncatedJestTailStdout,
      affectedTestsByFile: affectedByFile,
    });
    expect(filteredEval.untestedTests).toContain(
      "test/voice-broadcast/components/VoiceBroadcastBody-test.tsx",
    );
    expect(filteredEval.untestedTests).toContain(
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
    );

    // 3. Non-test directory target MUST NOT be recorded as a passed directory prefix
    const nonTestCmd = classifyTestCommand("npx jest src/voice-broadcast/ | tail -40");
    expect(nonTestCmd.kind).toBe("Targeted");
    if (nonTestCmd.kind !== "Targeted") return;
    const nonTestRec = recordPassedTestsFromRun(state, nonTestCmd, truncatedJestTailStdout);
    expect(nonTestRec.passedTests).toEqual([]);

    // 4. Chained `cd` directory prefix resolves relative to workspace root
    const cwdCmd = classifyTestCommand("cd packages/web && npx jest test/voice-broadcast/ | tail -40");
    expect(cwdCmd.kind).toBe("Targeted");
    if (cwdCmd.kind !== "Targeted") return;
    const cwdRec = recordPassedTestsFromRun(state, cwdCmd, truncatedJestTailStdout);
    expect(cwdRec.passedTests).toEqual(["packages/web/test/voice-broadcast"]);
  });
});
