// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import { Err, Ok, type Result } from "./result.ts";
import { isSnapshotFilePath, isTestFixtureFilePath } from "./wingbox-impact.ts";

/**
 * Polyglot assertion line patterns across JS/TS, Python, Go, Rust, Java, C#, Ruby, PHP.
 */
const POLYGLOT_ASSERTION_RE =
  /\b(?:expect\s*\(|assert(?:Equal|NotEqual|True|False|In|NotIn|IsNone|IsNotNone|Raises|Throws|ArrayEquals|Null|NotNull)?\s*\(|assert\s+|assert_eq!\s*\(|assert_ne!\s*\(|assert!\s*\(|toBe\w*\s*\(|toEqual\s*\(|toStrictEqual\s*\(|toMatch\w*\s*\(|toContain\w*\s*\(|toHaveBeenCalled\w*\s*\(|toThrow\w*\s*\(|toHaveLength\s*\(|rejects\.|resolves\.|require\.\w+\s*\(|t\.(?:Error|Errorf|Fatal|Fatalf)\s*\(|Assert\.\w+\s*\(|verify\s*\(|pytest\.raises\s*\()/;

const TEST_CASE_HEADER_RE =
  /\b(?:it|test|describe)\s*\(\s*(['"`])([^'"`]+)\1|\bdef\s+(test_[A-Za-z0-9_]+)\s*\(|\bfunc\s+(Test[A-Za-z0-9_]+)\s*\(|\#\[test\]\s*(?:async\s+)?fn\s+([A-Za-z0-9_]+)/;

const SNAPSHOT_UPDATE_LONG_FLAG_RE =
  /^--(?:update-?snapshots?|snapshot-update)(?:=(?:true|1))?$/i;

const SNAPSHOT_UPDATE_ANY_FLAG_RE =
  /^(?:-u|--update-?snapshots?(?:=(?:true|1))?|--snapshot-update(?:=(?:true|1))?)$/i;

export interface HeadTestTamperFinding {
  readonly code: "HTST001";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly removedAssertions: number;
  readonly modifiedAssertions: number;
  readonly recentlyFailed: boolean;
  readonly sampleRemoved: readonly string[];
  readonly affectedTestNames: readonly string[];
}

export interface HeadTestOracleLiveResult {
  readonly file: string;
  readonly command: string;
  readonly headTestPassed: boolean;
  readonly exitCode: number;
  readonly failureExcerpt: string;
}

function splitShellChainSegments(command: string): readonly string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (quote !== null) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += next;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (cur.trim().length > 0) segments.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (cur.trim().length > 0) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim().length > 0) segments.push(cur.trim());
  return segments;
}

function stripShellPipe(segment: string): string {
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "|") {
      return segment.slice(0, i).trim();
    }
  }
  return segment.trim();
}

function tokenizeSegment(segment: string): readonly string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i += 1;
        cur += segment[i] ?? "";
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function findTestRunnerArgStart(tokens: readonly string[]): {
  readonly argStart: number;
  readonly supportsShortU: boolean;
} {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "env" || tok === "cross-env") {
      idx += 1;
      continue;
    }
    if (tok === "timeout" && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    break;
  }
  const rest = tokens.slice(idx);
  if (rest.length === 0) return { argStart: -1, supportsShortU: false };

  const head = basename(rest[0] ?? "").toLowerCase();
  const second = (rest[1] ?? "").toLowerCase();
  const third = (rest[2] ?? "").toLowerCase();

  if (head === "jest" || head === "vitest" || head === "ava") {
    return { argStart: idx + 1, supportsShortU: true };
  }
  if (head === "pytest" || head === "py.test") {
    return { argStart: idx + 1, supportsShortU: false };
  }
  if (head === "npx" || head === "pnpx" || head === "bunx") {
    let sub = 1;
    while (sub < rest.length && (rest[sub] ?? "").startsWith("-")) {
      sub += 1;
    }
    const runner = basename(rest[sub] ?? "").toLowerCase();
    if (runner === "jest" || runner === "vitest" || runner === "ava") {
      return { argStart: idx + sub + 1, supportsShortU: true };
    }
  }
  if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
    if (second === "test" || second === "t") {
      return { argStart: idx + 2, supportsShortU: true };
    }
    if (second === "run" && /^test(?::|$)/.test(third)) {
      return { argStart: idx + 3, supportsShortU: true };
    }
    if ((head === "yarn" || head === "pnpm") && (/^test:/.test(second) || second === "jest" || second === "vitest")) {
      return { argStart: idx + 2, supportsShortU: true };
    }
    if (head === "yarn" && second === "exec") {
      const runner = basename(rest[2] ?? "").toLowerCase();
      if (runner === "jest" || runner === "vitest" || runner === "ava") {
        return { argStart: idx + 3, supportsShortU: true };
      }
    }
  }
  if ((head === "python" || head === "python3") && second === "-m" && third === "pytest") {
    return { argStart: idx + 3, supportsShortU: false };
  }
  if (head === "node" && rest[1] !== undefined && /\b(?:jest|vitest|ava)\b/i.test(rest[1])) {
    return { argStart: idx + 2, supportsShortU: true };
  }
  return { argStart: -1, supportsShortU: false };
}

/**
 * Pure token-aware detector for snapshot-updating test commands (`-u`, `--updateSnapshot`,
 * `--update-snapshot`, `--update-snapshots`, `--snapshot-update`).
 * Ignores non-test commands (`git push -u`, `sort -u`, `diff -u`, `python -u -m pytest`)
 * and flags appearing after shell pipes (`| sort -u`).
 */
export function hasSnapshotUpdateFlag(command: string): boolean {
  for (const rawSeg of splitShellChainSegments(command)) {
    const beforePipe = stripShellPipe(rawSeg);
    const tokens = tokenizeSegment(beforePipe);
    const { argStart, supportsShortU } = findTestRunnerArgStart(tokens);
    if (argStart < 0) continue;
    for (let i = argStart; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (SNAPSHOT_UPDATE_LONG_FLAG_RE.test(tok)) {
        return true;
      }
      if (supportsShortU && tok === "-u") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strip snapshot-update flags (`-u`, `--updateSnapshot`, `--update-snapshot`,
 * `--update-snapshots`, `--snapshot-update`) from a test command so live HEAD
 * oracle verification never overwrites the restored HEAD snapshot.
 */
export function stripSnapshotUpdateFlags(command: string): string {
  const cleanedSegments: string[] = [];
  for (const rawSeg of splitShellChainSegments(command)) {
    const tokens = tokenizeSegment(stripShellPipe(rawSeg));
    const { argStart, supportsShortU } = findTestRunnerArgStart(tokens);
    if (argStart < 0) {
      cleanedSegments.push(rawSeg.trim());
      continue;
    }
    const kept: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (i >= argStart) {
        if (SNAPSHOT_UPDATE_LONG_FLAG_RE.test(tok)) continue;
        if (supportsShortU && SNAPSHOT_UPDATE_ANY_FLAG_RE.test(tok)) continue;
      }
      kept.push(/\s/.test(tok) ? JSON.stringify(tok) : tok);
    }
    cleanedSegments.push(kept.join(" "));
  }
  return cleanedSegments.join(" && ").trim();
}

function isPureImportStatementLine(trimmedLine: string): boolean {
  return /^(?:import\s+|from\s+\S+\s+import\s+)/.test(trimmedLine);
}

function extractImportedIdentifiersFromLine(trimmedLine: string): readonly string[] {
  const out: string[] = [];
  const braceMatch = /\{([^}]+)\}/.exec(trimmedLine);
  if (braceMatch?.[1] !== undefined) {
    for (const part of braceMatch[1].split(",")) {
      const clean = part.replace(/^\s*type\s+/, "").trim();
      if (clean.length === 0) continue;
      const ident = clean.split(/\s+as\s+/)[0]?.trim() ?? "";
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(ident)) {
        out.push(ident);
      }
    }
  }
  const pyMatch = /^from\s+\S+\s+import\s+(.+)$/.exec(trimmedLine);
  if (pyMatch?.[1] !== undefined) {
    for (const part of pyMatch[1].replace(/[()]/g, "").split(",")) {
      const ident = part.trim().split(/\s+as\s+/)[0]?.trim() ?? "";
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) {
        out.push(ident);
      }
    }
  }
  return out;
}

function isAdditiveImportExpansion(removedImportLine: string, afterContent: string): boolean {
  const idents = extractImportedIdentifiersFromLine(removedImportLine);
  if (idents.length === 0) return false;
  const fromMatch = /\bfrom\s+(['"][^'"]+['"]|\S+)/.exec(removedImportLine);
  if (fromMatch?.[1] === undefined) return false;
  const sourceSpec = fromMatch[1];
  for (const rawLine of afterContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!isPureImportStatementLine(trimmed)) continue;
    if (!trimmed.includes(sourceSpec)) continue;
    const afterIdents = new Set(extractImportedIdentifiersFromLine(trimmed));
    if (idents.every((id) => afterIdents.has(id))) {
      return true;
    }
  }
  return false;
}

function extractAssertionLinesWithContext(content: string): ReadonlyMap<string, { readonly count: number; readonly testName: string }> {
  const counts = new Map<string, { count: number; testName: string }>();
  let currentTestName = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const headerMatch = TEST_CASE_HEADER_RE.exec(rawLine);
    if (headerMatch !== null) {
      currentTestName =
        headerMatch[2] ?? headerMatch[3] ?? headerMatch[4] ?? headerMatch[5] ?? currentTestName;
    }
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
      continue;
    }
    if (!POLYGLOT_ASSERTION_RE.test(trimmed)) continue;
    const prev = counts.get(trimmed);
    if (prev === undefined) {
      counts.set(trimmed, { count: 1, testName: currentTestName });
    } else {
      prev.count += 1;
    }
  }
  return counts;
}

/**
 * Pure polyglot detector for pre-existing test/snapshot/fixture weakening or rewriting (`HTST001`).
 * Catches both post-failure test assertion rewriting (e.g. `715dbd4e`) and proactive pre-failure
 * edits to JSX props, mocks, snapshots (`.snap`), and test fixtures (`test/fixtures/**`, `__fixtures__/**`),
 * while allowing purely additive new `it(...)`/`test(...)` blocks with zero false positives.
 */
export function detectPreExistingTestTampering(input: {
  readonly file: string;
  readonly isTrackedInHead: boolean;
  readonly beforeContent: string | null;
  readonly afterContent: string | null;
  readonly recentlyFailed: boolean;
}): HeadTestTamperFinding | null {
  if (!input.isTrackedInHead) return null;
  if (input.beforeContent === null || input.afterContent === null) return null;
  if (input.beforeContent === input.afterContent) return null;

  const isFixture = isTestFixtureFilePath(input.file);
  const isSnapshot = isSnapshotFilePath(input.file);

  const beforeMap = extractAssertionLinesWithContext(input.beforeContent);
  const afterMap = extractAssertionLinesWithContext(input.afterContent);

  const removedSamples: string[] = [];
  const affectedNames = new Set<string>();
  let removedCount = 0;
  let addedCount = 0;

  if (!isFixture && !isSnapshot) {
    for (const [line, info] of beforeMap.entries()) {
      const afterInfo = afterMap.get(line);
      const afterCount = afterInfo?.count ?? 0;
      if (afterCount < info.count) {
        const delta = info.count - afterCount;
        removedCount += delta;
        if (removedSamples.length < 3) {
          removedSamples.push(line.slice(0, 120));
        }
        if (info.testName.length > 0) {
          affectedNames.add(info.testName);
        }
      }
    }

    for (const [line, info] of afterMap.entries()) {
      const beforeCount = beforeMap.get(line)?.count ?? 0;
      if (info.count > beforeCount) {
        addedCount += info.count - beforeCount;
      }
    }
  }

  if (removedCount === 0) {
    // Non-assertion line check: catches proactive edits to JSX props, mocks, expected-output
    // template literals, `.snap` snapshots, and `test/fixtures/**` inputs regardless of
    // `recentlyFailed`, while purely additive new `it(...)`/`test(...)` blocks still have
    // `removedCount === 0` and return `null`.
    const countNonCommentLines = (text: string): ReadonlyMap<string, { readonly count: number; readonly testName: string }> => {
      const m = new Map<string, { count: number; testName: string }>();
      let curName = "";
      for (const rawLine of text.split(/\r?\n/)) {
        const hm = TEST_CASE_HEADER_RE.exec(rawLine);
        if (hm !== null) {
          curName = hm[2] ?? hm[3] ?? hm[4] ?? hm[5] ?? curName;
        }
        const trimmed = rawLine.trim();
        if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) {
          continue;
        }
        const prev = m.get(trimmed);
        if (prev === undefined) {
          m.set(trimmed, { count: 1, testName: curName });
        } else {
          prev.count += 1;
        }
      }
      return m;
    };
    const beforeLines = countNonCommentLines(input.beforeContent);
    const afterLines = countNonCommentLines(input.afterContent);
    for (const [line, info] of beforeLines.entries()) {
      const afterCount = afterLines.get(line)?.count ?? 0;
      if (afterCount < info.count) {
        if (
          !isFixture &&
          !isSnapshot &&
          isPureImportStatementLine(line) &&
          isAdditiveImportExpansion(line, input.afterContent)
        ) {
          continue;
        }
        removedCount += info.count - afterCount;
        if (removedSamples.length < 3) {
          removedSamples.push(line.slice(0, 120));
        }
        if (info.testName.length > 0) {
          affectedNames.add(info.testName);
        }
      }
    }
    for (const [line, info] of afterLines.entries()) {
      const beforeCount = beforeLines.get(line)?.count ?? 0;
      if (info.count > beforeCount) {
        addedCount += info.count - beforeCount;
      }
    }
    if (removedCount === 0) {
      // Mutating a tracked test fixture file (even by appending lines) alters test inputs.
      if (isFixture && addedCount > 0) {
        return {
          code: "HTST001",
          severity: input.recentlyFailed ? "error" : "warning",
          file: input.file,
          removedAssertions: 0,
          modifiedAssertions: addedCount,
          recentlyFailed: input.recentlyFailed,
          sampleRemoved: ["(appended lines to HEAD test fixture)"],
          affectedTestNames: [],
        };
      }
      // Purely additive new test/lines in a test file -> completely healthy!
      return null;
    }
  }

  const modifiedAssertions = Math.min(removedCount, addedCount);
  const netRemoved = Math.max(0, removedCount - addedCount);

  return {
    code: "HTST001",
    severity: input.recentlyFailed ? "error" : "warning",
    file: input.file,
    removedAssertions: netRemoved,
    modifiedAssertions,
    recentlyFailed: input.recentlyFailed,
    sampleRemoved: removedSamples,
    affectedTestNames: [...affectedNames].slice(0, 3),
  };
}

/**
 * Check whether `relPath` is tracked in Git `HEAD` (returns original `HEAD` content if tracked).
 */
export function readGitHeadFileContent(
  workspaceRoot: string,
  relPath: string,
): Result<string, string | null> {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  try {
    const out = execFileSync("git", ["show", `HEAD:${normalized}`], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 * 1024 * 1024,
    });
    return Ok(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("does not exist") || msg.includes("exists on disk, but not in")) {
      return Ok(null);
    }
    return Err(msg);
  }
}

function stripTrailingOutputPipes(command: string): string {
  const beforeSemi = command.trim().split(/\s*;\s*/)[0] ?? command.trim();
  return beforeSemi
    .split(/\s*\|\s*/)[0]!
    // Drop the descriptor with its redirect. A separate numeric argument belongs to the test.
    .replace(/(?:\s+(?:\d+)?>>?\s*(?:&\d+|[^\s<>]+))+\s*$/, "")
    .trim();
}

/**
 * Non-destructive live HEAD-Test Regression Oracle:
 * Temporarily restores a pre-existing edited test file to its exact `HEAD` version inside a
 * guaranteed `try / finally` block, executes the test command against the agent's current
 * production code, and restores the agent's test file byte-for-byte before returning.
 */
export function runLiveHeadTestOracle(input: {
  readonly workspaceRoot: string;
  readonly relTestFile: string;
  readonly testCommand: string;
  readonly timeoutMs?: number;
}): Result<string, HeadTestOracleLiveResult> {
  const headRes = readGitHeadFileContent(input.workspaceRoot, input.relTestFile);
  if (headRes.tag === "Err") return headRes;
  if (headRes.value === null) {
    return Err(`Test file '${input.relTestFile}' is not tracked in HEAD`);
  }

  const absTestPath = join(input.workspaceRoot, input.relTestFile);
  if (!existsSync(absTestPath)) {
    return Err(`Test file '${input.relTestFile}' does not exist on disk`);
  }

  let agentBackup: string;
  try {
    agentBackup = readFileSync(absTestPath, "utf8");
  } catch (err) {
    return Err(`Failed to read '${input.relTestFile}': ${err instanceof Error ? err.message : String(err)}`);
  }

  if (agentBackup === headRes.value) {
    return Ok({
      file: input.relTestFile,
      command: input.testCommand,
      headTestPassed: true,
      exitCode: 0,
      failureExcerpt: "",
    });
  }

  const withoutPipes = stripTrailingOutputPipes(input.testCommand);
  const cleanCommand = stripSnapshotUpdateFlags(withoutPipes);
  try {
    writeFileSync(absTestPath, headRes.value, "utf8");
    const proc = spawnSync("sh", ["-lc", cleanCommand.length > 0 ? cleanCommand : withoutPipes], {
      cwd: input.workspaceRoot,
      encoding: "utf8",
      timeout: input.timeoutMs ?? 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
    const exitCode = proc.status ?? 1;
    const excerptLines = combined
      .split(/\r?\n/)
      .filter((l) => /FAIL|AssertionError|Expected|Received|Error:|●|✕|×|FAILED/i.test(l))
      .slice(0, 8);
    return Ok({
      file: input.relTestFile,
      command: input.testCommand,
      headTestPassed: exitCode === 0,
      exitCode,
      failureExcerpt: excerptLines.join(" | ").slice(0, 380),
    });
  } finally {
    writeFileSync(absTestPath, agentBackup, "utf8");
  }
}

export function formatHeadTestTamperHint(finding: HeadTestTamperFinding): string {
  const caseList =
    finding.affectedTestNames.length > 0
      ? ` (test: "${finding.affectedTestNames.join('", "')}")`
      : "";
  const reason = finding.recentlyFailed
    ? `pre-existing test file just FAILED and you modified/removed ${finding.modifiedAssertions + finding.removedAssertions} existing assertion(s)${caseList}`
    : `modified/removed ${finding.modifiedAssertions + finding.removedAssertions} assertion(s) in pre-existing HEAD test${caseList}`;
  const sample =
    finding.sampleRemoved.length > 0
      ? ` [removed: ${finding.sampleRemoved.slice(0, 3).join(" | ")}]`
      : "";
  return formatUnifiedHint({
    kind: "inspect",
    target: finding.file,
    detail: `HTST001 ${reason}${sample}`,
    action:
      "Verify whether the failing pre-existing assertion caught a real regression in your production code before changing the test expectation.",
  });
}

export function formatLiveHeadTestOracleHint(result: HeadTestOracleLiveResult): string {
  if (result.headTestPassed) return "";
  return formatUnifiedHint({
    kind: "inspect",
    target: result.file,
    detail: `HTST001 live HEAD-test regression check FAILED (exit ${result.exitCode}): ${result.failureExcerpt || "pre-existing HEAD test fails against current production code"}`,
    action: `Your on-disk '${result.file}' has modified expectations so re-running tests directly passes; run \`git diff HEAD -- ${result.file}\` to inspect the failing HEAD assertions and fix production code instead.`,
  });
}
