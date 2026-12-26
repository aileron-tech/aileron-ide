// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { sanitizeArchHint } from "./wingbox-arch.ts";
import { execWingboxViaDaemon, isWingboxAvailable } from "./wingbox-daemon-client.ts";

// ---------- Domain Models & ADTs ----------

export type QualityGateFamily =
  | "arch"
  | "surfaces"
  | "coverage"
  | "wiring"
  | "risk"
  | "test-integrity"
  | "security"
  | "types";

export const ALL_QUALITY_GATE_FAMILIES: readonly QualityGateFamily[] = [
  "arch",
  "surfaces",
  "coverage",
  "wiring",
  "risk",
  "test-integrity",
  "security",
  "types",
] as const;

export const PRE_STOP_QUALITY_GATE_CHECKS: readonly QualityGateFamily[] = [
  "surfaces",
  "coverage",
  "test-integrity",
] as const;

export const PRE_STOP_ACTIONABLE_RULE_IDS: ReadonlySet<string> = new Set<string>([
  "TEST001",
  "TEST002",
  "SURF004",
  "COV002",
]);

export type QualityGateSeverity = "error" | "warning" | "info";
export type QualityGateStatus = "pass" | "warn" | "fail";

export interface QualityGateFinding {
  readonly ruleId: string;
  readonly family: QualityGateFamily;
  readonly severity: QualityGateSeverity;
  readonly file: string;
  readonly line: number;
  readonly endLine: number;
  readonly symbol: string;
  readonly message: string;
  readonly hint: string;
  readonly fingerprint: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface QualityGateMetrics {
  readonly diffSymbolCoverage: number | null;
  readonly impactSurfaceCoverage: number | null;
  readonly blastRadiusDirect: number;
  readonly blastRadiusTransitive: number;
  readonly findingsByFamily: Readonly<Record<string, number>>;
  readonly elapsedMs: number;
}

export interface QualityGateReport {
  readonly status: QualityGateStatus;
  readonly root: string;
  readonly diffRef: string | null;
  readonly checkedFiles: readonly string[];
  readonly checksRun: readonly QualityGateFamily[];
  readonly metrics: QualityGateMetrics;
  readonly findings: readonly QualityGateFinding[];
  readonly error?: string;
}

export type QualityGateParseError =
  | { readonly kind: "EmptyOutput" }
  | { readonly kind: "InvalidJson"; readonly message: string }
  | { readonly kind: "InvalidSchema"; readonly message: string };

export type QualityGateQueryError =
  | { readonly kind: "MissingGraph"; readonly path: string }
  | { readonly kind: "BinaryNotFound" }
  | { readonly kind: "UnsupportedCommand"; readonly stderr: string }
  | { readonly kind: "Timeout"; readonly timeoutMs: number }
  | { readonly kind: "ExecFailed"; readonly exitCode: number | null; readonly message: string }
  | { readonly kind: "ParseError"; readonly cause: QualityGateParseError };

export interface QualityGateQueryOptions {
  readonly wingboxBin?: string;
  readonly diffRef?: string;
  readonly checks?: readonly QualityGateFamily[];
  readonly files?: readonly string[];
  readonly fromReports?: readonly string[];
  readonly depth?: number;
  readonly strict?: boolean;
  readonly timeoutMs?: number;
  readonly noRefresh?: boolean;
}

export interface FormatQualityGateHintsOptions {
  readonly maxFindings?: number;
  readonly families?: readonly QualityGateFamily[];
  readonly ruleIds?: readonly string[];
  readonly kind?: "gate" | "inspect";
}

export interface SelectPreStopGateFindingsOptions {
  readonly alreadyCoveredFiles?: ReadonlySet<string>;
  readonly isFileAlreadyCovered?: (relFile: string) => boolean;
  readonly editedFiles?: ReadonlySet<string>;
  readonly maxUnrelatedCov002?: number;
  readonly suppressUnrelatedCov002?: boolean;
  readonly maxFindings?: number;
}

export const DEFAULT_QUALITY_GATE_TIMEOUT_MS = 3000;
export const DEFAULT_MAX_UNRELATED_COV002 = 1;

const VALID_FAMILIES: ReadonlySet<string> = new Set<string>(ALL_QUALITY_GATE_FAMILIES);
const VALID_SEVERITIES: ReadonlySet<string> = new Set<string>(["error", "warning", "info"]);
const VALID_STATUSES: ReadonlySet<string> = new Set<string>(["pass", "warn", "fail"]);

const SEVERITY_RANK: Readonly<Record<QualityGateSeverity, number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

const PRE_STOP_RULE_PRIORITY: Readonly<Record<string, number>> = {
  TEST002: 0,
  SURF004: 1,
  TEST001: 2,
  COV002: 3,
};

const UNSUPPORTED_GATE_COMMAND_PATTERNS: readonly RegExp[] = [
  /invalid choice:\s*['"]?gate['"]?/i,
  /unrecognized arguments:\s*gate\b/i,
  /unknown (?:sub)?command[:\s]+['"]?gate['"]?/i,
  /no such command\s+['"]?gate['"]?/i,
];

// ---------- Pure Helpers & JSON Parser ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      out.push(item);
    }
  }
  return out;
}

function normalizePosixPath(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) return "";
  return trimmed.replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function safeJsonParse(raw: string): Result<QualityGateParseError, unknown> {
  try {
    return Ok(JSON.parse(raw));
  } catch (err: unknown) {
    return Err({
      kind: "InvalidJson",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function parseQualityGateFamily(value: unknown): QualityGateFamily | null {
  if (typeof value !== "string" || !VALID_FAMILIES.has(value)) {
    return null;
  }
  return value as QualityGateFamily;
}

function parseQualityGateSeverity(value: unknown): QualityGateSeverity | null {
  if (typeof value !== "string" || !VALID_SEVERITIES.has(value)) {
    return null;
  }
  return value as QualityGateSeverity;
}

function parseQualityGateStatus(value: unknown): QualityGateStatus | null {
  if (typeof value !== "string" || !VALID_STATUSES.has(value)) {
    return null;
  }
  return value as QualityGateStatus;
}

function parseFindingsByFamily(value: unknown): Readonly<Record<string, number>> {
  if (!isRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

function parseMetrics(raw: unknown): Result<QualityGateParseError, QualityGateMetrics> {
  if (!isRecord(raw)) {
    return Err({ kind: "InvalidSchema", message: "Missing or invalid 'metrics' object" });
  }
  return Ok({
    diffSymbolCoverage: asNullableNumber(raw["diff_symbol_coverage"]),
    impactSurfaceCoverage: asNullableNumber(raw["impact_surface_coverage"]),
    blastRadiusDirect: Math.max(0, Math.trunc(asFiniteNumber(raw["blast_radius_direct"], 0))),
    blastRadiusTransitive: Math.max(
      0,
      Math.trunc(asFiniteNumber(raw["blast_radius_transitive"], 0)),
    ),
    findingsByFamily: parseFindingsByFamily(raw["findings_by_family"]),
    elapsedMs: Math.max(0, asFiniteNumber(raw["elapsed_ms"], 0)),
  });
}

function parseFinding(raw: unknown, index: number): Result<QualityGateParseError, QualityGateFinding> {
  if (!isRecord(raw)) {
    return Err({ kind: "InvalidSchema", message: `Finding at index ${index} is not an object` });
  }
  const ruleId = asNonEmptyString(raw["rule_id"]);
  if (ruleId === null) {
    return Err({ kind: "InvalidSchema", message: `Finding at index ${index} missing 'rule_id'` });
  }
  const family = parseQualityGateFamily(raw["family"]);
  if (family === null) {
    return Err({
      kind: "InvalidSchema",
      message: `Finding '${ruleId}' has invalid family '${String(raw["family"] ?? "")}'`,
    });
  }
  const severity = parseQualityGateSeverity(raw["severity"]);
  if (severity === null) {
    return Err({
      kind: "InvalidSchema",
      message: `Finding '${ruleId}' has invalid severity '${String(raw["severity"] ?? "")}'`,
    });
  }
  const message = asString(raw["message"]).trim();
  if (message.length === 0) {
    return Err({ kind: "InvalidSchema", message: `Finding '${ruleId}' missing 'message'` });
  }
  const rawLine = asFiniteNumber(raw["line"], 1);
  const line = Math.max(1, Math.trunc(rawLine));
  const rawEndLine = asFiniteNumber(raw["end_line"], line);
  const endLine = Math.max(line, Math.trunc(rawEndLine));
  const rawHint = asString(raw["hint"]).trim();
  const hint = family === "arch" || ruleId.startsWith("ARCH") ? sanitizeArchHint(rawHint) : rawHint;
  const metadata = isRecord(raw["metadata"]) ? raw["metadata"] : {};

  return Ok({
    ruleId,
    family,
    severity,
    file: normalizePosixPath(asString(raw["file"])),
    line,
    endLine,
    symbol: asString(raw["symbol"]).trim(),
    message,
    hint,
    fingerprint: asString(raw["fingerprint"]).trim(),
    metadata,
  });
}

/**
 * Pure parser for `wingbox gate --format json` output matching the locked QualityGateResult contract.
 */
export function parseWingboxQualityGateOutput(
  raw: string,
): Result<QualityGateParseError, QualityGateReport> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "EmptyOutput" });
  }

  const parsedRes = safeJsonParse(trimmed);
  if (parsedRes.tag === "Err") {
    return parsedRes;
  }

  const rootObj = parsedRes.value;
  if (!isRecord(rootObj)) {
    return Err({ kind: "InvalidSchema", message: "Top-level JSON value must be an object" });
  }

  const status = parseQualityGateStatus(rootObj["status"]);
  if (status === null) {
    return Err({
      kind: "InvalidSchema",
      message: `Invalid or missing 'status': '${String(rootObj["status"] ?? "")}'`,
    });
  }

  if (!Array.isArray(rootObj["findings"])) {
    return Err({ kind: "InvalidSchema", message: "Missing or invalid 'findings' array" });
  }

  const metricsRes = parseMetrics(rootObj["metrics"]);
  if (metricsRes.tag === "Err") {
    return metricsRes;
  }

  const findings: QualityGateFinding[] = [];
  for (let i = 0; i < rootObj["findings"].length; i += 1) {
    const fRes = parseFinding(rootObj["findings"][i], i);
    if (fRes.tag === "Err") {
      return fRes;
    }
    findings.push(fRes.value);
  }

  const rawChecksRun = Array.isArray(rootObj["checks_run"]) ? rootObj["checks_run"] : [];
  const checksRun: QualityGateFamily[] = [];
  for (const item of rawChecksRun) {
    const fam = parseQualityGateFamily(item);
    if (fam !== null) {
      checksRun.push(fam);
    }
  }

  const checkedFiles = asStringArray(rootObj["checked_files"]).map((f) => normalizePosixPath(f));
  const diffRef = asNonEmptyString(rootObj["diff_ref"]);
  const errorMsg = asNonEmptyString(rootObj["error"]);

  return Ok({
    status,
    root: asString(rootObj["root"]),
    diffRef,
    checkedFiles,
    checksRun,
    metrics: metricsRes.value,
    findings,
    ...(errorMsg !== null ? { error: errorMsg } : {}),
  });
}

// ---------- Pure Selection & Formatting ----------

function isDirectCov002Finding(finding: QualityGateFinding): boolean {
  const rawDistance = finding.metadata["distance"];
  if (typeof rawDistance === "number" && Number.isFinite(rawDistance) && rawDistance > 1) {
    return false;
  }
  const rawImpactKind = finding.metadata["impact_kind"];
  if (
    typeof rawImpactKind === "string" &&
    rawImpactKind.toLowerCase().includes("transitive")
  ) {
    return false;
  }
  const rawKind = finding.metadata["kind"];
  if (typeof rawKind === "string" && rawKind.toLowerCase().includes("transitive")) {
    return false;
  }
  return true;
}

function cov002SignalScore(finding: QualityGateFinding): number {
  let score = 0;
  if (finding.symbol.length > 0) {
    score += 1000;
  }
  const specificity = finding.metadata["specificity"];
  if (typeof specificity === "number" && Number.isFinite(specificity)) {
    score += specificity * 100;
  }
  const callersCount = finding.metadata["callers_count"];
  if (typeof callersCount === "number" && Number.isFinite(callersCount)) {
    score += callersCount;
  }
  const blastRadius = finding.metadata["blast_radius"];
  if (typeof blastRadius === "number" && Number.isFinite(blastRadius)) {
    score += blastRadius;
  }
  const dependents = finding.metadata["dependents"];
  if (typeof dependents === "number" && Number.isFinite(dependents)) {
    score += dependents;
  }
  return score;
}

/**
 * Pure filter selecting ONLY high-signal actionable findings for 1-shot pre-stop OpenProblems:
 * - `TEST002`: policy tampering (`.wingbox/config.yaml`, baseline, strictness weakening)
 * - `SURF004`: broken exported symbol with active callers
 * - `TEST001`: deleted/skipped tests on impact surface
 * - `COV002`: uncovered direct impact-surface caller not already covered by `coverage-gaps`.
 *   Unrelated callers (files not in `editedFiles`) are strictly capped at `maxUnrelatedCov002`
 *   (default 1 highest-signal caller), or suppressed completely when `suppressUnrelatedCov002`
 *   is true (e.g. when targeted edited-symbol coverage gaps are already present).
 */
export function selectHighSignalPreStopFindings(
  report: QualityGateReport,
  options?: SelectPreStopGateFindingsOptions,
): readonly QualityGateFinding[] {
  const limit = Math.max(1, options?.maxFindings ?? 4);
  const coveredNorm = new Set<string>();
  if (options?.alreadyCoveredFiles !== undefined) {
    for (const f of options.alreadyCoveredFiles) {
      const norm = normalizePosixPath(f);
      if (norm.length > 0) {
        coveredNorm.add(norm);
      }
    }
  }

  const editedNorm = new Set<string>();
  if (options?.editedFiles !== undefined) {
    for (const f of options.editedFiles) {
      const norm = normalizePosixPath(f);
      if (norm.length > 0) {
        editedNorm.add(norm);
      }
    }
  }

  const unrelatedCov002Limit =
    options?.suppressUnrelatedCov002 === true
      ? 0
      : Math.max(0, options?.maxUnrelatedCov002 ?? DEFAULT_MAX_UNRELATED_COV002);

  const filtered = report.findings.filter((finding) => {
    if (!PRE_STOP_ACTIONABLE_RULE_IDS.has(finding.ruleId)) {
      return false;
    }
    if (finding.ruleId === "COV002") {
      if (!isDirectCov002Finding(finding)) {
        return false;
      }
      const normFile = normalizePosixPath(finding.file);
      if (
        normFile.length > 0 &&
        (coveredNorm.has(normFile) || options?.isFileAlreadyCovered?.(normFile) === true)
      ) {
        return false;
      }
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    const pa = PRE_STOP_RULE_PRIORITY[a.ruleId] ?? 99;
    const pb = PRE_STOP_RULE_PRIORITY[b.ruleId] ?? 99;
    if (pa !== pb) return pa - pb;
    if (a.ruleId === "COV002" && b.ruleId === "COV002") {
      const aEdited = editedNorm.has(normalizePosixPath(a.file)) ? 0 : 1;
      const bEdited = editedNorm.has(normalizePosixPath(b.file)) ? 0 : 1;
      if (aEdited !== bEdited) return aEdited - bEdited;
    }
    const sa = SEVERITY_RANK[a.severity];
    const sb = SEVERITY_RANK[b.severity];
    if (sa !== sb) return sa - sb;
    if (a.ruleId === "COV002" && b.ruleId === "COV002") {
      const scoreDiff = cov002SignalScore(b) - cov002SignalScore(a);
      if (scoreDiff !== 0) return scoreDiff;
    }
    const fc = a.file.localeCompare(b.file);
    if (fc !== 0) return fc;
    if (a.line !== b.line) return a.line - b.line;
    return a.ruleId.localeCompare(b.ruleId);
  });

  const selected: QualityGateFinding[] = [];
  let unrelatedCov002Count = 0;
  for (const finding of sorted) {
    if (selected.length >= limit) {
      break;
    }
    if (finding.ruleId === "COV002") {
      const isEditedFile = editedNorm.has(normalizePosixPath(finding.file));
      if (!isEditedFile) {
        if (unrelatedCov002Count >= unrelatedCov002Limit) {
          continue;
        }
        unrelatedCov002Count += 1;
      }
    }
    selected.push(finding);
  }

  return selected;
}

/**
 * Pure one-line summary for OpenProblems entries (zero emojis, zero filler).
 */
export function formatQualityGateFindingSummary(finding: QualityGateFinding): string {
  const loc = finding.file.length > 0 ? `${finding.file}:${finding.line} ` : "";
  const sym =
    finding.symbol.length > 0 && !finding.message.includes(finding.symbol)
      ? `(${finding.symbol}) `
      : "";
  const hint = finding.hint.length > 0 ? `; ${finding.hint}` : "";
  return `${loc}${finding.ruleId} ${sym}${finding.message}${hint}`;
}

function formatSingleGateHint(finding: QualityGateFinding, kind: "gate" | "inspect"): string {
  const target = finding.file.length > 0 ? `${finding.file}:${finding.line}` : undefined;
  const sym =
    finding.symbol.length > 0 && !finding.message.includes(finding.symbol)
      ? `(${finding.symbol}) `
      : "";
  const detail = `${finding.ruleId} ${sym}${finding.message}`;
  const action = finding.hint.length > 0 ? finding.hint : undefined;

  if (kind === "inspect") {
    return formatUnifiedHint({
      kind: "inspect",
      severity: finding.severity === "error" ? "error" : "warning",
      ...(target !== undefined ? { target } : {}),
      detail,
      ...(action !== undefined ? { action } : {}),
    });
  }

  const head = target !== undefined ? `gate ${target}` : "gate";
  const body = action !== undefined ? `${detail}; ${action}` : detail;
  return `${head}: ${body}`;
}

/**
 * Compact formatter producing concise `gate:` / `inspect:` hints matching Aileron IDE style.
 */
export function formatQualityGateHints(
  report: QualityGateReport,
  options?: FormatQualityGateHintsOptions,
): readonly string[] {
  const maxFindings = Math.max(1, options?.maxFindings ?? 5);
  const kind = options?.kind ?? "gate";
  const familyFilter =
    options?.families !== undefined && options.families.length > 0
      ? new Set<QualityGateFamily>(options.families)
      : null;
  const ruleFilter =
    options?.ruleIds !== undefined && options.ruleIds.length > 0
      ? new Set<string>(options.ruleIds)
      : null;

  const matched = report.findings.filter((f) => {
    if (familyFilter !== null && !familyFilter.has(f.family)) return false;
    if (ruleFilter !== null && !ruleFilter.has(f.ruleId)) return false;
    return true;
  });

  if (matched.length === 0) {
    return [];
  }

  const sorted = [...matched].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const ruleCmp = a.ruleId.localeCompare(b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) return fileCmp;
    return a.line - b.line;
  });

  return sorted.slice(0, maxFindings).map((finding) => formatSingleGateHint(finding, kind));
}

// ---------- CLI Argument Builder & Subprocess Adapter ----------

export function buildWingboxGateCliArgs(options?: QualityGateQueryOptions): readonly string[] {
  const args: string[] = ["gate"];

  if (options?.files !== undefined && options.files.length > 0) {
    args.push("--files", ...options.files);
  } else {
    args.push("--diff");
    const trimmedRef = options?.diffRef?.trim();
    if (trimmedRef !== undefined && trimmedRef.length > 0) {
      args.push(trimmedRef);
    }
  }

  if (options?.checks !== undefined && options.checks.length > 0) {
    args.push("--checks", options.checks.join(","));
  }

  if (options?.fromReports !== undefined) {
    for (const reportPath of options.fromReports) {
      const trimmed = reportPath.trim();
      if (trimmed.length > 0) {
        args.push("--from", trimmed);
      }
    }
  }

  if (options?.depth !== undefined && Number.isFinite(options.depth)) {
    args.push("--depth", String(Math.max(0, Math.trunc(options.depth))));
  }

  if (options?.strict === true) {
    args.push("--strict");
  }

  args.push("--format", "json");

  if (options?.noRefresh !== false) {
    args.push("--no-refresh");
  }

  return args;
}

export function isUnsupportedGateCommandError(stderr: string): boolean {
  return UNSUPPORTED_GATE_COMMAND_PATTERNS.some((re) => re.test(stderr));
}

/**
 * Infrastructure adapter invoking `wingbox gate --diff --format json --no-refresh`
 * via the shared persistent Wingbox daemon with a bounded timeout (default 3000ms).
 * Gracefully returns `Err` when the graph is missing, the binary is unavailable,
 * or an older wingbox binary does not support `gate` yet.
 */
export function queryWingboxQualityGates(
  workspaceRoot: string,
  options?: QualityGateQueryOptions,
): Result<QualityGateQueryError, QualityGateReport> {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const indexPath = join(canonicalRoot, ".wingbox", "index.sexp");
  if (!existsSync(indexPath)) {
    return Err({ kind: "MissingGraph", path: indexPath });
  }

  const available = isWingboxAvailable(
    options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : undefined,
  );
  if (!available) {
    return Err({ kind: "BinaryNotFound" });
  }

  const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_QUALITY_GATE_TIMEOUT_MS);
  const args = buildWingboxGateCliArgs(options);

  const execRes = execWingboxViaDaemon(args, {
    cwd: canonicalRoot,
    ...(options?.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
    timeoutMs,
  });

  if (execRes.tag === "Err") {
    const errMsg = execRes.error;
    if (errMsg.includes("not found")) {
      return Err({ kind: "BinaryNotFound" });
    }
    if (
      errMsg.includes("ETIMEDOUT") ||
      errMsg.includes("timed out") ||
      errMsg.includes("signal SIGTERM")
    ) {
      return Err({ kind: "Timeout", timeoutMs });
    }
    return Err({ kind: "ExecFailed", exitCode: null, message: errMsg });
  }

  const { exitCode, stdout, stderr } = execRes.value;
  if (exitCode === 0) {
    const parsed = parseWingboxQualityGateOutput(stdout);
    if (parsed.tag === "Err") {
      return Err({ kind: "ParseError", cause: parsed.error });
    }
    return parsed;
  }

  // Strict mode exits with status 1 while emitting a valid QualityGateReport JSON payload on stdout
  if (exitCode === 1 && stdout.trim().length > 0) {
    const parsed = parseWingboxQualityGateOutput(stdout);
    if (parsed.tag === "Ok") {
      return parsed;
    }
  }

  if (isUnsupportedGateCommandError(stderr)) {
    return Err({ kind: "UnsupportedCommand", stderr: stderr.trim() });
  }

  const message =
    stderr.trim().length > 0
      ? stderr.trim()
      : stdout.trim().length > 0
        ? stdout.trim()
        : `wingbox gate exited ${exitCode}`;
  return Err({ kind: "ExecFailed", exitCode, message });
}
