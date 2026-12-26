import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCanonicalRepoPrefix,
  checkAndUpdateReadCache,
  compactVerboseBashOutput,
  createFileReadCache,
  invalidateReadCacheForPath,
  markBlockedWriteForPath,
} from "../src/context-cache.ts";

describe("context-cache", () => {
  it("strips passing jest lines while preserving failures and summaries", () => {
    const passing = Array.from(
      { length: 40 },
      (_, i) => `  PASS __tests__/suite_${i}.test.ts\n    ✓ passing test case number ${i} (12 ms)`,
    ).join("\n");
    const failure = [
      "FAIL __tests__/core/runner.test.ts",
      "  ✕ run journey - failed on beforeAll (44 ms)",
      "    Expected: 1",
      "    Received: 2",
      "Test Suites: 1 failed, 40 passed, 41 total",
      "Tests:       1 failed, 40 passed, 41 total",
    ].join("\n");
    const raw = `${passing}\n${failure}\nnpm notice New major version available`;

    const res = compactVerboseBashOutput("npx jest --verbose", raw);
    expect(res.compacted).toBe(true);
    expect(res.bytesSaved).toBeGreaterThan(1500);
    expect(res.strippedLines).toBeGreaterThanOrEqual(80);
    expect(res.text).toContain("FAIL __tests__/core/runner.test.ts");
    expect(res.text).toContain("✕ run journey - failed on beforeAll");
    expect(res.text).toContain("Expected: 1");
    expect(res.text).toContain("Test Suites: 1 failed, 40 passed, 41 total");
    expect(res.text).not.toContain("passing test case number 15");
  });

  it("does not compact non-test commands", () => {
    const raw = Array.from({ length: 50 }, (_, i) => `  ✓ line ${i} of text`).join("\n");
    const res = compactVerboseBashOutput("cat README.md", raw);
    expect(res.compacted).toBe(false);
    expect(res.text).toBe(raw);
  });

  it("deduplicates unchanged repeat reads and invalidates after edit", () => {
    const content = "export const x = 1;\n".repeat(60);
    let cache = createFileReadCache();

    const first = checkAndUpdateReadCache(cache, "/repo", "src/a.ts", content, 1);
    expect(first.tag).toBe("Miss");
    cache = first.nextState;

    const second = checkAndUpdateReadCache(cache, "/repo", "src/a.ts", content, 4);
    expect(second.tag).toBe("Hit");
    if (second.tag === "Hit") {
      expect(second.anchorText).toContain("Unchanged since turn #1");
      expect(second.bytesSaved).toBeGreaterThan(800);
      cache = second.nextState;
    }

    // After editing src/a.ts, invalidation forces a fresh full read
    cache = invalidateReadCacheForPath(cache, "/repo", "src/a.ts");
    const third = checkAndUpdateReadCache(cache, "/repo", "src/a.ts", content, 5);
    expect(third.tag).toBe("Miss");
  });

  it("never returns a read_dedup stub after an intervening blocked write/edit to that path", () => {
    const content = "export const value = 42;\n".repeat(40);
    let cache = createFileReadCache();

    const r1 = checkAndUpdateReadCache(cache, "/repo", "src/widget.ts", content, 1);
    expect(r1.tag).toBe("Miss");
    cache = r1.nextState;

    // A write/edit to src/widget.ts was blocked -> markBlockedWriteForPath clears cache and suppresses read_dedup
    cache = markBlockedWriteForPath(cache, "/repo", "src/widget.ts");
    const r2 = checkAndUpdateReadCache(cache, "/repo", "src/widget.ts", content, 3);
    expect(r2.tag).toBe("Miss");
    cache = r2.nextState;

    // Once freshly read, subsequent clean unchanged reads can deduplicate normally
    const r3 = checkAndUpdateReadCache(cache, "/repo", "src/widget.ts", content, 4);
    expect(r3.tag).toBe("Hit");
    if (r3.tag === "Hit") {
      expect(r3.anchorText).toContain("Unchanged since turn #3");
    }
  });

  it("builds byte-for-byte deterministic canonical repo prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "aileron-prefix-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "jest", build: "tsc" } }));
      writeFileSync(join(dir, "src/b.ts"), "export const b = 2;\n");
      writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");

      const p1 = buildCanonicalRepoPrefix(dir);
      const p2 = buildCanonicalRepoPrefix(dir);
      expect(p1).not.toBeNull();
      expect(p1).toBe(p2);
      expect(p1).toContain("package: demo");
      expect(p1).toContain("scripts: build, test");
      expect(p1!.indexOf("src/a.ts")).toBeLessThan(p1!.indexOf("src/b.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
