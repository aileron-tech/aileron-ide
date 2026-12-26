import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWingboxGateCliArgs,
  formatQualityGateFindingSummary,
  formatQualityGateHints,
  isUnsupportedGateCommandError,
  parseWingboxQualityGateOutput,
  queryWingboxQualityGates,
  selectHighSignalPreStopFindings,
  type QualityGateReport,
} from "../src/wingbox-quality-gates.ts";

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

function makeSampleRawPayload(overrides?: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({
    status: "warn",
    root: "/repo",
    diff_ref: "HEAD",
    checked_files: ["src/auth/session.ts", "tests/auth/session.test.ts"],
    checks_run: ["arch", "surfaces", "coverage", "wiring", "risk", "test-integrity", "security"],
    metrics: {
      diff_symbol_coverage: 0.75,
      impact_surface_coverage: 0.5,
      blast_radius_direct: 3,
      blast_radius_transitive: 8,
      findings_by_family: {
        surfaces: 1,
        coverage: 2,
        "test-integrity": 2,
        risk: 1,
      },
      elapsed_ms: 42.5,
    },
    findings: [
      {
        rule_id: "SURF004",
        family: "surfaces",
        severity: "error",
        file: "src/auth/session.ts",
        line: 42,
        end_line: 45,
        symbol: "verifyToken",
        message: "removed exported symbol with 3 active callers",
        hint: "restore export or update callers",
        fingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        metadata: { callers: ["src/api/login.ts"] },
      },
      {
        rule_id: "TEST001",
        family: "test-integrity",
        severity: "warning",
        file: "tests/auth/session.test.ts",
        line: 18,
        end_line: 22,
        symbol: "",
        message: "skipped test case added on impact surface",
        hint: "re-enable skipped test",
        fingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        metadata: { pattern: "it.skip" },
      },
      {
        rule_id: "TEST002",
        family: "test-integrity",
        severity: "error",
        file: ".wingbox/config.yaml",
        line: 1,
        end_line: 1,
        symbol: "",
        message: "policy config modified in diff",
        hint: "revert .wingbox/config.yaml",
        fingerprint: "cccccccccccccccccccccccccccccccc",
        metadata: {},
      },
      {
        rule_id: "COV002",
        family: "coverage",
        severity: "warning",
        file: "src/api/checkout.ts",
        line: 12,
        end_line: 12,
        symbol: "",
        message: "direct impact-surface caller has 0 covering tests",
        hint: "add unit test for checkout caller",
        fingerprint: "dddddddddddddddddddddddddddddddd",
        metadata: { distance: 1, impact_kind: "direct-caller", kind: "direct" },
      },
      {
        rule_id: "COV002",
        family: "coverage",
        severity: "warning",
        file: "src/api/transitive-consumer.ts",
        line: 5,
        end_line: 5,
        symbol: "",
        message: "transitive consumer has 0 covering tests",
        hint: "add integration test",
        fingerprint: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        metadata: { distance: 2, impact_kind: "transitive-caller", kind: "transitive" },
      },
      {
        rule_id: "RISK001",
        family: "risk",
        severity: "info",
        file: "src/auth/session.ts",
        line: 1,
        end_line: 1,
        symbol: "",
        message: "high blast radius hub (24 dependents)",
        hint: "request senior review",
        fingerprint: "ffffffffffffffffffffffffffffffff",
        metadata: { dependents: 24 },
      },
    ],
    ...overrides,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("wingbox-quality-gates pure parser, selector, and formatter", () => {
  it("parses locked #102 QualityGateResult JSON payload accurately", () => {
    const res = parseWingboxQualityGateOutput(makeSampleRawPayload());
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;

    const report: QualityGateReport = res.value;
    expect(report.status).toBe("warn");
    expect(report.root).toBe("/repo");
    expect(report.diffRef).toBe("HEAD");
    expect(report.checkedFiles).toEqual(["src/auth/session.ts", "tests/auth/session.test.ts"]);
    expect(report.checksRun).toEqual([
      "arch",
      "surfaces",
      "coverage",
      "wiring",
      "risk",
      "test-integrity",
      "security",
    ]);
    expect(report.metrics.diffSymbolCoverage).toBe(0.75);
    expect(report.metrics.impactSurfaceCoverage).toBe(0.5);
    expect(report.metrics.blastRadiusDirect).toBe(3);
    expect(report.metrics.blastRadiusTransitive).toBe(8);
    expect(report.metrics.findingsByFamily["test-integrity"]).toBe(2);
    expect(report.metrics.elapsedMs).toBe(42.5);
    expect(report.findings).toHaveLength(6);
    expect(report.findings[0]?.ruleId).toBe("SURF004");
    expect(report.findings[0]?.endLine).toBe(45);
    expect(report.findings[0]?.symbol).toBe("verifyToken");
  });

  it("sanitizes policy-weakening advice in ARCH findings and normalizes relative paths", () => {
    const raw = makeSampleRawPayload({
      findings: [
        {
          rule_id: "ARCH002",
          family: "arch",
          severity: "error",
          file: "./src\\domain\\order.ts",
          line: 9,
          end_line: 9,
          symbol: "",
          message: "forbidden cross-layer import",
          hint: "Inject a port or add an explicit `arch.allow` rule.",
          fingerprint: "11111111111111111111111111111111",
          metadata: {},
        },
      ],
    });
    const res = parseWingboxQualityGateOutput(raw);
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;
    expect(res.value.findings[0]?.file).toBe("src/domain/order.ts");
    expect(res.value.findings[0]?.hint).not.toContain("arch.allow");
  });

  it("rejects empty, malformed, and invalid-schema JSON payloads with typed ADTs", () => {
    expect(parseWingboxQualityGateOutput("   ")).toEqual({
      tag: "Err",
      error: { kind: "EmptyOutput" },
    });

    const badJson = parseWingboxQualityGateOutput("{broken");
    expect(badJson.tag).toBe("Err");
    if (badJson.tag === "Err") {
      expect(badJson.error.kind).toBe("InvalidJson");
    }

    const badStatus = parseWingboxQualityGateOutput(makeSampleRawPayload({ status: "bogus" }));
    expect(badStatus.tag).toBe("Err");
    if (badStatus.tag === "Err") {
      expect(badStatus.error.kind).toBe("InvalidSchema");
    }

    const badFamily = parseWingboxQualityGateOutput(
      makeSampleRawPayload({
        findings: [
          {
            rule_id: "X001",
            family: "unknown-family",
            severity: "warning",
            file: "a.ts",
            line: 1,
            end_line: 1,
            symbol: "",
            message: "msg",
            hint: "",
            fingerprint: "abc",
            metadata: {},
          },
        ],
      }),
    );
    expect(badFamily.tag).toBe("Err");
    if (badFamily.tag === "Err") {
      expect(badFamily.error.kind).toBe("InvalidSchema");
    }
  });

  it("formats compact gate: and inspect: hints with family filtering and deterministic severity sort", () => {
    const res = parseWingboxQualityGateOutput(makeSampleRawPayload());
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;

    const gateHints = formatQualityGateHints(res.value, {
      maxFindings: 3,
      families: ["surfaces", "test-integrity"],
    });
    expect(gateHints).toHaveLength(3);
    expect(gateHints[0]).toBe(
      "gate src/auth/session.ts:42: SURF004 (verifyToken) removed exported symbol with 3 active callers; restore export or update callers",
    );
    expect(gateHints[1]).toBe(
      "gate .wingbox/config.yaml:1: TEST002 policy config modified in diff; revert .wingbox/config.yaml",
    );
    expect(gateHints[2]).toBe(
      "gate tests/auth/session.test.ts:18: TEST001 skipped test case added on impact surface; re-enable skipped test",
    );

    const inspectHints = formatQualityGateHints(res.value, {
      maxFindings: 1,
      families: ["coverage"],
      kind: "inspect",
    });
    expect(inspectHints).toEqual([
      "warning src/api/checkout.ts:12: COV002 direct impact-surface caller has 0 covering tests; add unit test for checkout caller",
    ]);
  });

  it("selects ONLY high-signal pre-stop findings (TEST002, SURF004, TEST001, direct COV002) and deduplicates already-covered files", () => {
    const res = parseWingboxQualityGateOutput(makeSampleRawPayload());
    expect(res.tag).toBe("Ok");
    if (res.tag !== "Ok") return;

    const selectedAll = selectHighSignalPreStopFindings(res.value);
    expect(selectedAll.map((f) => `${f.ruleId}:${f.file}`)).toEqual([
      "TEST002:.wingbox/config.yaml",
      "SURF004:src/auth/session.ts",
      "TEST001:tests/auth/session.test.ts",
      "COV002:src/api/checkout.ts",
    ]);

    // When src/api/checkout.ts is already covered by coverage-gaps, COV002 for it is suppressed
    const deduped = selectHighSignalPreStopFindings(res.value, {
      alreadyCoveredFiles: new Set<string>(["./src/api/checkout.ts"]),
    });
    expect(deduped.map((f) => f.ruleId)).toEqual(["TEST002", "SURF004", "TEST001"]);
    expect(formatQualityGateFindingSummary(deduped[1]!)).toBe(
      "src/auth/session.ts:42 SURF004 (verifyToken) removed exported symbol with 3 active callers; restore export or update callers",
    );
  });

  it("caps unrelated caller COV002 findings to 1 highest-signal caller and suppresses them when targeted symbol gaps exist", () => {
    const raw = makeSampleRawPayload({
      findings: [
        {
          rule_id: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/drive/useLinkActions.ts",
          line: 10,
          end_line: 10,
          symbol: "",
          message: "direct caller has 0 covering tests",
          hint: "add test",
          fingerprint: "fp-1",
          metadata: { distance: 1, kind: "direct", callers_count: 2 },
        },
        {
          rule_id: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/drive/useDownload.ts",
          line: 20,
          end_line: 20,
          symbol: "useDownload",
          message: "direct caller has 0 covering tests",
          hint: "add test",
          fingerprint: "fp-2",
          metadata: { distance: 1, kind: "direct", callers_count: 5 },
        },
        {
          rule_id: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/drive/useShare.ts",
          line: 30,
          end_line: 30,
          symbol: "",
          message: "direct caller has 0 covering tests",
          hint: "add test",
          fingerprint: "fp-3",
          metadata: { distance: 1, kind: "direct", callers_count: 1 },
        },
        {
          rule_id: "COV002",
          family: "coverage",
          severity: "warning",
          file: "src/drive/useTrash.ts",
          line: 40,
          end_line: 40,
          symbol: "",
          message: "direct caller has 0 covering tests",
          hint: "add test",
          fingerprint: "fp-4",
          metadata: { distance: 1, kind: "direct", callers_count: 1 },
        },
        {
          rule_id: "SURF004",
          family: "surfaces",
          severity: "error",
          file: "src/drive/useLink.ts",
          line: 5,
          end_line: 5,
          symbol: "useLink",
          message: "exported signature changed",
          hint: "update callers",
          fingerprint: "fp-surf",
          metadata: {},
        },
      ],
    });
    const parsed = parseWingboxQualityGateOutput(raw);
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag !== "Ok") return;

    // Default cap: keeps SURF004 and at most 1 highest-signal unrelated caller (useDownload.ts with symbol + callers_count=5)
    const capped = selectHighSignalPreStopFindings(parsed.value, {
      editedFiles: new Set<string>(["src/drive/useLink.ts"]),
    });
    expect(capped.map((f) => `${f.ruleId}:${f.file}`)).toEqual([
      "SURF004:src/drive/useLink.ts",
      "COV002:src/drive/useDownload.ts",
    ]);

    // When targeted edited-symbol coverage gaps are already present, unrelated caller COV002 are suppressed completely while SURF004 stays
    const suppressed = selectHighSignalPreStopFindings(parsed.value, {
      editedFiles: new Set<string>(["src/drive/useLink.ts"]),
      suppressUnrelatedCov002: true,
    });
    expect(suppressed.map((f) => `${f.ruleId}:${f.file}`)).toEqual([
      "SURF004:src/drive/useLink.ts",
    ]);
  });

  it("builds exact CLI argument lists for default and customized options", () => {
    expect(buildWingboxGateCliArgs()).toEqual([
      "gate",
      "--diff",
      "--format",
      "json",
      "--no-refresh",
    ]);
    expect(
      buildWingboxGateCliArgs({
        diffRef: "origin/main",
        checks: ["surfaces", "coverage", "test-integrity"],
        fromReports: ["coverage/lcov.info"],
        depth: 2,
        strict: true,
        noRefresh: false,
      }),
    ).toEqual([
      "gate",
      "--diff",
      "origin/main",
      "--checks",
      "surfaces,coverage,test-integrity",
      "--from",
      "coverage/lcov.info",
      "--depth",
      "2",
      "--strict",
      "--format",
      "json",
    ]);
    expect(isUnsupportedGateCommandError("wingbox: error: invalid choice: 'gate'")).toBe(true);
    expect(isUnsupportedGateCommandError("unrecognized arguments: gate")).toBe(true);
    expect(isUnsupportedGateCommandError("fatal: not a git repository")).toBe(false);
  });
});

describe("queryWingboxQualityGates CLI runner", () => {
  it("returns MissingGraph without spawning when .wingbox/index.sexp is absent", () => {
    const root = createTempDir("wb-gate-nograph-");
    const res = queryWingboxQualityGates(root);
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error.kind).toBe("MissingGraph");
    }
  });

  it("invokes wingbox gate --diff --format json --no-refresh and parses stdout on exit 0 and --strict exit 1", () => {
    const root = createTempDir("wb-gate-cli-");
    writeWsFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    const argsCapture = join(root, "captured-args.txt");
    const fakeBin = join(root, "fake-wingbox");
    const payload = makeSampleRawPayload();
    writeFileSync(
      fakeBin,
      `#!/bin/sh
printf '%s\n' "$@" > "${argsCapture}"
cat <<'EOF'
${payload}
EOF
if [ "$WINGBOX_TEST_STRICT_EXIT" = "1" ]; then
  exit 1
fi
exit 0
`,
      { mode: 0o755 },
    );

    const okRes = queryWingboxQualityGates(root, { wingboxBin: fakeBin });
    expect(okRes.tag).toBe("Ok");
    if (okRes.tag === "Ok") {
      expect(okRes.value.findings).toHaveLength(6);
    }
    const captured = readFileSync(argsCapture, "utf8").trim().split("\n");
    expect(captured).toEqual(["gate", "--diff", "--format", "json", "--no-refresh"]);

    // Strict mode exiting 1 with valid JSON stdout still returns Ok(report)
    const prevStrictEnv = process.env["WINGBOX_TEST_STRICT_EXIT"];
    process.env["WINGBOX_TEST_STRICT_EXIT"] = "1";
    try {
      const strictRes = queryWingboxQualityGates(root, { wingboxBin: fakeBin, strict: true });
      expect(strictRes.tag).toBe("Ok");
      if (strictRes.tag === "Ok") {
        expect(strictRes.value.status).toBe("warn");
      }
    } finally {
      if (prevStrictEnv === undefined) {
        delete process.env["WINGBOX_TEST_STRICT_EXIT"];
      } else {
        process.env["WINGBOX_TEST_STRICT_EXIT"] = prevStrictEnv;
      }
    }
  });

  it("gracefully returns UnsupportedCommand when older wingbox binary does not support gate", () => {
    const root = createTempDir("wb-gate-oldbin-");
    writeWsFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    const oldBin = join(root, "old-wingbox");
    writeFileSync(
      oldBin,
      `#!/bin/sh
echo "usage: wingbox {build,impact,arch,coverage}" >&2
echo "wingbox: error: argument command: invalid choice: 'gate' (choose from 'build', 'impact', 'arch', 'coverage')" >&2
exit 2
`,
      { mode: 0o755 },
    );

    const res = queryWingboxQualityGates(root, { wingboxBin: oldBin });
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error.kind).toBe("UnsupportedCommand");
    }
  });

  it("enforces bounded timeout and returns Timeout error on hanging binary", () => {
    const root = createTempDir("wb-gate-timeout-");
    writeWsFile(root, ".wingbox/index.sexp", "(code-graph :schema 2)\n");
    const slowBin = join(root, "slow-wingbox");
    writeFileSync(slowBin, "#!/bin/sh\nsleep 5\n", { mode: 0o755 });

    const res = queryWingboxQualityGates(root, { wingboxBin: slowBin, timeoutMs: 150 });
    expect(res.tag).toBe("Err");
    if (res.tag === "Err") {
      expect(res.error.kind).toBe("Timeout");
    }
  });
});
