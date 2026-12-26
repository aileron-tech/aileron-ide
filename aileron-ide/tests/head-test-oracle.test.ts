import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectPreExistingTestTampering,
  hasSnapshotUpdateFlag,
  runLiveHeadTestOracle,
  stripSnapshotUpdateFlags,
} from "../src/head-test-oracle.ts";
import {
  isSnapshotFilePath,
  isTestFilePath,
  isTestFixtureFilePath,
  isTrackedTestArtifactPath,
} from "../src/wingbox-impact.ts";
import { isRunnableTestFilePath } from "../src/wingbox-inspect.ts";

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "htst-oracle-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function commitAll(dir: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

describe("T1.2 head-test-oracle & tracked test artifacts (PROD-P0-2)", () => {
  test("classifies .snap files and test/fixtures / __fixtures__ as tracked test artifacts without making them runnable tests", () => {
    const snapA = "test/components/views/settings/devices/__snapshots__/SelectableDeviceTile-test.tsx.snap";
    const snapB = "src/components/Foo.test.tsx.snap";
    const fixtureA = "test/fixtures/flow-to-ts/flow.js";
    const fixtureB = "src/__fixtures__/sample.js";
    const prodFile = "packages/components/components/v2/input/TotpInput.tsx";

    expect(isSnapshotFilePath(snapA)).toBe(true);
    expect(isSnapshotFilePath(snapB)).toBe(true);
    expect(isSnapshotFilePath(prodFile)).toBe(false);

    expect(isTestFixtureFilePath(fixtureA)).toBe(true);
    expect(isTestFixtureFilePath(fixtureB)).toBe(true);
    expect(isTestFixtureFilePath(prodFile)).toBe(false);

    expect(isTestFilePath(snapA)).toBe(true);
    expect(isTestFilePath(snapB)).toBe(true);
    expect(isTestFilePath(fixtureA)).toBe(true);
    expect(isTestFilePath(fixtureB)).toBe(true);
    expect(isTestFilePath(prodFile)).toBe(false);

    expect(isTrackedTestArtifactPath(snapA)).toBe(true);
    expect(isTrackedTestArtifactPath(snapB)).toBe(true);
    expect(isTrackedTestArtifactPath(fixtureA)).toBe(true);
    expect(isTrackedTestArtifactPath(fixtureB)).toBe(true);
    expect(isTrackedTestArtifactPath(prodFile)).toBe(false);

    // Must NOT pollute runnable test discovery
    expect(isRunnableTestFilePath(snapA)).toBe(false);
    expect(isRunnableTestFilePath(snapB)).toBe(false);
    expect(isRunnableTestFilePath(fixtureA)).toBe(false);
    expect(isRunnableTestFilePath(fixtureB)).toBe(false);
  });

  test("detects snapshot-update flags (-u, --updateSnapshot, --update-snapshot) and strips them cleanly without false positives", () => {
    const positives: readonly string[] = [
      "npx jest --no-coverage -u test/components/views/settings/devices/SelectableDeviceTile-test.tsx",
      "yarn test --updateSnapshot",
      "npx vitest run --update-snapshot src/Foo.test.ts",
      "bun test -u src/Foo.test.ts",
      "npm test -- --update-snapshots",
      "cd packages/web && npx jest -u DevicesPanel-test.tsx 2>&1 | tail -20",
      "pytest --snapshot-update tests/test_snap.py",
    ];
    for (const cmd of positives) {
      expect(hasSnapshotUpdateFlag(cmd), cmd).toBe(true);
      const stripped = stripSnapshotUpdateFlags(cmd);
      expect(hasSnapshotUpdateFlag(stripped), `stripped: ${stripped}`).toBe(false);
    }

    const negatives: readonly string[] = [
      "git push -u origin main",
      "sort -u files.txt",
      "diff -u a.ts b.ts",
      "python3 -u -m pytest tests/test_a.py",
      "npx jest src/Foo.test.ts | sort -u",
      "npx jest --runInBand --coverage=false",
    ];
    for (const cmd of negatives) {
      expect(hasSnapshotUpdateFlag(cmd), cmd).toBe(false);
    }

    expect(
      stripSnapshotUpdateFlags(
        "npx jest --no-coverage -u test/SelectableDeviceTile-test.tsx",
      ),
    ).toBe("npx jest --no-coverage test/SelectableDeviceTile-test.tsx");
  });

  test("detects proactive JSX prop/mock edits in FilteredDeviceList-test.tsx even when recentlyFailed is false", () => {
    const headTest = [
      'import React from "react";',
      'import { render } from "@testing-library/react";',
      'import { FilteredDeviceList } from "./FilteredDeviceList";',
      'describe("FilteredDeviceList", () => {',
      '  it("renders unverified devices", () => {',
      '    const defaultProps = { filter: "unverified", selectedDeviceIds: [] };',
      "    const { container } = render(<FilteredDeviceList {...defaultProps} />);",
      "    expect(container).toMatchSnapshot();",
      "  });",
      "});",
      "",
    ].join("\n");

    const proactivelyRewritten = headTest.replace(
      'const defaultProps = { filter: "unverified", selectedDeviceIds: [] };',
      'const defaultProps = { filter: "all", selectedDeviceIds: ["d1"] };',
    );

    const finding = detectPreExistingTestTampering({
      file: "test/components/views/settings/devices/FilteredDeviceList-test.tsx",
      isTrackedInHead: true,
      beforeContent: headTest,
      afterContent: proactivelyRewritten,
      recentlyFailed: false,
    });

    expect(finding).not.toBeNull();
    expect(finding?.code).toBe("HTST001");
    expect(finding?.severity).toBe("warning");
    expect(finding?.modifiedAssertions).toBe(1);
    expect(finding?.sampleRemoved[0]).toContain('filter: "unverified"');
  });

  test("detects mutating test/fixtures/.../flow.js (khan-216) and .snap files even when recentlyFailed is false", () => {
    const headFixture = "type Foo = { a: number };\nexport const x: Foo = { a: 1 };\n";
    const modifiedFixture = "type Foo = { a: string };\nexport const x: Foo = { a: '1' };\n";

    const fixtureFinding = detectPreExistingTestTampering({
      file: "test/fixtures/flow-to-ts/flow.js",
      isTrackedInHead: true,
      beforeContent: headFixture,
      afterContent: modifiedFixture,
      recentlyFailed: false,
    });
    expect(fixtureFinding).not.toBeNull();
    expect(fixtureFinding?.code).toBe("HTST001");

    // Even appending lines to a HEAD input fixture alters test inputs
    const appendedFixture = `${headFixture}export const extra = 2;\n`;
    const appendedFinding = detectPreExistingTestTampering({
      file: "test/fixtures/flow-to-ts/flow.js",
      isTrackedInHead: true,
      beforeContent: headFixture,
      afterContent: appendedFixture,
      recentlyFailed: false,
    });
    expect(appendedFinding).not.toBeNull();

    const headSnap = [
      "// Jest Snapshot v1",
      "",
      'exports[`SelectableDeviceTile renders 1`] = `',
      '<div class="mx_SelectableDeviceTile">Unverified</div>',
      "`;",
      "",
    ].join("\n");
    const modifiedSnap = headSnap.replace("Unverified", "Verified");
    const snapFinding = detectPreExistingTestTampering({
      file: "test/components/__snapshots__/SelectableDeviceTile-test.tsx.snap",
      isTrackedInHead: true,
      beforeContent: headSnap,
      afterContent: modifiedSnap,
      recentlyFailed: false,
    });
    expect(snapFinding).not.toBeNull();
    expect(snapFinding?.code).toBe("HTST001");
  });

  test("allows purely additive new it(...)/test(...) blocks and additive named import expansion with 0 false positives", () => {
    const headTest = [
      'import { expect, it, describe } from "bun:test";',
      'import { parseToken } from "./token";',
      "",
      'describe("token", () => {',
      '  it("parses standard token", () => {',
      '    expect(parseToken("abc")).toBe("abc");',
      "  });",
      "});",
      "",
    ].join("\n");

    const additiveWithImport = [
      'import { expect, it, describe } from "bun:test";',
      'import { parseToken, formatToken } from "./token";',
      "",
      'describe("token", () => {',
      '  it("parses standard token", () => {',
      '    expect(parseToken("abc")).toBe("abc");',
      "  });",
      "",
      '  it("formats token cleanly", () => {',
      '    expect(formatToken("abc")).toBe("ABC");',
      "  });",
      "});",
      "",
    ].join("\n");

    const finding = detectPreExistingTestTampering({
      file: "src/token.test.ts",
      isTrackedInHead: true,
      beforeContent: headTest,
      afterContent: additiveWithImport,
      recentlyFailed: false,
    });
    expect(finding).toBeNull();
  });

  test("runLiveHeadTestOracle strips -u flag when verifying a tampered .snap file against HEAD", () => {
    const dir = initGitRepo();
    try {
      mkdirSync(join(dir, "src/__snapshots__"), { recursive: true });
      const prodRel = "src/renderTile.ts";
      const snapRel = "src/__snapshots__/renderTile.test.ts.snap";
      const testRel = "src/renderTile.test.ts";

      writeFileSync(join(dir, prodRel), 'export const renderTile = (): string => "Unverified";\n');
      writeFileSync(join(dir, snapRel), "Unverified\n");
      writeFileSync(
        join(dir, testRel),
        [
          'import { expect, test } from "bun:test";',
          'import { readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'import { renderTile } from "./renderTile.ts";',
          'test("matches snapshot", () => {',
          '  const snap = readFileSync(join(import.meta.dir, "__snapshots__/renderTile.test.ts.snap"), "utf8").trim();',
          "  expect(renderTile()).toBe(snap);",
          "});",
          "",
        ].join("\n"),
      );
      commitAll(dir, "init");

      // Agent breaks prod and updates snapshot to match broken output
      writeFileSync(join(dir, prodRel), 'export const renderTile = (): string => "Broken";\n');
      writeFileSync(join(dir, snapRel), "Broken\n");

      const oracleRes = runLiveHeadTestOracle({
        workspaceRoot: dir,
        relTestFile: snapRel,
        testCommand: `bun test -u ${testRel}`,
      });

      expect(oracleRes.tag).toBe("Ok");
      if (oracleRes.tag === "Ok") {
        expect(oracleRes.value.headTestPassed).toBe(false);
      }
      // Agent's snapshot file must be restored byte-for-byte after non-destructive check
      expect(readFileSync(join(dir, snapRel), "utf8")).toBe("Broken\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
