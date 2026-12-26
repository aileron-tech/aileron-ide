import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Arm,
  type PilotLog,
  type Scorecard,
  type TaskRecord,
  buildScorecard,
  compareRow,
  COST_TOLERANCE,
  describeError,
  escapeHtml,
  None,
  parseArgs,
  parseLog,
  renderHtml,
  renderMarkdown,
  runScorecard,
  Some,
  STANDARD_TOLERANCE,
  summarizeArm,
} from "./pilot-scorecard.ts";

const task = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  accepted: true,
  architectureViolations: 1,
  securityViolations: 1,
  agentRetries: 3,
  reviewerActiveMinutes: 30,
  tests: { kind: "measured", selected: 480, total: 480 },
  inputTokens: 100_000,
  outputTokens: 10_000,
  wallSeconds: 600,
  ...overrides,
});

const log = (arm: Arm, tasks: readonly TaskRecord[]): PilotLog => ({ arm, tasks });

const many = (prefix: string, count: number, overrides: Partial<TaskRecord> = {}): readonly TaskRecord[] =>
  Array.from({ length: count }, (_, index) => task(`${prefix}-${index + 1}`, overrides));

const baselineLog = (): PilotLog => log("baseline", many("B", 6));

const betterVerified = (): PilotLog =>
  log(
    "verified",
    many("V", 6, {
      architectureViolations: 0,
      securityViolations: 0,
      agentRetries: 1,
      reviewerActiveMinutes: 15,
      tests: { kind: "measured", selected: 48, total: 480 },
      inputTokens: 120_000,
      outputTokens: 12_000,
      wallSeconds: 650,
    }),
  );

const rawTask = (t: TaskRecord): Record<string, unknown> => ({
  id: t.id,
  accepted: t.accepted,
  architecture_violations: t.architectureViolations,
  security_violations: t.securityViolations,
  agent_retries: t.agentRetries,
  reviewer_active_minutes: t.reviewerActiveMinutes,
  ...(t.tests.kind === "measured" ? { tests_selected: t.tests.selected, tests_total: t.tests.total } : {}),
  input_tokens: t.inputTokens,
  output_tokens: t.outputTokens,
  wall_seconds: t.wallSeconds,
});

const rawLog = (arm: Arm, tasks: readonly TaskRecord[]): Record<string, unknown> => ({
  schema: "aileron-pilot-log/1",
  arm,
  tasks: tasks.map(rawTask),
});

const decisionOf = (baseline: PilotLog, verified: PilotLog, minTasks = 5): Scorecard =>
  buildScorecard(baseline, verified, minTasks);

describe("parseLog", () => {
  test("accepts a valid log and keeps every field", () => {
    const parsed = parseLog(rawLog("baseline", [task("A-1", { tests: { kind: "not-recorded" } })]), "baseline", "baseline.json");
    expect(parsed.tag).toBe("Ok");
    if (parsed.tag === "Ok") {
      expect(parsed.value.tasks).toHaveLength(1);
      expect(parsed.value.tasks[0]?.tests.kind).toBe("not-recorded");
      expect(parsed.value.tasks[0]?.inputTokens).toBe(100_000);
    }
  });

  test("accepts a log with no tasks", () => {
    expect(parseLog({ tasks: [] }, "verified", "verified.json").tag).toBe("Ok");
  });

  test("rejects a non-object, a missing tasks array, a foreign schema and the wrong arm", () => {
    const kinds = [
      parseLog([], "baseline", "b.json"),
      parseLog({}, "baseline", "b.json"),
      parseLog({ schema: "other/9", tasks: [] }, "baseline", "b.json"),
      parseLog({ arm: "verified", tasks: [] }, "baseline", "b.json"),
    ].map((result) => (result.tag === "Err" ? result.error.kind : "Ok"));
    expect(kinds).toEqual(["NotAnObject", "MissingTasks", "UnsupportedSchema", "ArmMismatch"]);
  });

  test("names the task and the field of an invalid value", () => {
    const bad = { ...rawTask(task("A-1")), agent_retries: -1 };
    const parsed = parseLog({ tasks: [rawTask(task("A-0")), bad] }, "baseline", "b.json");
    expect(parsed.tag).toBe("Err");
    if (parsed.tag === "Err") {
      expect(parsed.error).toMatchObject({ kind: "InvalidTask", index: 1, field: "agent_retries" });
      expect(describeError(parsed.error)).toContain('task #2, field "agent_retries"');
    }
  });

  test("rejects fractional counts, a lone test field, selected above total and duplicate ids", () => {
    const base = rawTask(task("A-1"));
    const cases: readonly [string, Record<string, unknown>][] = [
      ["architecture_violations", { ...base, architecture_violations: 1.5 }],
      ["tests_total", (({ tests_total: _total, ...rest }) => rest)(base)],
      ["tests_selected", { ...base, tests_selected: 481 }],
      ["accepted", { ...base, accepted: "yes" }],
      ["id", { ...base, id: " " }],
    ];
    for (const [field, value] of cases) {
      const parsed = parseLog({ tasks: [value] }, "baseline", "b.json");
      expect(parsed.tag === "Err" && parsed.error.kind === "InvalidTask" ? parsed.error.field : "Ok").toBe(field);
    }
    const twice = parseLog({ tasks: [base, base] }, "baseline", "b.json");
    expect(twice.tag === "Err" ? twice.error.kind : "Ok").toBe("DuplicateTaskId");
  });
});

describe("summarizeArm", () => {
  test("computes per-task and per-accepted-task values", () => {
    const summary = summarizeArm(
      log("baseline", [
        task("1", { accepted: true, reviewerActiveMinutes: 10, inputTokens: 1000, outputTokens: 500, wallSeconds: 100 }),
        task("2", { accepted: false, reviewerActiveMinutes: 20, inputTokens: 3000, outputTokens: 500, wallSeconds: 300 }),
      ]),
    );
    expect(summary.tasks).toBe(2);
    expect(summary.accepted).toBe(1);
    expect(summary.acceptancePct).toBe(50);
    expect(summary.reviewerMinutesPerAccepted).toEqual(Some(30));
    expect(summary.tokensPerAccepted).toEqual(Some(5000));
    expect(summary.wallSecondsPerAccepted).toEqual(Some(400));
    expect(summary.architectureViolationsPerTask).toEqual(Some(1));
    expect(summary.testSelectionPct).toEqual(Some(100));
  });

  test("has no per-accepted values when nothing was accepted", () => {
    const summary = summarizeArm(log("verified", many("V", 3, { accepted: false })));
    expect(summary.reviewerMinutesPerAccepted).toEqual(None());
    expect(summary.tokensPerAccepted).toEqual(None());
    expect(summary.retriesPerTask).toEqual(Some(3));
  });

  test("weights the test share by the number of tests", () => {
    const summary = summarizeArm(
      log("verified", [
        task("1", { tests: { kind: "measured", selected: 10, total: 100 } }),
        task("2", { tests: { kind: "measured", selected: 90, total: 300 } }),
        task("3", { tests: { kind: "not-recorded" } }),
      ]),
    );
    expect(summary.testSelectionPct).toEqual(Some(25));
  });
});

describe("compareRow", () => {
  test("classifies by the tolerance", () => {
    const verdict = (from: number, to: number, tolerance = STANDARD_TOLERANCE) =>
      compareRow("m", "", Some(from), Some(to), tolerance).verdict;
    expect(verdict(100, 89)).toBe("improved");
    expect(verdict(100, 95)).toBe("flat");
    expect(verdict(100, 110)).toBe("regressed");
    expect(verdict(100, 120, COST_TOLERANCE)).toBe("flat");
    expect(verdict(100, 125, COST_TOLERANCE)).toBe("regressed");
  });

  test("handles a baseline of zero and missing values", () => {
    expect(compareRow("m", "", Some(0), Some(0), STANDARD_TOLERANCE).verdict).toBe("flat");
    const fromZero = compareRow("m", "", Some(0), Some(2), STANDARD_TOLERANCE);
    expect(fromZero.verdict).toBe("regressed");
    expect(fromZero.deltaPct).toEqual(None());
    expect(compareRow("m", "", None(), Some(2), STANDARD_TOLERANCE).verdict).toBe("not-comparable");
  });
});

describe("decision", () => {
  test("Expand when at least three metrics improve and none regresses", () => {
    const card = decisionOf(baselineLog(), betterVerified());
    expect(card.result.decision).toBe("Expand");
    expect(card.result.improved).toBe(4);
    expect(card.result.regressed).toBe(0);
    expect(card.metrics.find((m) => m.id === "tokens-and-time")?.verdict).toBe("flat");
  });

  test("Refine when metrics are mixed", () => {
    const verified = log("verified", many("V", 6, { reviewerActiveMinutes: 60, agentRetries: 1, architectureViolations: 0, securityViolations: 0 }));
    const card = decisionOf(baselineLog(), verified);
    expect(card.result.decision).toBe("Refine");
    expect(card.result.regressed).toBeGreaterThan(0);
    expect(card.result.reasons.join(" ")).toContain("Regressed: Reviewer active minutes per accepted task.");
  });

  test("Pause when no verified task was accepted", () => {
    const card = decisionOf(baselineLog(), log("verified", many("V", 6, { accepted: false })));
    expect(card.result.decision).toBe("Pause");
    expect(card.result.guardrails.find((g) => g.id === "G1")?.passed).toBe(false);
    expect(card.result.reasons[0]).toContain("None of the 6 verified tasks was accepted");
  });

  test("Pause when the verified log holds no task", () => {
    const card = decisionOf(baselineLog(), log("verified", []));
    expect(card.result.decision).toBe("Pause");
    expect(card.result.reasons[0]).toContain("no task");
  });

  test("Pause when violations per task rise", () => {
    const verified = log("verified", many("V", 6, { securityViolations: 3, agentRetries: 0, reviewerActiveMinutes: 5 }));
    const card = decisionOf(baselineLog(), verified);
    expect(card.result.decision).toBe("Pause");
    expect(card.result.guardrails.find((g) => g.id === "G2")?.passed).toBe(false);
  });

  test("Pause when the acceptance rate drops by 20 points or more", () => {
    const verified = log("verified", [...many("V", 3), ...many("W", 3, { accepted: false })]);
    const card = decisionOf(baselineLog(), verified);
    expect(card.result.guardrails.find((g) => g.id === "G3")?.passed).toBe(false);
    expect(card.result.decision).toBe("Pause");
  });

  test("Refine, not Expand, on a sample below the minimum", () => {
    const card = decisionOf(log("baseline", many("B", 3)), log("verified", many("V", 3, { architectureViolations: 0, securityViolations: 0, agentRetries: 0, reviewerActiveMinutes: 5 })));
    expect(card.result.decision).toBe("Refine");
    expect(card.result.reasons.join(" ")).toContain("fewer than 5 tasks");
    expect(decisionOf(log("baseline", many("B", 3)), log("verified", many("V", 3, { architectureViolations: 0, securityViolations: 0, agentRetries: 0, reviewerActiveMinutes: 5 })), 3).result.decision).toBe("Expand");
  });

  test("Refine when the baseline has no accepted task to compare with", () => {
    const card = decisionOf(log("baseline", many("B", 6, { accepted: false })), betterVerified());
    expect(card.result.decision).toBe("Refine");
    expect(card.result.reasons.join(" ")).toContain("baseline has no accepted task");
  });

  test("the baseline without test selection counts as a full run", () => {
    const baseline = log("baseline", many("B", 6, { tests: { kind: "not-recorded" } }));
    const card = decisionOf(baseline, betterVerified());
    const row = card.metrics.find((m) => m.id === "test-selection")?.rows[0];
    expect(row?.baseline).toEqual(Some(100));
    expect(row?.verified).toEqual(Some(10));
    expect(renderMarkdown(card, meta)).toContain("100 percent of the tests");
  });
});

const meta = {
  title: "Pilot Decision Memo",
  date: "2026-12-20",
  baselineFile: "baseline.json",
  verifiedFile: "verified.json",
  baselineSha256: "a".repeat(64),
  verifiedSha256: "b".repeat(64),
};

describe("rendering", () => {
  test("the HTML memo is offline, escaped and shows the five metrics and the decision", () => {
    const card = decisionOf(baselineLog(), betterVerified());
    const html = renderHtml(card, { ...meta, title: "Pilot <b>1</b> & more" });
    expect(html).toContain("Pilot &lt;b&gt;1&lt;/b&gt; &amp; more");
    expect(html).not.toContain("<b>1</b>");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/url\(|@import/i);
    expect(html).toContain('<div class="decision Expand">');
    for (const title of ["Architecture violations per task", "Security violations per task", "Retries per task", "Active minutes per accepted task", "Tests run, share of all tests", "Tokens per accepted task", "Wall seconds per accepted task"]) {
      expect(html).toContain(title);
    }
    expect(html).toContain("-100.0%");
  });

  test("the zero-accepted case renders as Pause with n/a values", () => {
    const card = decisionOf(baselineLog(), log("verified", many("V", 4, { accepted: false })));
    const html = renderHtml(card, meta);
    expect(html).toContain('<div class="decision Pause">');
    expect(html).toContain("n/a");
    const markdown = renderMarkdown(card, meta);
    expect(markdown).toContain("## Decision: Pause");
    expect(markdown).toContain("not comparable");
  });

  test("the Markdown memo has a table row per metric and escapes pipes in the title", () => {
    const card = decisionOf(baselineLog(), betterVerified());
    const markdown = renderMarkdown(card, { ...meta, title: "A | B" });
    expect(markdown.startsWith("# A \\| B\n")).toBe(true);
    expect(markdown.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| Metric"))).toHaveLength(7);
    expect(markdown).toContain("sha256 aaaaaaaaaaaaaaaa");
    expect(markdown).not.toMatch(/[^\x00-\x7F]/);
  });

  test("escapeHtml escapes the five characters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

describe("command line", () => {
  test("parseArgs requires both logs and validates the numbers", () => {
    expect(parseArgs([], "2026-12-20").tag).toBe("Err");
    expect(parseArgs(["--baseline", "b.json"], "2026-12-20").tag).toBe("Err");
    expect(parseArgs(["--baseline", "b", "--verified", "v", "--min-tasks", "0"], "2026-12-20").tag).toBe("Err");
    expect(parseArgs(["--baseline", "b", "--verified", "v", "--date", "yesterday"], "2026-12-20").tag).toBe("Err");
    expect(parseArgs(["--baseline", "b", "--verified", "v", "--bogus", "1"], "2026-12-20").tag).toBe("Err");
    const ok = parseArgs(["--baseline", "b", "--verified", "v"], "2026-12-20");
    expect(ok.tag === "Ok" ? [ok.value.minTasks, ok.value.date, ok.value.title] : []).toEqual([5, "2026-12-20", "Pilot Decision Memo"]);
  });

  test("runScorecard reads two logs and writes both memos", () => {
    const folder = mkdtempSync(join(tmpdir(), "scorecard-"));
    try {
      writeFileSync(join(folder, "baseline.json"), JSON.stringify(rawLog("baseline", baselineLog().tasks)));
      writeFileSync(join(folder, "verified.json"), JSON.stringify(rawLog("verified", betterVerified().tasks)));
      const outcome = runScorecard(
        ["--baseline", join(folder, "baseline.json"), "--verified", join(folder, "verified.json"), "--out", join(folder, "memo"), "--date", "2026-12-20"],
        "2026-01-01",
      );
      expect(outcome.tag).toBe("Ok");
      const html = readFileSync(join(folder, "memo", "pilot-decision-memo.html"), "utf8");
      const markdown = readFileSync(join(folder, "memo", "pilot-decision-memo.md"), "utf8");
      expect(html).toContain("2026-12-20");
      expect(html).toContain('class="decision Expand"');
      expect(markdown).toContain("## Decision: Expand");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("runScorecard reports a missing file, bad JSON and a log of the wrong arm without writing", () => {
    const folder = mkdtempSync(join(tmpdir(), "scorecard-"));
    try {
      writeFileSync(join(folder, "bad.json"), "{ nope");
      writeFileSync(join(folder, "verified.json"), JSON.stringify(rawLog("verified", betterVerified().tasks)));
      const run = (baseline: string): string => {
        const outcome = runScorecard(["--baseline", baseline, "--verified", join(folder, "verified.json"), "--out", join(folder, "memo")], "2026-12-20");
        return outcome.tag === "Err" ? outcome.error.kind : "Ok";
      };
      expect(run(join(folder, "missing.json"))).toBe("Unreadable");
      expect(run(join(folder, "bad.json"))).toBe("InvalidJson");
      expect(run(join(folder, "verified.json"))).toBe("ArmMismatch");
      expect(existsSync(join(folder, "memo"))).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
