#!/usr/bin/env bun
/**
 * Pilot scorecard: compares the task logs of a baseline arm and a verified arm and writes a one-page decision memo
 * (`pilot-decision-memo.html` and `pilot-decision-memo.md`) with the decision Expand, Refine or Pause.
 *
 * Usage:
 *   bun pilot-scorecard.ts --baseline baseline.json --verified verified.json [--out DIR]
 *                          [--title TEXT] [--min-tasks N] [--date YYYY-MM-DD]
 *
 * Log format (`aileron-pilot-log/1`): { "schema": "aileron-pilot-log/1", "arm": "baseline", "tasks": [ {
 *   "id": "PRJ-101", "accepted": true, "architecture_violations": 0, "security_violations": 0, "agent_retries": 1,
 *   "reviewer_active_minutes": 14, "tests_selected": 12, "tests_total": 480,
 *   "input_tokens": 91000, "output_tokens": 6200, "wall_seconds": 380 } ] }
 * `schema`, `arm`, `tests_selected` and `tests_total` are optional; the two test fields come together.
 *
 * Domain functions are pure and return Result values; only the functions at the end touch the file system.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

// ---------- ADTs ----------

export type Result<E, T> =
  | { readonly tag: "Ok"; readonly value: T }
  | { readonly tag: "Err"; readonly error: E };

export const Ok = <E, T>(value: T): Result<E, T> => ({ tag: "Ok", value });
export const Err = <E, T>(error: E): Result<E, T> => ({ tag: "Err", error });

export type Option<T> = { readonly tag: "Some"; readonly value: T } | { readonly tag: "None" };

export const Some = <T>(value: T): Option<T> => ({ tag: "Some", value });
export const None = <T>(): Option<T> => ({ tag: "None" });

const flatMap = <E, T, U>(result: Result<E, T>, fn: (value: T) => Result<E, U>): Result<E, U> =>
  result.tag === "Ok" ? fn(result.value) : result;

const mapOption = <T, U>(option: Option<T>, fn: (value: T) => U): Option<U> =>
  option.tag === "Some" ? Some(fn(option.value)) : None<U>();

// ---------- Model ----------

export type Arm = "baseline" | "verified";

export const LOG_SCHEMA = "aileron-pilot-log/1";

export type TestSelection =
  | { readonly kind: "measured"; readonly selected: number; readonly total: number }
  | { readonly kind: "not-recorded" };

export interface TaskRecord {
  readonly id: string;
  readonly accepted: boolean;
  readonly architectureViolations: number;
  readonly securityViolations: number;
  readonly agentRetries: number;
  readonly reviewerActiveMinutes: number;
  readonly tests: TestSelection;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly wallSeconds: number;
}

export interface PilotLog {
  readonly arm: Arm;
  readonly tasks: readonly TaskRecord[];
}

export type LogError =
  | { readonly kind: "InvalidJson"; readonly source: string; readonly message: string }
  | { readonly kind: "NotAnObject"; readonly source: string }
  | { readonly kind: "UnsupportedSchema"; readonly source: string; readonly schema: string }
  | { readonly kind: "ArmMismatch"; readonly source: string; readonly expected: Arm; readonly found: string }
  | { readonly kind: "MissingTasks"; readonly source: string }
  | { readonly kind: "InvalidTask"; readonly source: string; readonly index: number; readonly field: string; readonly problem: string }
  | { readonly kind: "DuplicateTaskId"; readonly source: string; readonly id: string }
  | { readonly kind: "Unreadable"; readonly path: string; readonly message: string }
  | { readonly kind: "WriteFailed"; readonly path: string; readonly message: string }
  | { readonly kind: "Usage"; readonly message: string };

export const describeError = (error: LogError): string => {
  switch (error.kind) {
    case "InvalidJson":
      return `${error.source}: not valid JSON (${error.message})`;
    case "NotAnObject":
      return `${error.source}: the top level must be a JSON object with a "tasks" array`;
    case "UnsupportedSchema":
      return `${error.source}: schema "${error.schema}" is not supported, expected "${LOG_SCHEMA}"`;
    case "ArmMismatch":
      return `${error.source}: the log says arm "${error.found}" but it was given as the ${error.expected} log`;
    case "MissingTasks":
      return `${error.source}: "tasks" must be an array`;
    case "InvalidTask":
      return `${error.source}: task #${error.index + 1}, field "${error.field}": ${error.problem}`;
    case "DuplicateTaskId":
      return `${error.source}: task id "${error.id}" appears twice`;
    case "Unreadable":
      return `cannot read ${error.path}: ${error.message}`;
    case "WriteFailed":
      return `cannot write ${error.path}: ${error.message}`;
    case "Usage":
      return error.message;
  }
};

// ---------- Parsing (pure) ----------

type JsonRecord = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface FieldContext {
  readonly source: string;
  readonly index: number;
}

const invalid = <T>(ctx: FieldContext, field: string, problem: string): Result<LogError, T> =>
  Err({ kind: "InvalidTask", source: ctx.source, index: ctx.index, field, problem });

const readCount = (record: JsonRecord, field: string, ctx: FieldContext): Result<LogError, number> => {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value)) return invalid(ctx, field, "expected a number");
  if (value < 0) return invalid(ctx, field, "must not be negative");
  return Ok(value);
};

const readIntegerCount = (record: JsonRecord, field: string, ctx: FieldContext): Result<LogError, number> =>
  flatMap(readCount(record, field, ctx), (value) =>
    Number.isInteger(value) ? Ok(value) : invalid(ctx, field, "expected a whole number"),
  );

const readTestSelection = (record: JsonRecord, ctx: FieldContext): Result<LogError, TestSelection> => {
  const hasSelected = record["tests_selected"] !== undefined;
  const hasTotal = record["tests_total"] !== undefined;
  if (!hasSelected && !hasTotal) return Ok({ kind: "not-recorded" });
  if (hasSelected !== hasTotal) {
    return invalid(ctx, hasSelected ? "tests_total" : "tests_selected", "tests_selected and tests_total come together");
  }
  return flatMap(readIntegerCount(record, "tests_selected", ctx), (selected) =>
    flatMap(readIntegerCount(record, "tests_total", ctx), (total) =>
      selected > total
        ? invalid<TestSelection>(ctx, "tests_selected", "must not exceed tests_total")
        : Ok<LogError, TestSelection>({ kind: "measured", selected, total }),
    ),
  );
};

export const parseTask = (raw: unknown, ctx: FieldContext): Result<LogError, TaskRecord> => {
  if (!isRecord(raw)) return invalid(ctx, "(task)", "expected an object");
  const id = raw["id"];
  if (typeof id !== "string" || id.trim().length === 0) return invalid(ctx, "id", "expected a non-empty string");
  const accepted = raw["accepted"];
  if (typeof accepted !== "boolean") return invalid(ctx, "accepted", "expected true or false");
  return flatMap(readIntegerCount(raw, "architecture_violations", ctx), (architectureViolations) =>
    flatMap(readIntegerCount(raw, "security_violations", ctx), (securityViolations) =>
      flatMap(readIntegerCount(raw, "agent_retries", ctx), (agentRetries) =>
        flatMap(readCount(raw, "reviewer_active_minutes", ctx), (reviewerActiveMinutes) =>
          flatMap(readTestSelection(raw, ctx), (tests) =>
            flatMap(readCount(raw, "input_tokens", ctx), (inputTokens) =>
              flatMap(readCount(raw, "output_tokens", ctx), (outputTokens) =>
                flatMap(readCount(raw, "wall_seconds", ctx), (wallSeconds) =>
                  Ok<LogError, TaskRecord>({
                    id: id.trim(),
                    accepted,
                    architectureViolations,
                    securityViolations,
                    agentRetries,
                    reviewerActiveMinutes,
                    tests,
                    inputTokens,
                    outputTokens,
                    wallSeconds,
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
};

const collectTasks = (items: readonly unknown[], source: string): Result<LogError, readonly TaskRecord[]> =>
  items.reduce<Result<LogError, readonly TaskRecord[]>>(
    (acc, item, index) =>
      flatMap(acc, (done) => {
        const parsed = parseTask(item, { source, index });
        if (parsed.tag === "Err") return parsed;
        if (done.some((task) => task.id === parsed.value.id)) {
          return Err({ kind: "DuplicateTaskId", source, id: parsed.value.id });
        }
        return Ok([...done, parsed.value]);
      }),
    Ok([]),
  );

/** Validate a parsed JSON document as the log of `expected`. */
export const parseLog = (raw: unknown, expected: Arm, source: string): Result<LogError, PilotLog> => {
  if (!isRecord(raw)) return Err({ kind: "NotAnObject", source });
  const schema = raw["schema"];
  if (schema !== undefined && schema !== LOG_SCHEMA) {
    return Err({ kind: "UnsupportedSchema", source, schema: String(schema) });
  }
  const arm = raw["arm"];
  if (arm !== undefined && arm !== expected) return Err({ kind: "ArmMismatch", source, expected, found: String(arm) });
  const tasks = raw["tasks"];
  if (!Array.isArray(tasks)) return Err({ kind: "MissingTasks", source });
  return flatMap(collectTasks(tasks as readonly unknown[], source), (parsed) => Ok({ arm: expected, tasks: parsed }));
};

// ---------- Metrics (pure) ----------

export interface ArmSummary {
  readonly arm: Arm;
  readonly tasks: number;
  readonly accepted: number;
  readonly acceptancePct: number;
  readonly architectureViolationsPerTask: Option<number>;
  readonly securityViolationsPerTask: Option<number>;
  readonly retriesPerTask: Option<number>;
  readonly reviewerMinutesPerAccepted: Option<number>;
  /** Selected tests divided by all tests over the tasks that recorded both; as a percentage. */
  readonly testSelectionPct: Option<number>;
  readonly tokensPerAccepted: Option<number>;
  readonly wallSecondsPerAccepted: Option<number>;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

const ratio = (numerator: number, denominator: number): Option<number> =>
  denominator > 0 ? Some(numerator / denominator) : None<number>();

export const summarizeArm = (log: PilotLog): ArmSummary => {
  const tasks = log.tasks;
  const accepted = tasks.filter((task) => task.accepted).length;
  const measured = tasks.flatMap((task) => (task.tests.kind === "measured" ? [task.tests] : []));
  return {
    arm: log.arm,
    tasks: tasks.length,
    accepted,
    acceptancePct: tasks.length > 0 ? (100 * accepted) / tasks.length : 0,
    architectureViolationsPerTask: ratio(sum(tasks.map((t) => t.architectureViolations)), tasks.length),
    securityViolationsPerTask: ratio(sum(tasks.map((t) => t.securityViolations)), tasks.length),
    retriesPerTask: ratio(sum(tasks.map((t) => t.agentRetries)), tasks.length),
    reviewerMinutesPerAccepted: ratio(sum(tasks.map((t) => t.reviewerActiveMinutes)), accepted),
    testSelectionPct: mapOption(
      ratio(sum(measured.map((m) => m.selected)), sum(measured.map((m) => m.total))),
      (share) => 100 * share,
    ),
    tokensPerAccepted: ratio(sum(tasks.map((t) => t.inputTokens + t.outputTokens)), accepted),
    wallSecondsPerAccepted: ratio(sum(tasks.map((t) => t.wallSeconds)), accepted),
  };
};

export type Verdict = "improved" | "flat" | "regressed" | "not-comparable";

export interface Tolerance {
  /** A fall of at least this many percent counts as an improvement. */
  readonly improvePct: number;
  /** A rise of at least this many percent counts as a regression. */
  readonly regressPct: number;
}

export const STANDARD_TOLERANCE: Tolerance = { improvePct: 10, regressPct: 10 };
/** Verification costs tokens and time: a rise up to 25 percent is tolerated. */
export const COST_TOLERANCE: Tolerance = { improvePct: 10, regressPct: 25 };
export const MAX_ACCEPTANCE_DROP_POINTS = 20;
export const DEFAULT_MIN_TASKS = 5;
export const EXPAND_MIN_IMPROVED = 3;

export interface MetricRow {
  readonly label: string;
  readonly unit: string;
  readonly baseline: Option<number>;
  readonly verified: Option<number>;
  /** None when the baseline is 0 and the verified value is not, or when a value is missing. */
  readonly deltaPct: Option<number>;
  readonly verdict: Verdict;
}

export const compareRow = (
  label: string,
  unit: string,
  baseline: Option<number>,
  verified: Option<number>,
  tolerance: Tolerance,
): MetricRow => {
  if (baseline.tag === "None" || verified.tag === "None") {
    return { label, unit, baseline, verified, deltaPct: None(), verdict: "not-comparable" };
  }
  const [from, to] = [baseline.value, verified.value];
  if (from === 0) {
    return { label, unit, baseline, verified, deltaPct: to === 0 ? Some(0) : None(), verdict: to === 0 ? "flat" : "regressed" };
  }
  const pct = (100 * (to - from)) / from;
  const verdict: Verdict = pct <= -tolerance.improvePct ? "improved" : pct >= tolerance.regressPct ? "regressed" : "flat";
  return { label, unit, baseline, verified, deltaPct: Some(pct), verdict };
};

export type MetricId = "violations" | "retries" | "reviewer-minutes" | "test-selection" | "tokens-and-time";

export interface MetricResult {
  readonly id: MetricId;
  readonly title: string;
  readonly rows: readonly MetricRow[];
  readonly verdict: Verdict;
}

const combineVerdicts = (rows: readonly MetricRow[]): Verdict => {
  const comparable = rows.filter((row) => row.verdict !== "not-comparable");
  if (comparable.length === 0) return "not-comparable";
  if (comparable.some((row) => row.verdict === "regressed")) return "regressed";
  return comparable.some((row) => row.verdict === "improved") ? "improved" : "flat";
};

const metric = (id: MetricId, title: string, rows: readonly MetricRow[]): MetricResult => ({
  id,
  title,
  rows,
  verdict: combineVerdicts(rows),
});

/** Without a recorded selection the baseline ran the whole suite: 100 percent. */
export const baselineAssumesFullSuite = (baseline: ArmSummary): boolean => baseline.testSelectionPct.tag === "None";

export const compareArms = (baseline: ArmSummary, verified: ArmSummary): readonly MetricResult[] => [
  metric("violations", "Architecture and security violations per task", [
    compareRow("Architecture violations per task", "", baseline.architectureViolationsPerTask, verified.architectureViolationsPerTask, STANDARD_TOLERANCE),
    compareRow("Security violations per task", "", baseline.securityViolationsPerTask, verified.securityViolationsPerTask, STANDARD_TOLERANCE),
  ]),
  metric("retries", "Agent retries per task", [
    compareRow("Retries per task", "", baseline.retriesPerTask, verified.retriesPerTask, STANDARD_TOLERANCE),
  ]),
  metric("reviewer-minutes", "Reviewer active minutes per accepted task", [
    compareRow("Active minutes per accepted task", "min", baseline.reviewerMinutesPerAccepted, verified.reviewerMinutesPerAccepted, STANDARD_TOLERANCE),
  ]),
  metric("test-selection", "Share of tests selected as affected", [
    compareRow(
      "Tests run, share of all tests",
      "%",
      baselineAssumesFullSuite(baseline) ? Some(100) : baseline.testSelectionPct,
      verified.testSelectionPct,
      STANDARD_TOLERANCE,
    ),
  ]),
  metric("tokens-and-time", "Token and time delta per accepted task", [
    compareRow("Tokens per accepted task", "", baseline.tokensPerAccepted, verified.tokensPerAccepted, COST_TOLERANCE),
    compareRow("Wall seconds per accepted task", "s", baseline.wallSecondsPerAccepted, verified.wallSecondsPerAccepted, COST_TOLERANCE),
  ]),
];

// ---------- Decision (pure) ----------

export type Decision = "Expand" | "Refine" | "Pause";

export interface Guardrail {
  readonly id: string;
  readonly description: string;
  readonly passed: boolean;
}

export interface DecisionResult {
  readonly decision: Decision;
  readonly reasons: readonly string[];
  readonly guardrails: readonly Guardrail[];
  readonly improved: number;
  readonly regressed: number;
}

export interface Scorecard {
  readonly baseline: ArmSummary;
  readonly verified: ArmSummary;
  readonly metrics: readonly MetricResult[];
  readonly result: DecisionResult;
  readonly minTasks: number;
}

export const decide = (
  baseline: ArmSummary,
  verified: ArmSummary,
  metrics: readonly MetricResult[],
  minTasks: number,
): DecisionResult => {
  const improved = metrics.filter((m) => m.verdict === "improved").length;
  const regressed = metrics.filter((m) => m.verdict === "regressed").length;
  const violations = metrics.find((m) => m.id === "violations");
  const guardrails: readonly Guardrail[] = [
    { id: "G1", description: "The verified arm has at least one accepted task.", passed: verified.accepted > 0 },
    {
      id: "G2",
      description: "Architecture and security violations per task did not rise by 10 percent or more.",
      passed: violations === undefined || violations.verdict !== "regressed",
    },
    {
      id: "G3",
      description: `The acceptance rate fell by less than ${MAX_ACCEPTANCE_DROP_POINTS} points against the baseline.`,
      passed: baseline.tasks === 0 || baseline.acceptancePct - verified.acceptancePct < MAX_ACCEPTANCE_DROP_POINTS,
    },
  ];
  const pause = (reasons: readonly string[]): DecisionResult => ({ decision: "Pause", reasons, guardrails, improved, regressed });
  if (verified.tasks === 0) return pause(["The verified log holds no task: there is no evidence to expand on."]);
  if (verified.accepted === 0) {
    return pause([
      `None of the ${verified.tasks} verified tasks was accepted by a reviewer.`,
      "Find why every change was rejected before the next run; per-task cost cannot be computed without an accepted task.",
    ]);
  }
  const failed = guardrails.filter((guardrail) => !guardrail.passed);
  if (failed.length > 0) return pause(failed.map((guardrail) => `Guardrail ${guardrail.id} failed: ${guardrail.description}`));
  const reasons: string[] = [`${improved} of 5 metrics improved and ${regressed} regressed.`];
  const refine = (extra: readonly string[]): DecisionResult => ({
    decision: "Refine",
    reasons: [...reasons, ...extra],
    guardrails,
    improved,
    regressed,
  });
  if (baseline.accepted === 0) return refine(["The baseline has no accepted task, so per-task values cannot be compared."]);
  if (Math.min(baseline.tasks, verified.tasks) < minTasks) {
    return refine([`An arm has fewer than ${minTasks} tasks; the sample is too small to expand.`]);
  }
  if (improved >= EXPAND_MIN_IMPROVED && regressed === 0) {
    return { decision: "Expand", reasons, guardrails, improved, regressed };
  }
  const weak = metrics.filter((m) => m.verdict === "regressed").map((m) => `Regressed: ${m.title}.`);
  return refine(weak.length > 0 ? weak : [`Fewer than ${EXPAND_MIN_IMPROVED} metrics improved.`]);
};

export const buildScorecard = (baselineLog: PilotLog, verifiedLog: PilotLog, minTasks: number): Scorecard => {
  const baseline = summarizeArm(baselineLog);
  const verified = summarizeArm(verifiedLog);
  const metrics = compareArms(baseline, verified);
  return { baseline, verified, metrics, result: decide(baseline, verified, metrics, minTasks), minTasks };
};

// ---------- Rendering (pure) ----------

export interface MemoMeta {
  readonly title: string;
  readonly date: string;
  readonly baselineFile: string;
  readonly verifiedFile: string;
  readonly baselineSha256: string;
  readonly verifiedSha256: string;
}

const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  const digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
  return value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
};

const formatOption = (option: Option<number>, unit: string): string =>
  option.tag === "None" ? "n/a" : `${formatNumber(option.value)}${unit === "%" ? "%" : unit.length > 0 ? ` ${unit}` : ""}`;

const formatDelta = (row: MetricRow): string => {
  if (row.deltaPct.tag === "Some") {
    const pct = row.deltaPct.value;
    return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
  }
  return row.verdict === "regressed" ? "new (baseline 0)" : "n/a";
};

const VERDICT_TEXT: Readonly<Record<Verdict, string>> = {
  improved: "improved",
  flat: "unchanged",
  regressed: "regressed",
  "not-comparable": "not comparable",
};

export const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const escapeMarkdownCell = (text: string): string => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

const armLine = (summary: ArmSummary): string =>
  `${summary.tasks} tasks, ${summary.accepted} accepted (${formatNumber(summary.acceptancePct)}%)`;

const assumptions = (card: Scorecard): readonly string[] => [
  "Violations and retries are per attempted task. Reviewer minutes, tokens and wall time are totals of all tasks divided by accepted tasks, so rejected work counts as cost.",
  "A change of 10 percent or more counts as improved or regressed; for tokens and wall time a rise is tolerated up to 25 percent.",
  `Expand needs ${EXPAND_MIN_IMPROVED} improved metrics, none regressed, no failed guardrail and at least ${card.minTasks} tasks per arm.`,
  ...(baselineAssumesFullSuite(card.baseline) ? ["The baseline log records no test selection: the baseline is taken to run 100 percent of the tests."] : []),
];

export const renderMarkdown = (card: Scorecard, meta: MemoMeta): string => {
  const lines: string[] = [
    `# ${escapeMarkdownCell(meta.title)}`,
    "",
    `Date: ${meta.date}`,
    "",
    `## Decision: ${card.result.decision}`,
    "",
    ...card.result.reasons.map((reason) => `- ${reason}`),
    "",
    `- Baseline: ${armLine(card.baseline)}`,
    `- Verified: ${armLine(card.verified)}`,
    "",
    "## Metrics",
    "",
    "| Metric | Baseline | Verified | Delta | Result |",
    "|---|---:|---:|---:|---|",
  ];
  for (const metricResult of card.metrics) {
    for (const row of metricResult.rows) {
      lines.push(
        `| ${escapeMarkdownCell(row.label)} | ${formatOption(row.baseline, row.unit)} | ${formatOption(row.verified, row.unit)} | ${formatDelta(row)} | ${VERDICT_TEXT[row.verdict]} |`,
      );
    }
  }
  lines.push("", "## Guardrails", "");
  for (const guardrail of card.result.guardrails) {
    lines.push(`- ${guardrail.id}: ${guardrail.description} ${guardrail.passed ? "Passed." : "Failed."}`);
  }
  lines.push("", "## Method", "", ...assumptions(card).map((line) => `- ${line}`));
  lines.push(
    "",
    "## Inputs",
    "",
    `- Baseline: ${escapeMarkdownCell(meta.baselineFile)} (sha256 ${meta.baselineSha256.slice(0, 16)})`,
    `- Verified: ${escapeMarkdownCell(meta.verifiedFile)} (sha256 ${meta.verifiedSha256.slice(0, 16)})`,
    "",
  );
  return lines.join("\n");
};

const MEMO_STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#59636e;--line:#d0d7de;--bad:#b42318;--warn:#9a6700;--ok:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#30363d;--bad:#ff7b72;--warn:#d29922;--ok:#3fb950}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:820px;margin:0 auto;padding:28px 24px}
h1{font-size:20px;margin:0}h2{font-size:14px;margin:18px 0 6px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.meta{color:var(--muted);font-size:12px}
.decision{display:flex;align-items:baseline;gap:12px;border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:14px 0}
.decision b{font-size:28px}.Expand b{color:var(--ok)}.Refine b{color:var(--warn)}.Pause b{color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:600}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.improved{color:var(--ok)}.regressed{color:var(--bad)}.flat,.not-comparable{color:var(--muted)}
ul{margin:4px 0;padding-left:18px}li{margin:2px 0}.small{font-size:12px;color:var(--muted)}
@media print{@page{size:A4;margin:12mm}main{padding:0;max-width:none}body{font-size:11.5px}}
`;

export const renderHtml = (card: Scorecard, meta: MemoMeta): string => {
  const rows = card.metrics
    .flatMap((m) => m.rows)
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.label)}</td><td class="n">${escapeHtml(formatOption(row.baseline, row.unit))}</td>` +
        `<td class="n">${escapeHtml(formatOption(row.verified, row.unit))}</td><td class="n">${escapeHtml(formatDelta(row))}</td>` +
        `<td class="${row.verdict}">${VERDICT_TEXT[row.verdict]}</td></tr>`,
    )
    .join("");
  const list = (items: readonly string[]): string => `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const guardrails = card.result.guardrails.map(
    (g) => `${g.id}: ${g.description} ${g.passed ? "Passed." : "Failed."}`,
  );
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.title)}</title>
<style>${MEMO_STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(meta.title)}</h1>
<p class="meta">${escapeHtml(meta.date)}</p>
<div class="decision ${card.result.decision}"><span>Decision</span><b>${card.result.decision}</b></div>
${list(card.result.reasons)}
<p class="small">Baseline: ${escapeHtml(armLine(card.baseline))}. Verified: ${escapeHtml(armLine(card.verified))}.</p>
<h2>Five metrics</h2>
<table><thead><tr><th>Metric</th><th class="n">Baseline</th><th class="n">Verified</th><th class="n">Delta</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Guardrails</h2>
${list(guardrails)}
<h2>Method</h2>
${list(assumptions(card))}
<p class="small">Inputs: ${escapeHtml(meta.baselineFile)} (sha256 ${meta.baselineSha256.slice(0, 16)}), ${escapeHtml(meta.verifiedFile)} (sha256 ${meta.verifiedSha256.slice(0, 16)}). Generated offline; the page loads nothing.</p>
</main>
</body>
</html>
`;
};

// ---------- Command line (pure parsing, impure edge) ----------

export interface CliOptions {
  readonly baselinePath: string;
  readonly verifiedPath: string;
  readonly outDir: string;
  readonly title: string;
  readonly minTasks: number;
  readonly date: string;
}

export const USAGE = `usage: pilot-scorecard --baseline baseline.json --verified verified.json [--out DIR] [--title TEXT] [--min-tasks N] [--date YYYY-MM-DD]`;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const parseArgs = (argv: readonly string[], today: string): Result<LogError, CliOptions> => {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!["--baseline", "--verified", "--out", "--title", "--min-tasks", "--date"].includes(flag)) {
      return Err({ kind: "Usage", message: `unknown option ${flag}\n${USAGE}` });
    }
    if (value === undefined) return Err({ kind: "Usage", message: `${flag} requires a value\n${USAGE}` });
    values.set(flag, value);
  }
  const baseline = values.get("--baseline");
  const verified = values.get("--verified");
  if (baseline === undefined || verified === undefined) {
    return Err({ kind: "Usage", message: `--baseline and --verified are required\n${USAGE}` });
  }
  const minTasks = Number(values.get("--min-tasks") ?? DEFAULT_MIN_TASKS);
  if (!Number.isInteger(minTasks) || minTasks < 1) {
    return Err({ kind: "Usage", message: `--min-tasks requires a positive integer\n${USAGE}` });
  }
  const date = values.get("--date") ?? today;
  if (!DATE_PATTERN.test(date)) return Err({ kind: "Usage", message: `--date requires YYYY-MM-DD\n${USAGE}` });
  return Ok({
    baselinePath: resolve(baseline),
    verifiedPath: resolve(verified),
    outDir: resolve(values.get("--out") ?? "."),
    title: values.get("--title") ?? "Pilot Decision Memo",
    minTasks,
    date,
  });
};

interface LoadedLog {
  readonly log: PilotLog;
  readonly sha256: string;
}

/** Infrastructure: the only place that reads files and converts exceptions into Err. */
const loadLog = (path: string, arm: Arm): Result<LogError, LoadedLog> => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return Err({ kind: "Unreadable", path, message: error instanceof Error ? error.message : String(error) });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return Err({ kind: "InvalidJson", source: basename(path), message: error instanceof Error ? error.message : String(error) });
  }
  return flatMap(parseLog(raw, arm, basename(path)), (log) =>
    Ok({ log, sha256: createHash("sha256").update(text).digest("hex") }),
  );
};

const writeOutputs = (outDir: string, html: string, markdown: string): Result<LogError, readonly string[]> => {
  const targets: readonly (readonly [string, string])[] = [
    [join(outDir, "pilot-decision-memo.html"), html],
    [join(outDir, "pilot-decision-memo.md"), markdown],
  ];
  try {
    mkdirSync(outDir, { recursive: true });
    for (const [path, content] of targets) writeFileSync(path, content, "utf8");
  } catch (error) {
    return Err({ kind: "WriteFailed", path: outDir, message: error instanceof Error ? error.message : String(error) });
  }
  return Ok(targets.map(([path]) => path));
};

export const runScorecard = (argv: readonly string[], today: string): Result<LogError, { readonly decision: Decision; readonly files: readonly string[] }> =>
  flatMap(parseArgs(argv, today), (options) =>
    flatMap(loadLog(options.baselinePath, "baseline"), (baseline) =>
      flatMap(loadLog(options.verifiedPath, "verified"), (verified) => {
        const card = buildScorecard(baseline.log, verified.log, options.minTasks);
        const meta: MemoMeta = {
          title: options.title,
          date: options.date,
          baselineFile: basename(options.baselinePath),
          verifiedFile: basename(options.verifiedPath),
          baselineSha256: baseline.sha256,
          verifiedSha256: verified.sha256,
        };
        return flatMap(writeOutputs(options.outDir, renderHtml(card, meta), renderMarkdown(card, meta)), (files) =>
          Ok({ decision: card.result.decision, files }),
        );
      }),
    ),
  );

if (import.meta.main) {
  const outcome = runScorecard(process.argv.slice(2), new Date().toISOString().slice(0, 10));
  if (outcome.tag === "Err") {
    process.stderr.write(`pilot-scorecard: ${describeError(outcome.error)}\n`);
    process.exitCode = 2;
  } else {
    process.stdout.write(`Decision: ${outcome.value.decision}\n${outcome.value.files.join("\n")}\n`);
  }
}
