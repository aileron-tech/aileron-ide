import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractNewlyAddedPublicSymbols,
  findUntestedNewlyAddedSymbols,
  formatCoverageGapsHint,
  formatUntestedAddedSymbolsHint,
  parseWingboxCoverageForJson,
  parseWingboxCoverageGapsJson,
  parseWingboxCoverageOfJson,
  queryWingboxCoverageFor,
  queryWingboxCoverageGaps,
  queryWingboxCoverageOf,
  rankTestsByCoverageSpecificity,
} from "../src/wingbox-coverage.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeWsFile(root: string, rel: string, content: string): string {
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

describe("wingbox-coverage pure parsers and ranker", () => {
  it("parses coverage for/of/gaps JSON and ranks direct high-specificity tests first", () => {
    const forRes = parseWingboxCoverageForJson(
      JSON.stringify({
        coverage: {
          command: "for",
          status: "ok",
          target: "src/pricing.ts",
          target_kind: "file",
          file: "src/pricing.ts",
          symbol: null,
          basis: "static-graph",
          total_tests: 2,
          direct_tests: 2,
          transitive_tests: 0,
          tests: [
            { file: "tests/e2e_app.test.ts", kind: "direct", distance: 1, production_count: 80, specificity: 0.0125, symbol_refs: [], basis: "static-graph" },
            { file: "tests/pricing.test.ts", kind: "direct", distance: 1, production_count: 1, specificity: 1.0, symbol_refs: ["calcPrice"], basis: "static-graph" },
          ],
        },
      }),
    );
    expect(forRes.tag).toBe("Ok");
    if (forRes.tag === "Ok") {
      expect(rankTestsByCoverageSpecificity(forRes.value.tests)).toEqual([
        "tests/pricing.test.ts",
        "tests/e2e_app.test.ts",
      ]);
    }

    const ofRes = parseWingboxCoverageOfJson(
      JSON.stringify({
        coverage: {
          command: "of",
          status: "ok",
          test_file: "tests/pricing.test.ts",
          basis: "static-graph",
          direct_files: 1,
          transitive_files: 0,
          total_files: 1,
          total_symbols: 1,
          specificity: 1.0,
          sources: [
            { file: "src/pricing.ts", kind: "direct", distance: 1, symbols: ["calcPrice"], hit_lines: 0, basis: "static-graph" },
          ],
        },
      }),
    );
    expect(ofRes.tag).toBe("Ok");
    if (ofRes.tag === "Ok") {
      expect(ofRes.value.sources[0]?.symbols).toEqual(["calcPrice"]);
    }

    const gapsRes = parseWingboxCoverageGapsJson(
      JSON.stringify({
        coverage: {
          command: "gaps",
          status: "ok",
          mode: "file",
          target: "src/pricing.ts",
          diff_ref: null,
          basis: "static-graph",
          total_checked: 2,
          gap_count: 1,
          gaps: [
            { scope: "symbol", file: "src/pricing.ts", symbol: "calcRefund", qualified: "src/pricing::calcRefund", kind: "fn", line: 10, end_line: 14, covering_tests: 0, missed_ranges: [], basis: "static-graph" },
          ],
        },
      }),
    );
    expect(gapsRes.tag).toBe("Ok");
    if (gapsRes.tag === "Ok") {
      const hint = formatCoverageGapsHint(gapsRes.value);
      expect(hint).not.toBeNull();
      expect(hint ?? "").toContain("src/pricing.ts::calcRefund (L10-14)");
    }
  });

  it("integrates live against installed wingbox v0.22.0 CLI (bidirectional for/of + per-symbol gaps)", () => {
    const root = createTempDir("wb-cov-live-");
    writeWsFile(
      root,
      "app/pricing.py",
      "def calc_total(x: int) -> int:\n    return x * 2\n\ndef calc_refund(x: int) -> int:\n    return x\n",
    );
    writeWsFile(
      root,
      "tests/test_pricing.py",
      "from app.pricing import calc_total\n\ndef test_total():\n    assert calc_total(3) == 6\n",
    );
    execFileSync("wingbox", ["build", "."], { cwd: root, stdio: "ignore" });

    const forRes = queryWingboxCoverageFor(root, "app/pricing.py");
    expect(forRes.tag).toBe("Ok");
    if (forRes.tag === "Ok") {
      expect(forRes.value.tests.some((t) => t.file === "tests/test_pricing.py")).toBe(true);
    }

    const ofRes = queryWingboxCoverageOf(root, "tests/test_pricing.py");
    expect(ofRes.tag).toBe("Ok");
    if (ofRes.tag === "Ok") {
      expect(ofRes.value.sources.some((s) => s.file === "app/pricing.py")).toBe(true);
    }

    const gapsRes = queryWingboxCoverageGaps(root, { target: "app/pricing.py" });
    expect(gapsRes.tag).toBe("Ok");
    if (gapsRes.tag === "Ok") {
      expect(gapsRes.value.gaps.some((g) => g.symbol === "calc_refund")).toBe(true);
      expect(gapsRes.value.gaps.some((g) => g.symbol === "calc_total")).toBe(false);
    }
  });

  it("detects untested newly added public methods/getters even when an older test file exists (66d0b318 replay)", () => {
    const root = createTempDir("cov-added-syms-");
    const before = [
      "export class VoiceBroadcastPlayback {",
      "  private state = 'stopped';",
      "  public async start(): Promise<void> {}",
      "  public stop(): void {}",
      "}",
      "",
    ].join("\n");
    const after = [
      "export class VoiceBroadcastPlayback {",
      "  private state = 'stopped';",
      "  private helper(): void {}",
      "  public get currentState(): string { return this.state; }",
      "  public get durationSeconds(): number { return 0; }",
      "  public get liveData(): number[] { return [0, 0]; }",
      "  public async start(): Promise<void> {}",
      "  public async skipTo(t: number): Promise<void> { void t; }",
      "  public stop(): void {}",
      "}",
      "",
    ].join("\n");

    const added = extractNewlyAddedPublicSymbols(
      "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
      before,
      after,
    );
    expect(added.map((s) => s.qualified)).toEqual([
      "VoiceBroadcastPlayback.currentState",
      "VoiceBroadcastPlayback.durationSeconds",
      "VoiceBroadcastPlayback.liveData",
      "VoiceBroadcastPlayback.skipTo",
    ]);

    // Old existing test only tests start() and stop() — never mentions skipTo/liveData/durationSeconds/currentState
    writeWsFile(
      root,
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
      "describe('VoiceBroadcastPlayback', () => { it('starts and stops', () => { playback.start(); playback.stop(); }); });\n",
    );

    const finding = findUntestedNewlyAddedSymbols({
      workspaceRoot: root,
      editedFile: "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
      initialContent: before,
      currentContent: after,
      coveringTestFiles: ["test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts"],
    });
    expect(finding).not.toBeNull();
    expect(finding?.symbols.map((s) => s.name)).toEqual([
      "currentState",
      "durationSeconds",
      "liveData",
      "skipTo",
    ]);
    const hint = formatUntestedAddedSymbolsHint(finding!);
    expect(hint).toContain("VoiceBroadcastPlayback.skipTo");
    expect(hint).toContain("test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts");

    // Once tests reference all newly added methods/getters -> returns null (0 false positives!)
    writeWsFile(
      root,
      "test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts",
      "it('tests new api', async () => { await playback.skipTo(5); expect(playback.currentState).toBe('playing'); expect(playback.durationSeconds).toBe(10); expect(playback.liveData).toBeDefined(); });\n",
    );
    expect(
      findUntestedNewlyAddedSymbols({
        workspaceRoot: root,
        editedFile: "src/voice-broadcast/models/VoiceBroadcastPlayback.ts",
        initialContent: before,
        currentContent: after,
        coveringTestFiles: ["test/voice-broadcast/models/VoiceBroadcastPlayback-test.ts"],
      }),
    ).toBeNull();
  });
});
