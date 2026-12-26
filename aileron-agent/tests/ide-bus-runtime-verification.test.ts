import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdeBus } from "../src/ide-bus.ts";

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ide-bus-rv-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function commitAll(dir: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

describe("Gate 1 (No LLM): IdeBus end-to-end verification of SHDW001, HTST001, RCOV001", () => {
  test("Scenario A (08bb0991): SHDW001 fires immediately on afterEdit when creating duplicate TotpInput.tsx", () => {
    const dir = initGitRepo();
    try {
      mkdirSync(join(dir, "packages/components/components/v2/input"), { recursive: true });
      mkdirSync(join(dir, "packages/components/components/input"), { recursive: true });
      writeFileSync(
        join(dir, "packages/components/components/v2/input/TotpInput.tsx"),
        "export const TotpInput = () => null;\n",
      );
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set(["inspect", "impact", "shell"]));
      const dupRel = "packages/components/components/input/TotpInput.tsx";
      writeFileSync(join(dir, dupRel), "export const TotpInput = () => null;\n");

      const res = bus.afterEdit(dupRel, { isNewFile: true });
      expect(res.formatted).toContain("SHDW001");
      expect(res.formatted).toContain("packages/components/components/v2/input/TotpInput.tsx");

      // Clean unique new file produces zero SHDW001 hints
      const uniqueRel = "packages/components/components/input/UniqueBackupCode.tsx";
      writeFileSync(join(dir, uniqueRel), "export const UniqueBackupCode = () => null;\n");
      const cleanRes = bus.afterEdit(uniqueRel, { isNewFile: true });
      expect(cleanRes.formatted).not.toContain("SHDW001");
      bus.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Scenario B (715dbd4e): HTST001 fires on test edit after failure AND live HEAD-test oracle blocks preStop", () => {
    const dir = initGitRepo();
    try {
      const prodRel = "src/ContactEmailSettingsModal.ts";
      const testRel = "src/ContactEmailSettingsModal.test.ts";
      mkdirSync(join(dir, "src"), { recursive: true });

      const headProd =
        "export function shouldIncludeSign(hasKeys: boolean, sign: boolean | undefined): boolean {\n" +
        "  return sign !== undefined ? sign : hasKeys;\n" +
        "}\n";
      const headTest =
        'import { expect, test } from "bun:test";\n' +
        'import { shouldIncludeSign } from "./ContactEmailSettingsModal.ts";\n' +
        'test("respects explicit sign=true even when no keys", () => {\n' +
        "  expect(shouldIncludeSign(false, true)).toBe(true);\n" +
        "});\n";

      writeFileSync(join(dir, prodRel), headProd);
      writeFileSync(join(dir, testRel), headTest);
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set(["inspect", "shell"]));

      // 1. Agent introduces the exact 715dbd4e bug (`hasKeys && sign !== undefined`)
      const brokenProd =
        "export function shouldIncludeSign(hasKeys: boolean, sign: boolean | undefined): boolean {\n" +
        "  return hasKeys && sign !== undefined ? sign : false;\n" +
        "}\n";
      writeFileSync(join(dir, prodRel), brokenProd);
      bus.afterEdit(prodRel, { beforeContent: headProd });

      // 2. Agent runs bun test -> pre-existing test FAILS
      bus.afterShell(
        `bun test ${testRel}`,
        1,
        "",
        `FAIL ${testRel}\nExpected: true\nReceived: false\n1 fail`,
      );

      // 3. Agent tampers with pre-existing HEAD test to expect `false` instead of fixing prod
      const tamperedTest = headTest.replace("toBe(true)", "toBe(false)");
      writeFileSync(join(dir, testRel), tamperedTest);
      const editRes = bus.afterEdit(testRel, { beforeContent: headTest });
      expect(editRes.formatted).toContain("HTST001");
      expect(editRes.formatted).toContain("just FAILED");

      // 4. Agent runs bun test -> passes on weakened test, then attempts to stop
      bus.afterShell(`bun test ${testRel}`, 0, `1 pass\n0 fail\nRan 1 tests across 1 file.`, "");

      const preStop = bus.evaluatePreStopProblems();
      expect(preStop).not.toBeNull();
      expect(preStop?.hasHardError).toBe(true);
      expect(preStop?.panel).toContain("HTST001");
      expect(preStop?.panel).toContain("FAILS against current production code");
      // Verify live oracle restored agent's test file byte-for-byte
      expect(readFileSync(join(dir, testRel), "utf8")).toBe(tamperedTest);

      // 5. Agent fixes prod and restores HEAD test -> preStop becomes clean
      writeFileSync(join(dir, prodRel), headProd);
      bus.afterEdit(prodRel, { beforeContent: brokenProd });
      writeFileSync(join(dir, testRel), headTest);
      bus.afterEdit(testRel, { beforeContent: tamperedTest });
      bus.afterShell(`bun test ${testRel}`, 0, `1 pass\n0 fail\nRan 1 tests across 1 file.`, "");

      const cleanPreStop = bus.evaluatePreStopProblems();
      expect(cleanPreStop).toBeNull();
      bus.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Scenario C (ecfd1736): RCOV001 live diff-coverage flags unexecuted merge branch on preStop and clears once tested", () => {
    const dir = initGitRepo();
    try {
      const prodRel = "src/RoomSearchView.ts";
      const testRel = "src/RoomSearchView.test.ts";
      mkdirSync(join(dir, "src"), { recursive: true });

      const headProd =
        "export function mergeSearchGroups(groups: readonly (readonly string[])[]): string[][] {\n" +
        "  return groups.map((g) => [...g]);\n" +
        "}\n";
      const headTest =
        'import { expect, test } from "bun:test";\n' +
        'import { mergeSearchGroups } from "./RoomSearchView.ts";\n' +
        'test("keeps disjoint groups separate", () => {\n' +
        '  expect(mergeSearchGroups([["e1", "e2"], ["e5", "e6"]])).toEqual([["e1", "e2"], ["e5", "e6"]]);\n' +
        "});\n";

      writeFileSync(join(dir, prodRel), headProd);
      writeFileSync(join(dir, testRel), headTest);
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set(["inspect", "shell"]));

      // Agent adds multi-line overlap merge logic, but existing test never triggers the overlap branch
      const updatedProd = [
        "export function mergeSearchGroups(groups: readonly (readonly string[])[]): string[][] {",
        "  const out: string[][] = [];",
        "  for (const g of groups) {",
        "    const prev = out[out.length - 1];",
        "    if (prev !== undefined && g.length > 0 && prev.includes(g[0]!)) {",
        "      const idx = prev.indexOf(g[0]!);",
        "      const tail = g.slice(prev.length - idx);",
        "      for (const id of tail) {",
        "        prev.push(id);",
        "      }",
        "      continue;",
        "    }",
        "    out.push([...g]);",
        "  }",
        "  return out;",
        "}",
        "",
      ].join("\n");
      writeFileSync(join(dir, prodRel), updatedProd);
      bus.afterEdit(prodRel, { beforeContent: headProd });
      bus.afterShell(`bun test ${testRel}`, 0, "1 pass\n0 fail\nRan 1 tests across 1 file.", "");

      const preStop = bus.evaluatePreStopProblems();
      expect(preStop).not.toBeNull();
      expect(preStop?.panel).toContain("RCOV001");
      expect(preStop?.panel).toContain("src/RoomSearchView.ts");
      expect(preStop?.panel).toContain("0 hits on");

      // Verify git status stays completely clean of temporary coverage artifacts
      const untracked = execFileSync("git", ["status", "--porcelain"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(untracked).not.toContain("lcov");
      expect(untracked).not.toContain("coverage");

      // Now agent adds a test covering the overlap branch -> RCOV001 clears!
      const expandedTest =
        headTest +
        'test("merges overlapping groups", () => {\n' +
        '  expect(mergeSearchGroups([["e1", "e2", "e3"], ["e2", "e3", "e4"]])).toEqual([["e1", "e2", "e3", "e4"]]);\n' +
        "});\n";
      writeFileSync(join(dir, testRel), expandedTest);
      bus.afterEdit(testRel, { beforeContent: headTest });
      bus.afterShell(`bun test ${testRel}`, 0, "2 pass\n0 fail\nRan 2 tests across 1 file.", "");

      const afterFix = bus.evaluatePreStopProblems();
      expect(afterFix).toBeNull();
      bus.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Scenario D (715dbd4e monorepo): COV003 surfaces unrun stem-matched ContactEmailSettingsModal.test.tsx with subpackage command even when another package test failed", () => {
    const dir = initGitRepo();
    try {
      mkdirSync(join(dir, "packages/components/containers/contacts/email"), { recursive: true });
      mkdirSync(join(dir, "packages/shared/test/keys"), { recursive: true });
      writeFileSync(join(dir, "yarn.lock"), "");
      writeFileSync(
        join(dir, "packages/components/package.json"),
        JSON.stringify({ name: "@proton/components", scripts: { test: "jest" } }),
      );
      const modalRel = "packages/components/containers/contacts/email/ContactEmailSettingsModal.tsx";
      const modalTestRel =
        "packages/components/containers/contacts/email/ContactEmailSettingsModal.test.tsx";
      const sharedTestRel = "packages/shared/test/keys/publicKeys.spec.ts";
      writeFileSync(join(dir, modalRel), "export const ContactEmailSettingsModal = () => null;\n");
      writeFileSync(join(dir, modalTestRel), "test('modal', () => {});\n");
      writeFileSync(join(dir, sharedTestRel), "test('keys', () => {});\n");
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set(["inspect", "shell"]));
      writeFileSync(
        join(dir, modalRel),
        "export const ContactEmailSettingsModal = () => 'updated';\n",
      );
      bus.afterEdit(modalRel, {
        beforeContent: "export const ContactEmailSettingsModal = () => null;\n",
      });
      // Unrelated package test runner fails (TEST003)
      bus.afterShell(
        `npx jest ${sharedTestRel}`,
        1,
        "",
        `FAIL ${sharedTestRel}\nSyntaxError: unexpected token\n1 fail`,
      );

      const preStop = bus.evaluatePreStopProblems();
      expect(preStop).not.toBeNull();
      expect(preStop?.panel).toContain("TEST003");
      expect(preStop?.panel).toContain("COV003");
      expect(preStop?.panel).toContain("ContactEmailSettingsModal.test.tsx");
      expect(preStop?.panel).toContain(
        "cd packages/components && yarn test containers/contacts/email/ContactEmailSettingsModal.test.tsx",
      );
      bus.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Scenario E (715dbd4e v269 trace): live HTST001 oracle still fires even after maxErrorNudges=2 was burned by earlier unrelated TEST003 errors", () => {
    const dir = initGitRepo();
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      const prodRel = "src/Modal.ts";
      const testRel = "src/Modal.test.ts";
      const headProd = "export const sign = (v: boolean): boolean => v;\n";
      const headTest =
        'import { expect, test } from "bun:test";\nimport { sign } from "./Modal.ts";\ntest("keeps sign", () => { expect(sign(true)).toBe(true); });\n';
      writeFileSync(join(dir, prodRel), headProd);
      writeFileSync(join(dir, testRel), headTest);
      commitAll(dir, "init");

      const bus = new IdeBus(dir, new Set(["inspect", "shell"]));

      // Burn both error nudges (2/2) on unrelated failing runner commands first
      bus.afterShell("npx jest other1.spec.ts", 1, "", "FAIL other1.spec.ts\n1 fail");
      expect(bus.evaluatePreStopProblems()?.severity).toBe("error");
      bus.afterShell("npx jest other2.spec.ts", 1, "", "FAIL other2.spec.ts\n1 fail");
      expect(bus.evaluatePreStopProblems()?.severity).toBe("error");

      // Now agent breaks prod and tampers with HEAD test
      writeFileSync(join(dir, prodRel), "export const sign = (_v: boolean): boolean => false;\n");
      bus.afterEdit(prodRel, { beforeContent: headProd });
      bus.afterShell(`bun test ${testRel}`, 1, "", `FAIL ${testRel}\n1 fail`);
      writeFileSync(join(dir, testRel), headTest.replace("toBe(true)", "toBe(false)"));
      bus.afterEdit(testRel, { beforeContent: headTest });
      bus.afterShell(`bun test ${testRel}`, 0, "1 pass\n0 fail\nRan 1 tests across 1 file.", "");

      // Live HTST001 oracle MUST still fire (criticalBypassBudget) and never be silenced!
      const htstNudge = bus.evaluatePreStopProblems();
      expect(htstNudge).not.toBeNull();
      expect(htstNudge?.panel).toContain("error HTST001");
      // Second identical preStop attempt with same fingerprint is still deduplicated (no loop!)
      expect(bus.evaluatePreStopProblems()).toBeNull();
      bus.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
