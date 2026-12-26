import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPolyglotCoverageCommand,
  computeDiffCoverageGaps,
  detectPreExistingTestTampering,
  detectShadowedSymbols,
  extractExportedSymbolNames,
  findNewestWingboxCoverageArtifact,
  formatDiffCoverageHint,
  formatHeadTestTamperHint,
  formatSymbolShadowingHint,
  parseCoverageArtifact,
  parseGitDiffAddedLines,
  relocateUntrackedRootCoverageToWingbox,
  runLiveHeadTestOracle,
  WINGBOX_COVERAGE_REL_DIR,
} from "../src/index.ts";

describe("RCOV001 polyglot diff-coverage", () => {
  test("parses all 5 polyglot formats (LCOV, Istanbul JSON, Python JSON, Go cover, Cobertura XML)", () => {
    const lcov = [
      "SF:src/search/RoomSearchView.tsx",
      "DA:10,2",
      "DA:11,0",
      "DA:12,0",
      "BRDA:10,0,0,2",
      "BRDA:10,0,1,0",
      "end_of_record",
    ].join("\n");
    const lcovRes = parseCoverageArtifact(lcov);
    expect(lcovRes.tag).toBe("Ok");
    if (lcovRes.tag === "Ok") {
      expect(lcovRes.value.format).toBe("lcov");
      const rec = lcovRes.value.files.get("src/search/RoomSearchView.tsx");
      expect(rec?.coveredLines.has(10)).toBe(true);
      expect(rec?.uncoveredLines.has(11)).toBe(true);
      expect(rec?.uncoveredBranchLines.has(10)).toBe(true);
    }

    const istanbul = JSON.stringify({
      "/repo/src/search/RoomSearchView.tsx": {
        path: "/repo/src/search/RoomSearchView.tsx",
        statementMap: {
          "0": { start: { line: 10 }, end: { line: 10 } },
          "1": { start: { line: 11 }, end: { line: 13 } },
        },
        s: { "0": 1, "1": 0 },
        branchMap: { "0": { line: 10 } },
        b: { "0": [1, 0] },
      },
    });
    const istRes = parseCoverageArtifact(istanbul, "/repo");
    expect(istRes.tag).toBe("Ok");
    if (istRes.tag === "Ok") {
      expect(istRes.value.format).toBe("istanbul-json");
      const rec = istRes.value.files.get("src/search/RoomSearchView.tsx");
      expect(rec?.coveredLines.has(10)).toBe(true);
      expect(rec?.uncoveredLines.has(12)).toBe(true);
      expect(rec?.uncoveredBranchLines.has(10)).toBe(true);
    }

    const pyJson = JSON.stringify({
      files: {
        "app/merger.py": {
          executed_lines: [5, 6],
          missing_lines: [7, 8],
          missing_branches: [[6, 7]],
        },
      },
    });
    const pyRes = parseCoverageArtifact(pyJson);
    expect(pyRes.tag).toBe("Ok");
    if (pyRes.tag === "Ok") {
      expect(pyRes.value.format).toBe("python-json");
      expect(pyRes.value.files.get("app/merger.py")?.uncoveredLines.has(8)).toBe(true);
      expect(pyRes.value.files.get("app/merger.py")?.uncoveredBranchLines.has(6)).toBe(true);
    }

    const goCover = [
      "mode: set",
      "github.com/org/repo/pkg/search/merge.go:20.1,22.5 2 1",
      "github.com/org/repo/pkg/search/merge.go:23.1,25.2 2 0",
    ].join("\n");
    const goRes = parseCoverageArtifact(goCover);
    expect(goRes.tag).toBe("Ok");
    if (goRes.tag === "Ok") {
      expect(goRes.value.format).toBe("go-cover");
      const diff = new Map<string, ReadonlySet<number>>([
        ["pkg/search/merge.go", new Set<number>([20, 21, 23, 24, 25])],
      ]);
      const gaps = computeDiffCoverageGaps(diff, goRes.value);
      expect(gaps.length).toBe(1);
      expect(gaps[0]?.diffCoveragePct).toBe(40);
      expect(gaps[0]?.uncoveredRanges).toEqual([{ start: 23, end: 25 }]);
    }

    const cobertura = `<?xml version="1.0"?>
<coverage>
  <packages><package><classes>
    <class filename="src/Service.cs"><lines>
      <line number="40" hits="3" condition-coverage="50% (1/2)"/>
      <line number="41" hits="0"/>
    </lines></class>
  </classes></package></packages>
</coverage>`;
    const cobRes = parseCoverageArtifact(cobertura);
    expect(cobRes.tag).toBe("Ok");
    if (cobRes.tag === "Ok") {
      expect(cobRes.value.format).toBe("cobertura-xml");
      expect(cobRes.value.files.get("src/Service.cs")?.uncoveredLines.has(41)).toBe(true);
      expect(cobRes.value.files.get("src/Service.cs")?.uncoveredBranchLines.has(40)).toBe(true);
    }
  });

  test("ecfd1736 replay: flags unexecuted merge branch in RoomSearchView.tsx diff", () => {
    const unifiedDiff = [
      "diff --git a/src/components/structures/RoomSearchView.tsx b/src/components/structures/RoomSearchView.tsx",
      "--- a/src/components/structures/RoomSearchView.tsx",
      "+++ b/src/components/structures/RoomSearchView.tsx",
      "@@ -180,0 +181,10 @@",
      "+if (currentGroup && overlapIdx >= 0) {",
      "+  mergeTimeline(currentGroup, timeline);",
      "+}",
    ].join("\n");
    const diffLines = parseGitDiffAddedLines(unifiedDiff);
    const lcov = [
      "SF:src/components/structures/RoomSearchView.tsx",
      "DA:181,3",
      "DA:182,3",
      "DA:183,0",
      "DA:184,0",
      "DA:185,0",
      "BRDA:182,0,0,0",
      "BRDA:182,0,1,3",
      "end_of_record",
    ].join("\n");
    const report = parseCoverageArtifact(lcov);
    expect(report.tag).toBe("Ok");
    if (report.tag === "Ok") {
      const gaps = computeDiffCoverageGaps(diffLines, report.value);
      expect(gaps.length).toBe(1);
      expect(gaps[0]?.diffCoveragePct).toBe(40);
      expect(gaps[0]?.uncoveredRanges).toEqual([{ start: 183, end: 185 }]);
      const hint = formatDiffCoverageHint(gaps);
      expect(hint).toContain("RCOV001");
      expect(hint).toContain("L183-185");
      expect(hint).toContain("L182");
    }
  });

  test("buildPolyglotCoverageCommand rewrites Jest/Vitest/Bun/Pytest/Go/Dotnet/Cargo cleanly", () => {
    const jestPlan = buildPolyglotCoverageCommand(
      "cd packages/components && npx jest --no-coverage containers/contacts/ContactEmailSettingsModal.test.tsx",
      ["packages/components/containers/contacts/ContactEmailSettingsModal.tsx"],
      "/tmp/cov",
    );
    expect(jestPlan?.runner).toBe("jest");
    expect(jestPlan?.command).not.toContain("--no-coverage");
    expect(jestPlan?.command).toContain(
      "--collectCoverageFrom='containers/contacts/ContactEmailSettingsModal.tsx'",
    );

    expect(buildPolyglotCoverageCommand("bun test foo.test.ts", ["src/foo.ts"], "/tmp/cov")?.runner).toBe("bun");
    expect(buildPolyglotCoverageCommand("pytest tests/test_a.py", ["src/a.py"], "/tmp/cov")?.runner).toBe("pytest");
    expect(buildPolyglotCoverageCommand("go test ./pkg/...", ["pkg/a.go"], "/tmp/cov")?.runner).toBe("go");
    expect(buildPolyglotCoverageCommand("dotnet test", ["src/A.cs"], "/tmp/cov")?.runner).toBe("dotnet");
    expect(buildPolyglotCoverageCommand("cargo llvm-cov test", ["src/lib.rs"], "/tmp/cov")?.runner).toBe("cargo");

    // Piped/redirected/compound commands from real agent traces (`ecfd1736`) must strip `2>&1 | tail -20`
    const pipedPlan = buildPolyglotCoverageCommand(
      "cd /app && yarn jest test/components/structures/RoomSearchView-test.tsx 2>&1 | tail -20 && npx tsc --noEmit",
      ["src/components/structures/RoomSearchView.tsx"],
      "/tmp/cov",
    );
    expect(pipedPlan?.runner).toBe("jest");
    expect(pipedPlan?.command).toBe(
      "cd /app && yarn jest test/components/structures/RoomSearchView-test.tsx --coverage --coverageDirectory='/tmp/cov' --coverageReporters=json --collectCoverageFrom='src/components/structures/RoomSearchView.tsx'",
    );

    // Absolute monorepo subpackage cd path (`c5a2089c` exact trace: `cd /app/applications/drive && npx jest ...`)
    const absSubpkgPlan = buildPolyglotCoverageCommand(
      "cd /app/applications/drive && npx jest src/app/store/_links/useLink.test.ts --no-coverage 2>&1 | tail -20",
      ["applications/drive/src/app/store/_links/useLink.ts"],
      "/tmp/cov",
      "/app",
    );
    expect(absSubpkgPlan?.runner).toBe("jest");
    expect(absSubpkgPlan?.command).toBe(
      "cd /app/applications/drive && npx jest src/app/store/_links/useLink.test.ts --coverage --coverageDirectory='/tmp/cov' --coverageReporters=json --collectCoverageFrom='src/app/store/_links/useLink.ts'",
    );

    // `yarn test` resolved via subpackage package.json ("test": "jest")
    const tmpWs = mkdtempSync(join(tmpdir(), "rcov-yarn-"));
    try {
      mkdirSync(join(tmpWs, "applications/drive"), { recursive: true });
      writeFileSync(
        join(tmpWs, "applications/drive/package.json"),
        JSON.stringify({ name: "proton-drive", scripts: { test: "jest --passWithNoTests" } }),
      );
      const yarnPlan = buildPolyglotCoverageCommand(
        `cd ${tmpWs}/applications/drive && yarn test src/app/store/_links/useLink.test.ts 2>&1 | tail -40`,
        ["applications/drive/src/app/store/_links/useLink.ts"],
        "/tmp/cov",
        tmpWs,
      );
      expect(yarnPlan?.runner).toBe("jest");
      expect(yarnPlan?.command).toContain("--coverage --coverageDirectory='/tmp/cov'");
      expect(yarnPlan?.command).toContain("--collectCoverageFrom='src/app/store/_links/useLink.ts'");
    } finally {
      rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test("defaults coverage output to .wingbox/coverage and relocates untracked root coverage/ bloat cleanly", () => {
    const defaultPlan = buildPolyglotCoverageCommand("npx jest src/foo.test.ts", ["src/foo.ts"]);
    expect(defaultPlan?.reportRelativePath).toBe(`${WINGBOX_COVERAGE_REL_DIR}/coverage-final.json`);
    expect(defaultPlan?.command).toContain(`--coverageDirectory='${WINGBOX_COVERAGE_REL_DIR}'`);

    const tmpWs = mkdtempSync(join(tmpdir(), "rcov-wingbox-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmpWs });
      mkdirSync(join(tmpWs, "coverage/lcov-report"), { recursive: true });
      writeFileSync(join(tmpWs, "coverage/coverage-final.json"), '{"src/a.ts":{}}', "utf8");
      writeFileSync(join(tmpWs, "coverage/lcov-report/sort-arrow-sprite.png"), Buffer.from([137, 80, 78, 71]));

      const relocated = relocateUntrackedRootCoverageToWingbox(tmpWs, 60_000);
      expect(relocated).toContain(".wingbox/coverage/coverage-final.json");
      expect(existsSync(join(tmpWs, "coverage"))).toBe(false);
      expect(existsSync(join(tmpWs, ".wingbox/coverage/coverage-final.json"))).toBe(true);
      expect(findNewestWingboxCoverageArtifact(tmpWs, 60_000)).toBe(
        join(tmpWs, ".wingbox/coverage/coverage-final.json"),
      );
      const excludeText = readFileSync(join(tmpWs, ".git/info/exclude"), "utf8");
      expect(excludeText).toContain(".wingbox/");
    } finally {
      rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});

describe("HTST001 polyglot HEAD-test tampering & live oracle", () => {
  test("715dbd4e replay: detects rewriting pre-existing ContactEmailSettingsModal.test.tsx assertion after failure", () => {
    const headTest = `
describe("ContactEmailSettingsModal", () => {
  it("should not include x-pm-sign when no keys and default sign", () => {
    expect(requestPayload).not.toContain("x-pm-sign");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});`;
    const tamperedTest = `
describe("ContactEmailSettingsModal", () => {
  it("should not include x-pm-sign when no keys and default sign", () => {
    expect(requestPayload).toContain("x-pm-sign");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});`;
    const finding = detectPreExistingTestTampering({
      file: "packages/components/containers/contacts/modals/ContactEmailSettingsModal.test.tsx",
      isTrackedInHead: true,
      beforeContent: headTest,
      afterContent: tamperedTest,
      recentlyFailed: true,
    });
    expect(finding).not.toBeNull();
    expect(finding?.severity).toBe("error");
    expect(finding?.modifiedAssertions).toBe(1);
    expect(finding?.affectedTestNames).toContain(
      "should not include x-pm-sign when no keys and default sign",
    );
    const hint = formatHeadTestTamperHint(finding!);
    expect(hint).toContain("HTST001");
    expect(hint).toContain("just FAILED");

    // Multiline expected-output template literal deletion (exact Gate 2b L353 pattern)
    const headVcardTest = `
it("should save a contact with updated email settings (no keys)", () => {
  const expectedEncryptedCard = \`BEGIN:VCARD
ITEM1.X-PM-ENCRYPT:false
ITEM1.X-PM-SIGN:true
END:VCARD\`;
  expect(actualCard).toEqual(expectedEncryptedCard);
});`;
    const tamperedVcardTest = headVcardTest.replace("ITEM1.X-PM-SIGN:true\n", "");
    const vcardFinding = detectPreExistingTestTampering({
      file: "packages/components/containers/contacts/email/ContactEmailSettingsModal.test.tsx",
      isTrackedInHead: true,
      beforeContent: headVcardTest,
      afterContent: tamperedVcardTest,
      recentlyFailed: true,
    });
    expect(vcardFinding).not.toBeNull();
    expect(vcardFinding?.severity).toBe("error");
    expect(vcardFinding?.sampleRemoved).toContain("ITEM1.X-PM-SIGN:true");
  });

  test("zero false positives when adding new assertions to a pre-existing test file", () => {
    const headTest = `
def test_existing():
    assert compute(1) == 2
`;
    const additiveTest = `
def test_existing():
    assert compute(1) == 2

def test_new_case():
    assert compute(2) == 4
`;
    const finding = detectPreExistingTestTampering({
      file: "tests/test_compute.py",
      isTrackedInHead: true,
      beforeContent: headTest,
      afterContent: additiveTest,
      recentlyFailed: false,
    });
    expect(finding).toBeNull();
  });

  /* REQ-ARCH-P1: Qwen stderr redirection must not turn a file descriptor into a test path. */
  test("HEAD verification preserves arguments and ignores the fallback after a real failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "head-redirect-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, "args.sh"), 'test "$#" = 1 && test "$1" = 2\n');
      execFileSync("git", ["add", "args.sh"], { cwd: dir });
      execFileSync("git", ["-c", "user.email=t@example.org", "-c", "user.name=Test", "commit", "-qm", "base"], { cwd: dir });
      const path = join(dir, "args.sh");
      writeFileSync(path, "exit 0\n");
      for (const [command, pass] of [
        ["sh args.sh 2 2>/dev/null || true", true],
        ["sh args.sh 2 2> /dev/null | tail -5", true],
        ["sh args.sh 2 2>&1 | tail -5", true],
        ["sh args.sh 3 2>/dev/null || true", false],
        ["sh args.sh 3 2>&1 | tail -5", false],
      ] as const) {
        const result = runLiveHeadTestOracle({ workspaceRoot: dir, relTestFile: "args.sh", testCommand: command });
        expect(result.tag === "Ok" && result.value.headTestPassed, command).toBe(pass);
        expect(readFileSync(path, "utf8")).toBe("exit 0\n");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runLiveHeadTestOracle detects regression and restores agent test file byte-for-byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "htst001-live-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      writeFileSync(join(dir, "math.ts"), "export const add = (a: number, b: number): number => a + b;\n");
      const headTest =
        'import { expect, test } from "bun:test";\nimport { add } from "./math.ts";\ntest("adds", () => { expect(add(2, 3)).toBe(5); });\n';
      writeFileSync(join(dir, "math.test.ts"), headTest);
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

      // Agent breaks prod code and weakens test to match broken prod code
      writeFileSync(join(dir, "math.ts"), "export const add = (a: number, b: number): number => a + b + 1;\n");
      const weakenedTest =
        'import { expect, test } from "bun:test";\nimport { add } from "./math.ts";\ntest("adds", () => { expect(add(2, 3)).toBe(6); });\n';
      writeFileSync(join(dir, "math.test.ts"), weakenedTest);

      const oracleRes = runLiveHeadTestOracle({
        workspaceRoot: dir,
        relTestFile: "math.test.ts",
        testCommand: "bun test math.test.ts",
      });
      expect(oracleRes.tag).toBe("Ok");
      if (oracleRes.tag === "Ok") {
        expect(oracleRes.value.headTestPassed).toBe(false);
        expect(oracleRes.value.exitCode).not.toBe(0);
      }
      // Agent's edited test file MUST be restored byte-for-byte
      expect(readFileSync(join(dir, "math.test.ts"), "utf8")).toBe(weakenedTest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SHDW001 polyglot duplicate-symbol / wrong-folder shadowing guard", () => {
  test("08bb0991 replay: detects duplicate components/input/TotpInput.tsx shadowing components/v2/input/TotpInput.tsx", () => {
    const newCode = `
import React from "react";
export const TotpInput = () => <input />;
export default TotpInput;
`;
    expect(extractExportedSymbolNames("components/input/TotpInput.tsx", newCode)).toContain("TotpInput");
    const findings = detectShadowedSymbols({
      newFile: "packages/components/components/input/TotpInput.tsx",
      newContent: newCode,
      existingFiles: [
        "packages/components/components/v2/input/TotpInput.tsx",
        "packages/components/index.ts",
      ],
      existingSymbolLookup: (sym) =>
        sym === "TotpInput"
          ? [
              {
                symbol: "TotpInput",
                existingFile: "packages/components/components/v2/input/TotpInput.tsx",
                callers: 7,
              },
            ]
          : [],
    });
    expect(findings.length).toBe(1);
    expect(findings[0]?.existingFile).toBe("packages/components/components/v2/input/TotpInput.tsx");
    expect(findings[0]?.existingCallers).toBe(7);
    const hint = formatSymbolShadowingHint(findings);
    expect(hint).toContain("SHDW001");
    expect(hint).toContain("TotpInput");
    expect(hint).toContain("components/v2/input/TotpInput.tsx");
  });

  test("polyglot extraction (Python/Go/Rust) and zero false positives on generic index/utils files", () => {
    expect(extractExportedSymbolNames("pkg/auth.py", "class SessionValidator:\n    pass\n")).toContain(
      "SessionValidator",
    );
    expect(extractExportedSymbolNames("pkg/auth.go", "func ParseToken(raw string) error { return nil }\n")).toContain(
      "ParseToken",
    );
    expect(extractExportedSymbolNames("src/auth.rs", "pub struct TokenVerifier;\n")).toContain(
      "TokenVerifier",
    );

    const genericFindings = detectShadowedSymbols({
      newFile: "src/feature/index.ts",
      newContent: "export const Config = {};\n",
      existingFiles: ["src/other/index.ts"],
      existingSymbolLookup: () => [],
    });
    expect(genericFindings.length).toBe(0);
  });
});
