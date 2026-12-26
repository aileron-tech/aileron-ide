import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDaemonRequestLine } from "../src/protocol.ts";
import { isOk } from "../src/result.ts";
import {
  detectJestSubpackageConfigHint,
  detectSubpackageTestRunnerHint,
  extractCompactTestFailures,
  extractMissingPaths,
  extractMonorepoJestSubpackageCandidates,
  extractNotFoundCommand,
  extractSubpackageRunnerCandidates,
  extractUnknownScript,
  findClosestPaths,
  inspectSubpackageTestRunner,
  matchRelatedTestsForModifiedFiles,
  PackageRunnerIndex,
  ShellIdeEngine,
} from "../src/shell-ide.ts";

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "shell-ide-test-"));
  mkdirSync(join(dir, "src/voice-broadcast/models"), { recursive: true });
  mkdirSync(join(dir, "test/voice-broadcast/models"), { recursive: true });
  mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "demo-repo",
      scripts: {
        test: "jest",
        "lint:types": "tsc --noEmit",
        "lint:js": "eslint .",
        build: "webpack",
      },
    }),
  );
  writeFileSync(join(dir, "yarn.lock"), "");
  writeFileSync(join(dir, "node_modules/.bin/jest"), "#!/bin/sh\n");
  writeFileSync(join(dir, "node_modules/.bin/prettier"), "#!/bin/sh\n");
  writeFileSync(
    join(dir, "src/voice-broadcast/models/VoiceBroadcastRecording.ts"),
    "export const x = 1;\n",
  );
  writeFileSync(
    join(dir, "test/voice-broadcast/models/VoiceBroadcastRecording-test.ts"),
    "test('ok', () => {});\n",
  );

  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["add", "package.json", "src", "test"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("shell-ide pure parsers", () => {
  test("extractMissingPaths catches ENOENT and shell file errors", () => {
    const out = [
      "cat: test/voice-broadcast/VoiceBroadcastRecording-test.ts: No such file or directory",
      "ENOENT: no such file or directory, open '/app/src/voice-broadcast/Recording.ts'",
    ].join("\n");
    const paths = extractMissingPaths(out);
    expect(paths).toContain("test/voice-broadcast/VoiceBroadcastRecording-test.ts");
    expect(paths).toContain("src/voice-broadcast/Recording.ts");
  });

  test("findClosestPaths ranks exact basename and suffix matches first", () => {
    const candidates = [
      "src/utils/foo.ts",
      "src/voice-broadcast/models/VoiceBroadcastRecording.ts",
      "test/voice-broadcast/models/VoiceBroadcastRecording-test.ts",
    ];
    const matches = findClosestPaths("test/voice-broadcast/VoiceBroadcastRecording-test.ts", candidates, 3);
    expect(matches[0]).toBe("test/voice-broadcast/models/VoiceBroadcastRecording-test.ts");
  });

  test("extractUnknownScript and extractNotFoundCommand parse yarn/npm/bash errors", () => {
    expect(extractUnknownScript('error Command "test:unit" not found.')).toBe("test:unit");
    expect(extractUnknownScript('Missing script: "typecheck"')).toBe("typecheck");
    expect(extractNotFoundCommand("bash: line 1: jest: command not found")).toBe("jest");
  });

  test("matchRelatedTestsForModifiedFiles maps source to matching test file", () => {
    const tests = [
      "test/other/Foo-test.ts",
      "test/voice-broadcast/models/VoiceBroadcastRecording-test.ts",
    ];
    const matched = matchRelatedTestsForModifiedFiles(
      ["src/voice-broadcast/models/VoiceBroadcastRecording.ts"],
      tests,
    );
    expect(matched[0]).toBe("test/voice-broadcast/models/VoiceBroadcastRecording-test.ts");
  });

  test("extractCompactTestFailures summarizes verbose jest failures", () => {
    const verbose = [
      ...Array.from({ length: 22 }, (_, i) => `noise line ${i}`),
      "FAIL test/voice-broadcast/models/VoiceBroadcastRecording-test.ts",
      "  ● VoiceBroadcastRecording › emits chunk sequence",
      "    Expected: 2",
      "    Received: 1",
      "      at Object.<anonymous> (test/voice-broadcast/models/VoiceBroadcastRecording-test.ts:42:15)",
    ].join("\n");
    const digest = extractCompactTestFailures(verbose, 10);
    expect(digest.some((l) => l.includes("FAIL test/voice-broadcast"))).toBe(true);
    expect(digest.some((l) => l.includes("Expected: 2"))).toBe(true);
  });

  test("extractCompactTestFailures summarizes Python pytest/unittest, Go, and Rust test failures", () => {
    const pad = Array.from({ length: 20 }, (_, i) => `log line ${i}`);

    const pytestOut = [
      ...pad,
      "Traceback (most recent call last):",
      '  File "tests/test_domain.py", line 18, in test_total',
      "E   assert compute_total() == 42",
      "AssertionError: expected 42",
      "FAILED tests/test_domain.py::test_total - AssertionError: expected 42",
    ].join("\n");
    const pyDigest = extractCompactTestFailures(pytestOut, 10);
    expect(pyDigest.some((l) => l.includes("Traceback (most recent call last):"))).toBe(true);
    expect(pyDigest.some((l) => l.includes("FAILED tests/test_domain.py::test_total"))).toBe(true);
    expect(pyDigest.some((l) => l.includes('File "tests/test_domain.py", line 18'))).toBe(true);

    const goOut = [
      ...pad,
      "--- FAIL: TestComputeTotal (0.00s)",
      "    entity_test.go:24: got 41, want 42",
      "FAIL\texample.com/app/internal/domain\t0.005s",
    ].join("\n");
    const goDigest = extractCompactTestFailures(goOut, 10);
    expect(goDigest.some((l) => l.includes("--- FAIL: TestComputeTotal"))).toBe(true);
    expect(goDigest.some((l) => l.includes("entity_test.go:24:"))).toBe(true);

    const rustOut = [
      ...pad,
      "test domain::tests::test_total ... FAILED",
      "thread 'domain::tests::test_total' panicked at src/domain/entity.rs:31:9:",
      "assertion `left == right` failed",
      "test result: FAILED. 0 passed; 1 failed; 0 ignored",
    ].join("\n");
    const rsDigest = extractCompactTestFailures(rustOut, 10);
    expect(rsDigest.some((l) => l.includes("test domain::tests::test_total ... FAILED"))).toBe(true);
    expect(rsDigest.some((l) => l.includes("panicked at src/domain/entity.rs:31:9"))).toBe(true);
    expect(rsDigest.some((l) => l.includes("test result: FAILED"))).toBe(true);
  });

  test("never fires compact failure digest on passing Jest suites with ● Console noise, and strips ● Console on real failures", () => {
    const passingWithConsole = [
      "PASS test/components/Dialog-test.tsx",
      "  ● Console",
      "    console.error",
      "      Warning: ReactDOM.render is deprecated",
      "      at printWarning (node_modules/react-dom/cjs/react-dom.development.js:86:30)",
      "      at error (node_modules/react-dom/cjs/react-dom.development.js:60:7)",
      ...Array.from({ length: 20 }, (_, i) => `      at Logger.log (src/logger.ts:${i + 1}:5)`),
      "Test Suites: 1 passed, 1 total",
      "Tests:       5 passed, 5 total",
    ].join("\n");
    expect(extractCompactTestFailures(passingWithConsole, 10)).toEqual([]);

    const failingWithConsole = [
      "FAIL test/components/Dialog-test.tsx",
      "  ● Console",
      "    console.error",
      "      Warning: ReactDOM noise",
      ...Array.from({ length: 15 }, (_, i) => `      at printWarning (node_modules/react-dom/dev.js:${i + 1}:1)`),
      "  ● Dialog > renders error state",
      "    Expected: true",
      "    Received: false",
      "      at Object.<anonymous> (test/components/Dialog-test.tsx:42:18)",
      "Test Suites: 1 failed, 1 total",
    ].join("\n");
    const digest = extractCompactTestFailures(failingWithConsole, 10);
    expect(digest.some((l) => l.includes("● Console"))).toBe(false);
    expect(digest.some((l) => l.includes("printWarning"))).toBe(false);
    expect(digest.some((l) => l.includes("● Dialog > renders error state"))).toBe(true);
    expect(digest.some((l) => l.includes("Expected: true"))).toBe(true);

    // Ignored temp/hidden missing paths
    expect(
      extractMissingPaths(
        "ENOENT: no such file or directory, open '.synthetics/run-123/out.json'\nENOENT: no such file or directory, open '/tmp/foo.txt'\n",
      ),
    ).toEqual([]);
  });
});

describe("ShellIdeEngine end-to-end", () => {
  test("silent on exitCode 0 and returns fast path/script/bin autocomplete on errors", () => {
    const repo = makeTempRepo();
    try {
      const engine = new ShellIdeEngine();

      // Silent on clean exit 0
      const clean = engine.analyzeAfterShell(repo, {
        command: "ls",
        exitCode: 0,
        stdout: "package.json",
        stderr: "",
      });
      expect(isOk(clean)).toBe(true);
      if (isOk(clean)) {
        expect(clean.value.hints.length).toBe(0);
        expect(clean.value.formatted).toBe("");
      }

      // Path autocomplete on ENOENT
      const badPath = engine.analyzeAfterShell(repo, {
        command: "cat test/VoiceBroadcastRecording-test.ts",
        exitCode: 1,
        stdout: "",
        stderr: "cat: test/VoiceBroadcastRecording-test.ts: No such file or directory",
      });
      expect(isOk(badPath)).toBe(true);
      if (isOk(badPath)) {
        expect(badPath.value.hints[0]?.kind).toBe("path_autocomplete");
        expect(badPath.value.hints[0]?.suggestions).toContain(
          "test/voice-broadcast/models/VoiceBroadcastRecording-test.ts",
        );
        expect(badPath.value.formatted).toContain("shell:");
      }

      // Script autocomplete on yarn unknown command
      const badScript = engine.analyzeAfterShell(repo, {
        command: "yarn test:unit",
        exitCode: 1,
        stdout: "",
        stderr: 'error Command "test:unit" not found.',
      });
      expect(isOk(badScript)).toBe(true);
      if (isOk(badScript)) {
        expect(badScript.value.hints[0]?.kind).toBe("script_autocomplete");
        expect(badScript.value.hints[0]?.suggestions.some((s) => s.startsWith("test:"))).toBe(true);
      }

      // Command not found -> local .bin
      const badBin = engine.analyzeAfterShell(repo, {
        command: "jest",
        exitCode: 127,
        stdout: "",
        stderr: "bash: jest: command not found",
      });
      expect(isOk(badBin)).toBe(true);
      if (isOk(badBin)) {
        expect(badBin.value.hints[0]?.kind).toBe("command_autocomplete");
        expect(badBin.value.hints[0]?.suggestions).toContain("./node_modules/.bin/jest");
      }

      // Protocol parsing
      const parsed = parseDaemonRequestLine(
        JSON.stringify({
          id: "req-1",
          method: "shell_after",
          params: { command: "jest", exitCode: 127, stdout: "", stderr: "bash: jest: command not found" },
        }),
      );
      expect(isOk(parsed)).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("emits 1-line shell: hint for monorepo Jest Babel/SyntaxError failures when subpackage jest.config.* exists", () => {
    const repo = makeTempRepo();
    try {
      mkdirSync(join(repo, "packages/components/containers/contacts"), { recursive: true });
      mkdirSync(join(repo, "applications/mail/src"), { recursive: true });
      writeFileSync(join(repo, "packages/components/jest.config.js"), "module.exports = {};\n");
      writeFileSync(join(repo, "applications/mail/jest.config.ts"), "export default {};\n");

      const babelCrash = [
        "FAIL packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
        "  ● Test suite failed to run",
        "    Jest encountered an unexpected token",
        "    SyntaxError: /app/packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx: Unexpected token (18:10)",
        "      at constructor (/app/node_modules/@babel/parser/lib/index.js:356:19)",
      ].join("\n");

      // 1. Pure candidate extraction
      const cands = extractMonorepoJestSubpackageCandidates(
        "npx jest packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
        babelCrash,
      );
      expect(cands[0]).toEqual({
        subpackageDir: "packages/components",
        relativeTarget: "containers/contacts/ContactEmailSettingsModal.test.tsx",
      });

      // 2. Direct disk detector for packages/<pkg> and applications/<app>
      const detected = detectJestSubpackageConfigHint(
        repo,
        "npx jest packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
        babelCrash,
      );
      expect(detected).not.toBeNull();
      expect(detected?.configPath).toBe("packages/components/jest.config.js");
      expect(detected?.hint.suggestions[0]).toBe(
        "cd packages/components && npx jest containers/contacts/ContactEmailSettingsModal.test.tsx",
      );
      expect(detected?.hint.suggestions[1]).toBe(
        "npx jest --config packages/components/jest.config.js packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
      );

      const appDetected = detectJestSubpackageConfigHint(
        repo,
        "yarn jest applications/mail/src/App.test.tsx",
        "SyntaxError: Unexpected token at @babel/parser",
      );
      expect(appDetected?.configPath).toBe("applications/mail/jest.config.ts");

      // 3. End-to-end ShellIdeEngine emits concise 1-line shell: hint on both exitCode 1 and pipe-masked exitCode 0
      const engine = new ShellIdeEngine();
      const nonZeroRes = engine.analyzeAfterShell(repo, {
        command: "npx jest packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
        exitCode: 1,
        stdout: "",
        stderr: babelCrash,
      });
      expect(isOk(nonZeroRes)).toBe(true);
      if (isOk(nonZeroRes)) {
        expect(nonZeroRes.value.hints[0]?.kind).toBe("jest_subpackage_config");
        const firstLine = nonZeroRes.value.formatted.split("\n")[0] ?? "";
        expect(firstLine).toContain("shell:");
        expect(firstLine).toContain("cd packages/components && npx jest");
        expect(firstLine).toContain("--config packages/components/jest.config.js");
      }

      const pipedZeroRes = engine.analyzeAfterShell(repo, {
        command:
          "npx jest packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx 2>&1 | head -80",
        exitCode: 0,
        stdout: babelCrash,
        stderr: "",
      });
      expect(isOk(pipedZeroRes)).toBe(true);
      if (isOk(pipedZeroRes)) {
        expect(pipedZeroRes.value.hints).toHaveLength(1);
        expect(pipedZeroRes.value.hints[0]?.kind).toBe("jest_subpackage_config");
        expect(pipedZeroRes.value.formatted).toContain("shell:");
      }

      // 4. Stays silent when already cd'd into subpackage, already passing --config, or no jest.config.* exists
      expect(
        detectJestSubpackageConfigHint(
          repo,
          "cd packages/components && npx jest containers/contacts/ContactEmailSettingsModal.test.tsx",
          babelCrash,
        ),
      ).toBeNull();
      expect(
        detectJestSubpackageConfigHint(
          repo,
          "npx jest --config packages/components/jest.config.js packages/components/containers/contacts/ContactEmailSettingsModal.test.tsx",
          babelCrash,
        ),
      ).toBeNull();
      expect(
        detectJestSubpackageConfigHint(
          repo,
          "npx jest packages/no-config-pkg/foo.test.ts",
          "SyntaxError: Unexpected token at @babel/parser",
        ),
      ).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("PackageRunnerIndex caches polyglot manifests (package.json, vitest, pytest, cargo, go) and catches zero-test / parse / mismatch failures", () => {
    const repo = makeTempRepo();
    try {
      // packages/shared: package.json with scripts.test (NO jest.config.*)
      mkdirSync(join(repo, "packages/shared/test"), { recursive: true });
      writeFileSync(
        join(repo, "packages/shared/package.json"),
        JSON.stringify({
          name: "@org/shared",
          scripts: { test: "jest --config ./custom.jest.js" },
        }),
      );

      // packages/testing: package.json with scripts["test:ci"] only
      mkdirSync(join(repo, "packages/testing/lib"), { recursive: true });
      writeFileSync(
        join(repo, "packages/testing/package.json"),
        JSON.stringify({
          name: "@org/testing",
          scripts: { "test:ci": "jest --runInBand" },
        }),
      );

      // libs/inline-jest: package.json with inline "jest" config only
      mkdirSync(join(repo, "libs/inline-jest/src"), { recursive: true });
      writeFileSync(
        join(repo, "libs/inline-jest/package.json"),
        JSON.stringify({
          name: "@org/inline-jest",
          jest: { testEnvironment: "jsdom" },
        }),
      );

      // apps/web: vitest.config.ts
      mkdirSync(join(repo, "apps/web/src"), { recursive: true });
      writeFileSync(join(repo, "apps/web/vitest.config.ts"), "export default {};\n");

      // services/billing: pyproject.toml
      mkdirSync(join(repo, "services/billing/tests"), { recursive: true });
      writeFileSync(join(repo, "services/billing/pyproject.toml"), "[tool.pytest.ini_options]\n");

      // crates/core: Cargo.toml
      mkdirSync(join(repo, "crates/core/src"), { recursive: true });
      writeFileSync(join(repo, "crates/core/Cargo.toml"), '[package]\nname = "core"\n');

      // services/auth: go.mod
      mkdirSync(join(repo, "services/auth/internal"), { recursive: true });
      writeFileSync(join(repo, "services/auth/go.mod"), "module example.com/auth\n");

      // 1. Direct manifest inspection across all ecosystems
      expect(inspectSubpackageTestRunner(repo, "packages/shared")?.runnerKind).toBe(
        "package_script",
      );
      expect(inspectSubpackageTestRunner(repo, "packages/shared")?.baseCommand).toBe("yarn test");
      expect(inspectSubpackageTestRunner(repo, "packages/testing")?.baseCommand).toBe(
        "yarn test:ci",
      );
      expect(inspectSubpackageTestRunner(repo, "libs/inline-jest")?.runnerKind).toBe("jest");
      expect(inspectSubpackageTestRunner(repo, "apps/web")?.runnerKind).toBe("vitest");
      expect(inspectSubpackageTestRunner(repo, "services/billing")?.runnerKind).toBe("pytest");
      expect(inspectSubpackageTestRunner(repo, "crates/core")?.runnerKind).toBe("cargo");
      expect(inspectSubpackageTestRunner(repo, "services/auth")?.runnerKind).toBe("go");

      // 2. PackageRunnerIndex caches manifest reads per subpackage
      const runnerIdx = new PackageRunnerIndex(repo);
      expect(runnerIdx.get("packages/shared")?.manifestPath).toBe("packages/shared/package.json");
      expect(runnerIdx.get("packages/shared")?.manifestPath).toBe("packages/shared/package.json");
      expect(runnerIdx.getManifestReadCount()).toBe(1);
      expect(runnerIdx.getCachedSize()).toBe(1);
      runnerIdx.clear();
      expect(runnerIdx.getCachedSize()).toBe(0);
      expect(runnerIdx.getManifestReadCount()).toBe(0);

      // 3. Candidate extraction for parse_failure, zero_tests, and module_or_config_mismatch
      const zeroCands = extractSubpackageRunnerCandidates(
        "npx jest packages/testing/lib/mockApi.test.ts",
        "No tests found, exiting with code 1\n",
      );
      expect(zeroCands).toEqual([
        {
          subpackageDir: "packages/testing",
          relativeTarget: "lib/mockApi.test.ts",
          reason: "zero_tests",
        },
      ]);

      const mismatchCands = extractSubpackageRunnerCandidates(
        "pytest services/billing/tests/test_tax.py",
        "ModuleNotFoundError: No module named 'billing'\n",
      );
      expect(mismatchCands[0]?.reason).toBe("module_or_config_mismatch");
      expect(mismatchCands[0]?.subpackageDir).toBe("services/billing");

      // 4. Direct hint detection across packages/shared, packages/testing, apps/web, services/billing, crates/core, services/auth
      const sharedHint = detectSubpackageTestRunnerHint(
        repo,
        "npx jest packages/shared/test/backoff.spec.ts",
        "Jest encountered an unexpected token\nSyntaxError: Unexpected token at @babel/parser\n",
        runnerIdx,
      );
      expect(sharedHint).not.toBeNull();
      expect(sharedHint?.manifestPath).toBe("packages/shared/package.json");
      expect(sharedHint?.hint.suggestions[0]).toBe(
        "cd packages/shared && yarn test test/backoff.spec.ts",
      );

      const testingHint = detectSubpackageTestRunnerHint(
        repo,
        "npx jest packages/testing/lib/mockApi.test.ts",
        "No tests found, exiting with code 0\n",
        runnerIdx,
      );
      expect(testingHint?.reason).toBe("zero_tests");
      expect(testingHint?.hint.suggestions[0]).toBe(
        "cd packages/testing && yarn test:ci lib/mockApi.test.ts",
      );

      const pyHint = detectSubpackageTestRunnerHint(
        repo,
        "pytest services/billing/tests/test_tax.py",
        "collected 0 items\nno tests ran in 0.01s\n",
        runnerIdx,
      );
      expect(pyHint?.hint.suggestions[0]).toBe("cd services/billing && pytest tests/test_tax.py");

      const rustHint = detectSubpackageTestRunnerHint(
        repo,
        "cargo test crates/core/src/lib.rs",
        "test result: ok. 0 passed; 0 failed; 0 ignored\n",
        runnerIdx,
      );
      expect(rustHint?.hint.suggestions[0]).toBe("cd crates/core && cargo test");

      const goHint = detectSubpackageTestRunnerHint(
        repo,
        "go test services/auth/internal/token_test.go",
        "?   example.com/auth/internal [no test files]\n",
        runnerIdx,
      );
      expect(goHint?.hint.suggestions[0]).toBe("cd services/auth && go test ./internal/...");

      const vitestHint = detectSubpackageTestRunnerHint(
        repo,
        "npx vitest run apps/web/src/App.test.tsx",
        "No test files found, exiting with code 1\n",
        runnerIdx,
      );
      expect(vitestHint?.hint.suggestions[0]).toBe("cd apps/web && npx vitest run src/App.test.tsx");

      // 5. ShellIdeEngine caches PackageRunnerIndex across repeated analyzeAfterShell calls
      const engine = new ShellIdeEngine();
      const firstRun = engine.analyzeAfterShell(repo, {
        command: "npx jest packages/testing/lib/mockApi.test.ts",
        exitCode: 0,
        stdout: "No tests found, exiting with code 0\n",
        stderr: "",
      });
      const secondRun = engine.analyzeAfterShell(repo, {
        command: "npx jest packages/testing/lib/mockApi.test.ts",
        exitCode: 1,
        stdout: "No tests found, exiting with code 1\n",
        stderr: "",
      });
      expect(isOk(firstRun) && firstRun.value.formatted.includes("cd packages/testing")).toBe(true);
      expect(isOk(secondRun) && secondRun.value.formatted.includes("cd packages/testing")).toBe(
        true,
      );
      expect(engine.getPackageRunnerIndex(repo).getManifestReadCount()).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
