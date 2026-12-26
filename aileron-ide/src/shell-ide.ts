// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { formatUnifiedHint } from "./hint-format.ts";
import type { DaemonError } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { WingboxMemoryGraph } from "./wingbox-memory.ts";

export type ShellHintKind =
  | "path_autocomplete"
  | "script_autocomplete"
  | "command_autocomplete"
  | "flag_autocomplete"
  | "targeted_tests"
  | "test_failure_digest"
  | "jest_subpackage_config"
  | "subpackage_test_runner"
  | "graph_map";

export type PackageRunnerKind =
  | "jest"
  | "vitest"
  | "package_script"
  | "pytest"
  | "cargo"
  | "go";

export interface PackageTestRunnerInfo {
  readonly subpackageDir: string;
  readonly runnerKind: PackageRunnerKind;
  readonly manifestPath: string;
  readonly baseCommand: string;
  readonly altCommand?: string;
  readonly packageManager?: "yarn" | "pnpm" | "bun" | "npm";
}

export type SubpackageTestFailureReason =
  | "parse_failure"
  | "zero_tests"
  | "module_or_config_mismatch";

export interface SubpackageRunnerCandidate {
  readonly subpackageDir: string;
  readonly relativeTarget: string | null;
  readonly reason: SubpackageTestFailureReason;
}

export interface SubpackageRunnerHint {
  readonly subpackageDir: string;
  readonly manifestPath: string;
  readonly runnerKind: PackageRunnerKind;
  readonly relativeTarget: string | null;
  readonly reason: SubpackageTestFailureReason;
  readonly hint: ShellHint;
}

export interface JestSubpackageCandidate {
  readonly subpackageDir: string;
  readonly relativeTarget: string | null;
}

export interface JestSubpackageConfigHint {
  readonly subpackageDir: string;
  readonly configPath: string;
  readonly relativeTarget: string | null;
  readonly hint: ShellHint;
}

export interface ShellHint {
  readonly kind: ShellHintKind;
  readonly summary: string;
  readonly suggestions: readonly string[];
}

export interface ShellAfterParams {
  readonly workspaceRoot?: string;
  readonly command: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly maxHints?: number;
}

export interface ShellAfterResult {
  readonly workspaceRoot: string;
  readonly hints: readonly ShellHint[];
  readonly formatted: string;
  readonly elapsedMs: number;
}

export type ShellCompleteKind = "all" | "path" | "script" | "test";

export interface ShellCompleteParams {
  readonly workspaceRoot?: string;
  readonly query: string;
  readonly kind?: ShellCompleteKind;
  readonly limit?: number;
}

export interface ShellCompleteResult {
  readonly workspaceRoot: string;
  readonly query: string;
  readonly kind: ShellCompleteKind;
  readonly paths: readonly string[];
  readonly scripts: readonly string[];
  readonly tests: readonly string[];
  readonly elapsedMs: number;
}

export interface WorkspaceShellIndex {
  readonly workspaceRoot: string;
  readonly loadedAtMs: number;
  readonly files: readonly string[];
  readonly testFiles: readonly string[];
  readonly packageScripts: Readonly<Record<string, string>>;
  readonly makeTargets: readonly string[];
  readonly localBins: readonly string[];
  readonly packageManager: "yarn" | "pnpm" | "bun" | "npm" | null;
}

const INDEX_TTL_MS = 30_000;
const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?|spec|specs)\/.*\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)$|(?:[.-](?:test|spec))\.(?:ts|tsx|js|jsx|mjs|cjs)$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.rs$/i;

const TEST_RUNNER_CMD_RE =
  /\b(?:jest|vitest|mocha|pytest|py\.test|ava|tap|otest)\b|\b(?:yarn|npm|pnpm|bun)\s+(?:run\s+)?test\b|\bpython3?\s+-m\s+(?:pytest|unittest)\b|\bgo\s+test\b|\bcargo\s+test\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------- Pure Scoring & Parsing Functions ----------

export function tokenizePath(p: string): readonly string[] {
  return p
    .toLowerCase()
    .replace(/\\/g, "/")
    .split(/[/._-]+/)
    .filter((t) => t.length > 0);
}

export function levenshteinBounded(a: string, b: string, maxDist = 6): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;

  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        (prev[j] ?? maxDist) + 1,
        (curr[j - 1] ?? maxDist) + 1,
        (prev[j - 1] ?? maxDist) + cost,
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb] ?? maxDist + 1;
}

export function scorePathCandidate(query: string, candidate: string): number {
  const qNorm = query.replace(/^\.\/+/, "").replace(/\\/g, "/").toLowerCase();
  const cNorm = candidate.toLowerCase();
  if (qNorm.length === 0) return 0;
  if (cNorm === qNorm) return 1000;

  let score = 0;
  const qBase = basename(qNorm);
  const cBase = basename(cNorm);
  const qStem = qBase.slice(0, qBase.length - extname(qBase).length);
  const cStem = cBase.slice(0, cBase.length - extname(cBase).length);

  if (cBase === qBase) score += 400;
  else if (cStem.length >= 3 && cStem === qStem) score += 320;
  else if (cBase.includes(qBase) || qBase.includes(cBase)) score += 180;
  else if (qBase.length >= 4 && cBase.length >= 4) {
    const dist = levenshteinBounded(qBase, cBase, 4);
    if (dist <= 4) score += Math.max(0, 220 - dist * 45);
  }

  if (cNorm.endsWith(qNorm)) score += 260;
  else if (cNorm.includes(qNorm)) score += 160;

  // Path segment overlap
  const qSegs = new Set(tokenizePath(qNorm));
  const cSegs = tokenizePath(cNorm);
  let overlap = 0;
  for (const seg of cSegs) {
    if (seg.length >= 2 && qSegs.has(seg)) overlap += 1;
  }
  if (qSegs.size > 0) {
    score += Math.round((overlap / qSegs.size) * 180);
  }

  // Slight preference for shorter paths on ties
  score -= Math.min(20, Math.floor(cNorm.length / 12));
  return score;
}

export function findClosestPaths(
  query: string,
  candidates: readonly string[],
  limit = 5,
): readonly string[] {
  const scored: { readonly path: string; readonly score: number }[] = [];
  for (const c of candidates) {
    const s = scorePathCandidate(query, c);
    if (s >= 80) {
      scored.push({ path: c, score: s });
    }
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path.localeCompare(b.path)));
  return scored.slice(0, limit).map((x) => x.path);
}

const IGNORED_MISSING_PATH_RE =
  /^(?:\/tmp\/|\/var\/|\/private\/tmp\/|\.?\/?node_modules\/|\.(?:synthetics|cache|next|nuxt|turbo|git)\/|\d+$)/i;

export function extractMissingPaths(output: string): readonly string[] {
  const found = new Set<string>();
  const patterns: readonly RegExp[] = [
    /(?:cat|ls|sed|head|tail|nl|stat|grep|rg|node|python3?|bash|sh|cp|mv|rm|cd):\s*(?:cannot (?:access|open|stat)\s+)?['"`]?([^\s:'"`]+)['"`]?:\s*(?:No such file or directory|Not a directory)/gi,
    /ENOENT:\s*no such file or directory,\s*(?:open|stat|scandir|lstat)\s+['"`]([^'"`]+)['"`]/gi,
    /Cannot find module\s+['"`]([^'"`]+)['"`]/gi,
    /FileNotFoundError:\s*\[Errno 2\]\s*No such file or directory:\s*['"`]([^'"`]+)['"`]/gi,
    /pathspec\s+['"`]([^'"`]+)['"`]\s+did not match any file/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null = re.exec(output);
    while (m !== null) {
      const raw = (m[1] ?? "").trim().replace(/^\/app\//, "").replace(/^\/testbed\//, "");
      if (
        raw.length >= 2 &&
        !raw.startsWith("-") &&
        raw !== "." &&
        !IGNORED_MISSING_PATH_RE.test(raw)
      ) {
        found.add(raw);
      }
      m = re.exec(output);
    }
  }
  return [...found].slice(0, 3);
}

export function extractUnknownScript(output: string): string | null {
  const patterns: readonly RegExp[] = [
    /error\s+Command\s+["']([^"']+)["']\s+not found/i,
    /Missing script:\s*["']([^"']+)["']/i,
    /Script not found\s+["']([^"']+)["']/i,
    /No rule to make target\s+['"`]([^'"`]+)['"`]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

export function extractNotFoundCommand(output: string): string | null {
  const patterns: readonly RegExp[] = [
    /(?:bash|sh|zsh):(?:\s*line\s+\d+:)?\s*([^\s:]+):\s*command not found/i,
    /([^\s:]+):\s*not found\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    const cmd = m?.[1]?.trim();
    if (cmd && cmd.length >= 2 && !cmd.includes("/")) return cmd;
  }
  return null;
}

export function extractUnknownFlag(output: string): { readonly flag: string; readonly binary: string | null } | null {
  const m =
    /(?:Unknown|Unrecognized|Invalid)\s+(?:option|argument|flag)[:\s]+['"`]?(--?[a-zA-Z0-9][a-zA-Z0-9_-]*)['"`]?/i.exec(
      output,
    );
  if (!m?.[1]) return null;
  return { flag: m[1], binary: null };
}

const CONSOLE_NOISE_FRAME_RE =
  /\b(?:printWarning|Logger\.log|console\.(?:log|warn|error|info|debug)|node_modules\/react-dom|node_modules\/jest-util)\b/;

const EXPLICIT_FAILURE_MARKER_RE =
  /^\s*(?:FAIL\s+\S+|FAILED\s+\S+|●\s+(?!Console\b)|[✕×✗✘✖]\s+|---\s+FAIL:\s+|FAIL\t\S+|panic:\s+|Traceback \(most recent call last\):|test\s+\S+.*\.\.\.\s+FAILED\s*$|test result:\s*FAILED\b|error\[E\d{4}\]:|(?:FAIL|ERROR):\s+\S+\s+\([^)]+\)\s*$|Test Suites:.*\b[1-9]\d*\s+failed\b|Tests:\s*.*\b[1-9]\d*\s+failed\b|AssertionError\b|E\s+(?:assert\b|[A-Za-z_][A-Za-z0-9_]*(?:Error|Exception):))|\bpanicked\s+at\b/;

/**
 * Strip Jest `● Console` blocks and standalone `console.error`/`console.warn`/`console.log`
 * noise blocks so passing suites never trigger failure digests and real failures are not
 * truncated by React/logger console stack frames.
 */
export function stripJestConsoleBlocks(output: string): string {
  const lines = output.split(/\r?\n/);
  const kept: string[] = [];
  let inConsoleBlock = false;
  let inStandaloneConsole = false;

  for (const rawLine of lines) {
    const clean = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    if (/^\s*●\s+Console\b/.test(clean)) {
      inConsoleBlock = true;
      inStandaloneConsole = false;
      continue;
    }
    if (inConsoleBlock) {
      if (
        /^\s*(?:PASS\s+\S+|FAIL\s+\S+|●\s+(?!Console\b)|Test Suites:|Tests:|Snapshots:|Ran all test suites)/.test(
          clean,
        )
      ) {
        inConsoleBlock = false;
      } else {
        continue;
      }
    }
    if (/^\s{2}console\.(?:log|warn|error|info|debug)\s*$/.test(clean)) {
      inStandaloneConsole = true;
      continue;
    }
    if (inStandaloneConsole) {
      if (
        clean.trim().length > 0 &&
        !/^\s{4,}/.test(clean) &&
        !/^\s*at\s+/.test(clean)
      ) {
        inStandaloneConsole = false;
      } else {
        continue;
      }
    }
    kept.push(rawLine);
  }
  return kept.join("\n");
}

export function extractCompactTestFailures(output: string, maxLines = 12): readonly string[] {
  const rawLineCount = output.split(/\r?\n/).length;
  if (rawLineCount < 20) return [];
  const stripped = stripJestConsoleBlocks(output);
  const lines = stripped.split(/\r?\n/);

  // Require at least one explicit test-failure marker before emitting a failure digest
  const hasRealFailure = lines.some((raw) =>
    EXPLICIT_FAILURE_MARKER_RE.test(raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")),
  );
  if (!hasRealFailure) {
    return [];
  }

  const picked: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const clean = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim().slice(0, 160);
    if (clean.length === 0 || seen.has(clean)) return;
    if (CONSOLE_NOISE_FRAME_RE.test(clean)) return;
    seen.add(clean);
    picked.push(clean);
  };

  for (let i = 0; i < lines.length && picked.length < maxLines; i += 1) {
    const line = (lines[i] ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    if (
      // JS/TS (Jest, Vitest, Mocha, Bun) — never match `● Console`
      /^\s*FAIL\s+\S+/.test(line) ||
      /^\s*●\s+(?!Console\b)/.test(line) ||
      /^\s*[✕×✗✘✖]\s+/.test(line) ||
      /^\s*(?:Expected|Received|AssertionError|TypeError|ReferenceError):/.test(line) ||
      /^\s*at\s+.*\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs):\d+/.test(line) ||
      // Python (pytest, unittest)
      /^\s*FAILED\s+\S+/.test(line) ||
      /^\s*(?:FAIL|ERROR):\s+\S+\s+\([^)]+\)\s*$/.test(line) ||
      /^\s*Traceback \(most recent call last\):\s*$/.test(line) ||
      /^\s*E\s+(?:assert\b|[A-Za-z_][A-Za-z0-9_]*(?:Error|Exception):)/.test(line) ||
      /^\s*File\s+"[^"]+\.py",\s+line\s+\d+/.test(line) ||
      /^\s*(?:AssertionError|ValueError|KeyError|AttributeError|ImportError|ModuleNotFoundError|RuntimeError|SyntaxError):/.test(
        line,
      ) ||
      /(?:^|\s)[^\s:]+\.py:\d+:/.test(line) ||
      // Go (go test)
      /^\s*---\s+FAIL:\s+/.test(line) ||
      /^\s*FAIL\t\S+/.test(line) ||
      /^\s*panic:\s+/.test(line) ||
      /(?:^|\s)[^\s:]+\.go:\d+:/.test(line) ||
      // Rust (cargo test)
      /^\s*test\s+\S+.*\.\.\.\s+FAILED\s*$/.test(line) ||
      /^\s*test result:\s*FAILED\b/.test(line) ||
      /\bpanicked\s+at\b/.test(line) ||
      /^\s*error\[E\d{4}\]:/.test(line) ||
      /(?:^|\s|-->\s*)[^\s:'"]+\.rs:\d+(?::\d+)?/.test(line)
    ) {
      push(line);
    }
  }
  return picked;
}

const GENERIC_TEST_STEM_STOP_WORDS: ReadonlySet<string> = new Set<string>([
  "index",
  "types",
  "type",
  "utils",
  "util",
  "constants",
  "helpers",
  "helper",
  "main",
  "mod",
  "lib",
  "config",
  "styles",
  "common",
]);

function extractMonorepoPackagePrefix(relPath: string): string | null {
  const clean = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const m = /^((?:packages|applications|apps|libs|services|crates)\/[^/]+)\//.exec(clean);
  return m !== null && m[1] !== undefined ? m[1] : null;
}

export function extractShellSearchScopePrefix(
  workspaceRoot: string,
  command: string,
): string | undefined {
  const pkgMatch =
    /(?:^|[\s"'=/])((?:packages|applications|apps|libs|services|crates)\/[A-Za-z0-9._-]+)(?:\/|[\s"']|$)/.exec(
      command,
    );
  if (pkgMatch !== null && pkgMatch[1] !== undefined) {
    return pkgMatch[1];
  }
  const srcMatch = /(?:^|[\s"'=/])(src\/[A-Za-z0-9._-]+)(?:\/|[\s"']|$)/.exec(command);
  if (srcMatch !== null && srcMatch[1] !== undefined) {
    if (existsSync(join(workspaceRoot, srcMatch[1]))) {
      return srcMatch[1];
    }
  }
  return undefined;
}

export function matchRelatedTestsForModifiedFiles(
  modifiedFiles: readonly string[],
  allTestFiles: readonly string[],
  limit = 6,
): readonly string[] {
  const scored = new Map<string, number>();

  for (const mod of modifiedFiles) {
    if (TEST_FILE_RE.test(mod)) {
      scored.set(mod, (scored.get(mod) ?? 0) + 1000);
      continue;
    }
    const base = basename(mod, extname(mod)).toLowerCase();
    const dirTokens = new Set(tokenizePath(dirname(mod)));
    if (base.length < 2 || GENERIC_TEST_STEM_STOP_WORDS.has(base)) continue;
    const modPkg = extractMonorepoPackagePrefix(mod);

    for (const tf of allTestFiles) {
      if (modPkg !== null && !tf.startsWith(`${modPkg}/`)) {
        continue;
      }
      const tfBase = basename(tf, extname(tf))
        .toLowerCase()
        .replace(/(?:[.-](?:test|spec)|_test)$/, "")
        .replace(/^test_/, "");
      if (tfBase.length < 2 || GENERIC_TEST_STEM_STOP_WORDS.has(tfBase)) continue;
      let score = 0;
      if (tfBase === base) score += 500;
      else if (tfBase.includes(base) || base.includes(tfBase)) score += 200;

      if (score > 0) {
        const tfDirTokens = tokenizePath(dirname(tf));
        for (const tok of tfDirTokens) {
          if (tok.length >= 3 && dirTokens.has(tok)) score += 40;
        }
        scored.set(tf, Math.max(scored.get(tf) ?? 0, score));
      }
    }
  }

  return [...scored.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([p]) => p);
}

export function rankStringMatches(
  needle: string,
  candidates: readonly string[],
  limit = 6,
): readonly string[] {
  const n = needle.toLowerCase();
  const scored: { readonly item: string; readonly score: number }[] = [];
  for (const c of candidates) {
    const cl = c.toLowerCase();
    let score = 0;
    if (cl === n) score = 500;
    else if (cl.startsWith(n) || n.startsWith(cl)) score = 300;
    else if (cl.includes(n) || n.includes(cl)) score = 200;
    else {
      const d = levenshteinBounded(n, cl, 4);
      if (d <= 4) score = 180 - d * 35;
    }
    if (score > 0) scored.push({ item: c, score });
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.item.localeCompare(b.item)));
  return scored.slice(0, limit).map((x) => x.item);
}

const NOISY_SEARCH_TARGET_RE =
  /(?:node_modules\/|\b(?:package\.json|tsconfig(?:\.[a-z0-9-]+)?\.json|CHANGELOG\.md|yarn\.lock)\b)/i;

const NODE_MODULES_ACCESS_RE = /\bnode_modules\/[^\s"'`|;]+/i;
const NODE_MODULES_EXCLUSION_FLAG_RE =
  /(?:-not\s+!?|!\s+)-i?path\s+['"]?[^'"\s]*node_modules[^'"\s]*['"]?|--exclude(?:-[a-z-]+)?(?:=|\s+)['"]?[^'"\s]*node_modules[^'"\s]*['"]?|-g\s+['"]![^'"\s]*node_modules[^'"\s]*['"]?/gi;
const NODE_MODULES_DTS_LOOKUP_RE =
  /\.d\.[cm]?ts\b|\\\.d\\\.ts|\*\.d\.ts|--include\s*=?\s*['"]?\*\.d\.ts/i;
const COMPOUND_WORKSPACE_SRC_RE =
  /(?:&&|;)\s*[^&;]*\b(?:src|packages|test|tests|__tests__|lib)\/|^(?:[^&;]*\b(?:src|packages|test|tests|__tests__|lib)\/[^&;]*)(?:&&|;)/;

/**
 * Returns true when a shell command or file path directly inspects implementation internals
 * inside `node_modules/` (e.g. `react-dom.development.js`) rather than `.d.ts` types,
 * exclusion flags (`-not -path '*node_modules*'`, `--exclude`), `.bin/` executables,
 * or compound `&&` commands touching workspace `src/`.
 */
export function isNodeModulesInternalAccess(commandOrPath: string): boolean {
  const withoutExclusions = commandOrPath.replace(NODE_MODULES_EXCLUSION_FLAG_RE, " ");
  if (!NODE_MODULES_ACCESS_RE.test(withoutExclusions)) return false;
  // Allow running local binaries (node_modules/.bin/)
  if (/\bnode_modules\/\.bin\//.test(withoutExclusions)) return false;
  // Allow inspecting or filtering type declarations (*.d.ts, grep '\.d\.ts', --include="*.d.ts")
  if (
    NODE_MODULES_DTS_LOOKUP_RE.test(withoutExclusions) &&
    !/node_modules\/[^\s"'`|;]+\.(?:js|cjs|mjs)\b/i.test(withoutExclusions)
  ) {
    return false;
  }
  // Never flag compound `&&` / `;` commands that also inspect workspace `src/`/`packages/`/`tests/`
  if (COMPOUND_WORKSPACE_SRC_RE.test(withoutExclusions)) {
    return false;
  }
  return true;
}

export function extractSearchPattern(command: string): string | null {
  if (NOISY_SEARCH_TARGET_RE.test(command)) {
    return null;
  }
  if (
    /(?:--include|-i?name)\s*=?\s*["']?\*\.(?:css|scss|pcss|less|svg|json|md|snap|ya?ml)["']?/i.test(
      command,
    )
  ) {
    return null;
  }

  // Only consider the first command segment before a pipe/chain so compound `grep ...; find ...` never fires noisy map:
  const primarySegment = command.split(/[|;&]/)[0] ?? command;

  // Match grep / rg / git grep / find -name / -iname patterns (skip secondary piped filters like `ls | grep`)
  const findMatch = /\bfind\b.*?(?:-i?name|-path)\s+["']?\*?([A-Za-z0-9_.-]{3,})\*?["']?/.exec(
    primarySegment,
  );
  if (findMatch?.[1]) {
    const cleaned = findMatch[1].replace(/^\*+|\*+$/g, "");
    return cleaned.includes("*") || cleaned.length < 3 ? null : cleaned;
  }

  const grepMatch =
    /\b(?:rg|grep|egrep|fgrep|git\s+grep)\b(?:\s+-[A-Za-z0-9]+(?:\s+\d+)?)*\s+(?:-e\s+)?["']?([A-Za-z0-9_./:-]{3,})["']?/.exec(
      primarySegment,
    );
  if (grepMatch?.[1] && !grepMatch[1].startsWith("-")) {
    return grepMatch[1];
  }
  return null;
}

const JEST_PARSE_FAILURE_RE =
  /@babel\/parser|\bSyntaxError\b|\bUnexpected token\b|\bJest encountered an unexpected token\b/i;

const SUBPACKAGE_ZERO_TESTS_RE =
  /\bNo tests found\b|\b0 tests ran\b|\bfound no tests\b|\bno test files\b|\bno test files found\b|\bcollected 0 items\b|\bRan 0 tests\b|\bno tests to run\b|\[no test files\]|\[no tests to run\]|\btest result:\s+ok\.\s+0\s+passed;\s+0\s+failed\b/i;

const SUBPACKAGE_MODULE_OR_CONFIG_MISMATCH_RE =
  /\bCannot find module\b|\bModuleNotFoundError\b|\bNo module named\b|\bCould not locate module\b|\brootDir\b/i;

const JEST_CONTEXT_RE =
  /\bjest\b|\bJest encountered an unexpected token\b|jest-runtime|@jest\/transform/i;

const POLYGLOT_TEST_OUTPUT_CONTEXT_RE =
  /\b(?:jest|vitest|pytest|unittest|cargo\s+test|go\s+test|No tests found|collected 0 items|test result:|no test files|no tests to run)\b|@babel\/parser|jest-runtime|@jest\/transform/i;

const MONOREPO_SUBPACKAGE_PATH_RE =
  /(?:^|[\s"'`(/])((?:packages|applications|apps|libs|services|crates)\/[A-Za-z0-9_.-]+)(?:\/([^\s"'`:,)]+))?/g;

const JEST_CONFIG_FILENAMES: readonly string[] = [
  "jest.config.js",
  "jest.config.ts",
  "jest.config.cjs",
  "jest.config.mjs",
  "jest.config.json",
] as const;

const VITEST_CONFIG_FILENAMES: readonly string[] = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
] as const;

function escapeShellRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function commandAlreadyTargetsSubpackageConfig(command: string, subpackageDir: string): boolean {
  const escaped = escapeShellRe(subpackageDir);
  const cdRe = new RegExp(`(?:^|[;&|]\\s*|\\s)cd\\s+["']?\\.?/?${escaped}(?:/|\\s|["']|&&|;|$)`);
  if (cdRe.test(command)) return true;
  const configRe = new RegExp(
    `(?:--config|-c)(?:=|\\s+)["']?\\.?/?${escaped}/(?:jest|vitest)\\.config\\.`,
    "i",
  );
  return configRe.test(command);
}

function classifySubpackageTestFailureReason(
  cleanOutput: string,
): SubpackageTestFailureReason | null {
  if (JEST_PARSE_FAILURE_RE.test(cleanOutput)) {
    return "parse_failure";
  }
  if (SUBPACKAGE_ZERO_TESTS_RE.test(cleanOutput)) {
    return "zero_tests";
  }
  if (SUBPACKAGE_MODULE_OR_CONFIG_MISMATCH_RE.test(cleanOutput)) {
    return "module_or_config_mismatch";
  }
  return null;
}

/**
 * Pure extractor identifying monorepo subpackages (`packages/*`, `applications/*`,
 * `apps/*`, `libs/*`, `services/*`, `crates/*`) referenced in a failing test command
 * or output (parse failures, zero-test runs, or module/rootDir/config mismatches).
 */
export function extractSubpackageRunnerCandidates(
  command: string,
  output: string,
): readonly SubpackageRunnerCandidate[] {
  const cleanOutput = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const hasTestContext =
    TEST_RUNNER_CMD_RE.test(command) ||
    JEST_CONTEXT_RE.test(command) ||
    POLYGLOT_TEST_OUTPUT_CONTEXT_RE.test(cleanOutput);
  if (!hasTestContext) {
    return [];
  }
  const reason = classifySubpackageTestFailureReason(cleanOutput);
  if (reason === null) {
    return [];
  }

  const bySubpackage = new Map<string, string | null>();
  const collectFrom = (text: string): void => {
    MONOREPO_SUBPACKAGE_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null = MONOREPO_SUBPACKAGE_PATH_RE.exec(text);
    while (m !== null) {
      const subDir = (m[1] ?? "").trim();
      const rawRel = (m[2] ?? "").trim().replace(/:\d+(?::\d+)?$/, "").replace(/[.,;]+$/, "");
      if (subDir.length > 0 && !commandAlreadyTargetsSubpackageConfig(command, subDir)) {
        const cleanedRel =
          rawRel.length > 0 &&
          !rawRel.startsWith("node_modules/") &&
          !rawRel.startsWith("jest.config.") &&
          !rawRel.startsWith("vitest.config.")
            ? rawRel
            : null;
        const existing = bySubpackage.get(subDir);
        if (existing === undefined) {
          bySubpackage.set(subDir, cleanedRel);
        } else if (existing === null && cleanedRel !== null) {
          bySubpackage.set(subDir, cleanedRel);
        }
      }
      m = MONOREPO_SUBPACKAGE_PATH_RE.exec(text);
    }
  };

  // Prefer command arguments first so the suggested command uses the exact test path the user ran
  collectFrom(command);
  collectFrom(cleanOutput);

  return [...bySubpackage.entries()].map(([subpackageDir, relativeTarget]) => ({
    subpackageDir,
    relativeTarget,
    reason,
  }));
}

/**
 * Pure extractor identifying monorepo subpackages (`packages/<pkg>` or `applications/<app>`)
 * referenced in a Jest command or Babel/SyntaxError/Unexpected-token output when run from
 * monorepo root without the subpackage's own `jest.config.*`.
 */
export function extractMonorepoJestSubpackageCandidates(
  command: string,
  output: string,
): readonly JestSubpackageCandidate[] {
  const cleanOutput = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  if (!JEST_CONTEXT_RE.test(command) && !JEST_CONTEXT_RE.test(cleanOutput)) {
    return [];
  }
  if (!JEST_PARSE_FAILURE_RE.test(cleanOutput)) {
    return [];
  }
  return extractSubpackageRunnerCandidates(command, cleanOutput)
    .filter((c) => c.reason === "parse_failure")
    .map(({ subpackageDir, relativeTarget }) => ({ subpackageDir, relativeTarget }));
}

function detectWorkspacePackageManager(workspaceRoot: string): "yarn" | "pnpm" | "bun" | "npm" {
  if (existsSync(join(workspaceRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(workspaceRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(workspaceRoot, "bun.lockb")) || existsSync(join(workspaceRoot, "bun.lock"))) {
    return "bun";
  }
  return "npm";
}

function formatPackageManagerScriptCommand(
  pm: "yarn" | "pnpm" | "bun" | "npm",
  scriptName: string,
): string {
  if (pm === "yarn") return `yarn ${scriptName}`;
  if (pm === "pnpm") return `pnpm ${scriptName}`;
  if (pm === "bun") return `bun run ${scriptName}`;
  return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
}

/**
 * Inspect a single monorepo subpackage directory on disk for polyglot test runner configs:
 * `jest.config.*`, `vitest.config.*`, `package.json` (`scripts.test`, `scripts["test:ci"]`,
 * inline `"jest"`), `pyproject.toml`/`pytest.ini`, `Cargo.toml`, and `go.mod`.
 */
export function inspectSubpackageTestRunner(
  workspaceRoot: string,
  subpackageDir: string,
): PackageTestRunnerInfo | null {
  const normDir = subpackageDir.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (normDir.length === 0) return null;
  const absDir = join(workspaceRoot, normDir);
  if (!existsSync(absDir)) return null;

  for (const cfgFile of JEST_CONFIG_FILENAMES) {
    if (existsSync(join(absDir, cfgFile))) {
      const manifestPath = `${normDir}/${cfgFile}`;
      return {
        subpackageDir: normDir,
        runnerKind: "jest",
        manifestPath,
        baseCommand: "npx jest",
        altCommand: `npx jest --config ${manifestPath}`,
      };
    }
  }

  for (const cfgFile of VITEST_CONFIG_FILENAMES) {
    if (existsSync(join(absDir, cfgFile))) {
      const manifestPath = `${normDir}/${cfgFile}`;
      return {
        subpackageDir: normDir,
        runnerKind: "vitest",
        manifestPath,
        baseCommand: "npx vitest run",
        altCommand: `npx vitest run --config ${manifestPath}`,
      };
    }
  }

  const pkgJsonPath = join(absDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (isRecord(raw)) {
        const scripts = isRecord(raw["scripts"]) ? raw["scripts"] : null;
        const testScript =
          scripts !== null && typeof scripts["test"] === "string" && scripts["test"].trim().length > 0
            ? scripts["test"].trim()
            : null;
        const testCiScript =
          scripts !== null &&
          typeof scripts["test:ci"] === "string" &&
          scripts["test:ci"].trim().length > 0
            ? scripts["test:ci"].trim()
            : null;
        const hasInlineJest = isRecord(raw["jest"]);
        const manifestPath = `${normDir}/package.json`;

        if (testScript !== null || testCiScript !== null) {
          const pm = detectWorkspacePackageManager(workspaceRoot);
          const chosenScriptName = testScript !== null ? "test" : "test:ci";
          const chosenScriptBody = testScript ?? testCiScript ?? "";
          const baseCommand = formatPackageManagerScriptCommand(pm, chosenScriptName);
          const altCommand =
            hasInlineJest || /\bjest\b/i.test(chosenScriptBody)
              ? "npx jest"
              : /\bvitest\b/i.test(chosenScriptBody)
                ? "npx vitest run"
                : undefined;
          return {
            subpackageDir: normDir,
            runnerKind: "package_script",
            manifestPath,
            baseCommand,
            packageManager: pm,
            ...(altCommand !== undefined ? { altCommand } : {}),
          };
        }

        if (hasInlineJest) {
          return {
            subpackageDir: normDir,
            runnerKind: "jest",
            manifestPath,
            baseCommand: "npx jest",
            altCommand: `npx jest --config ${manifestPath}`,
          };
        }
      }
    } catch {
      // ignore malformed subpackage package.json
    }
  }

  if (existsSync(join(absDir, "pytest.ini"))) {
    return {
      subpackageDir: normDir,
      runnerKind: "pytest",
      manifestPath: `${normDir}/pytest.ini`,
      baseCommand: "pytest",
    };
  }

  if (existsSync(join(absDir, "pyproject.toml"))) {
    return {
      subpackageDir: normDir,
      runnerKind: "pytest",
      manifestPath: `${normDir}/pyproject.toml`,
      baseCommand: "pytest",
    };
  }

  if (existsSync(join(absDir, "Cargo.toml"))) {
    return {
      subpackageDir: normDir,
      runnerKind: "cargo",
      manifestPath: `${normDir}/Cargo.toml`,
      baseCommand: "cargo test",
    };
  }

  if (existsSync(join(absDir, "go.mod"))) {
    return {
      subpackageDir: normDir,
      runnerKind: "go",
      manifestPath: `${normDir}/go.mod`,
      baseCommand: "go test",
    };
  }

  return null;
}

/**
 * Per-workspace cached polyglot runner index (`Map<subpackageDir, PackageTestRunnerInfo | null>`)
 * ensuring subpackage manifests are read from disk at most once per subpackage.
 */
export class PackageRunnerIndex {
  private readonly workspaceRoot: string;
  private readonly cache = new Map<string, PackageTestRunnerInfo | null>();
  private manifestReads = 0;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  get(subpackageDir: string): PackageTestRunnerInfo | null {
    const normDir = subpackageDir.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (normDir.length === 0) return null;
    if (this.cache.has(normDir)) {
      return this.cache.get(normDir) ?? null;
    }
    this.manifestReads += 1;
    const info = inspectSubpackageTestRunner(this.workspaceRoot, normDir);
    this.cache.set(normDir, info);
    return info;
  }

  getManifestReadCount(): number {
    return this.manifestReads;
  }

  getCachedSize(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.manifestReads = 0;
  }
}

function buildSubpackageRunnerSuggestions(
  info: PackageTestRunnerInfo,
  relativeTarget: string | null,
): readonly string[] {
  const dir = info.subpackageDir;
  if (info.runnerKind === "jest") {
    const cmdCd =
      relativeTarget !== null
        ? `cd ${dir} && npx jest ${relativeTarget}`
        : `cd ${dir} && npx jest <test-file>`;
    const cmdCfg =
      relativeTarget !== null
        ? `npx jest --config ${info.manifestPath} ${dir}/${relativeTarget}`
        : `npx jest --config ${info.manifestPath} <test-file>`;
    return [cmdCd, cmdCfg];
  }
  if (info.runnerKind === "vitest") {
    const cmdCd =
      relativeTarget !== null
        ? `cd ${dir} && npx vitest run ${relativeTarget}`
        : `cd ${dir} && npx vitest run <test-file>`;
    const cmdCfg =
      relativeTarget !== null
        ? `npx vitest run --config ${info.manifestPath} ${dir}/${relativeTarget}`
        : `npx vitest run --config ${info.manifestPath} <test-file>`;
    return [cmdCd, cmdCfg];
  }
  if (info.runnerKind === "package_script") {
    const targetSep = info.packageManager === "npm" ? " -- " : " ";
    const primary =
      relativeTarget !== null
        ? `cd ${dir} && ${info.baseCommand}${targetSep}${relativeTarget}`
        : `cd ${dir} && ${info.baseCommand}`;
    if (info.altCommand !== undefined && relativeTarget !== null) {
      return [primary, `cd ${dir} && ${info.altCommand} ${relativeTarget}`];
    }
    return [primary];
  }
  if (info.runnerKind === "pytest") {
    const target = relativeTarget !== null ? ` ${relativeTarget}` : "";
    return [`cd ${dir} && pytest${target}`];
  }
  if (info.runnerKind === "cargo") {
    return [`cd ${dir} && cargo test`];
  }
  // Go
  const goTarget =
    relativeTarget !== null && relativeTarget.includes("/")
      ? `./${dirname(relativeTarget)}/...`
      : "./...";
  return [`cd ${dir} && go test ${goTarget}`];
}

function formatSubpackageFailureSummary(
  info: PackageTestRunnerInfo,
  reason: SubpackageTestFailureReason,
): string {
  if (info.runnerKind === "jest" && reason === "parse_failure") {
    return `Jest Babel/parse failure in ${info.subpackageDir} (${info.manifestPath} exists)`;
  }
  const reasonLabel =
    reason === "parse_failure"
      ? "test parse/config failure"
      : reason === "zero_tests"
        ? "0 tests found"
        : "module/rootDir mismatch";
  return `Subpackage ${reasonLabel} in ${info.subpackageDir} (${info.manifestPath} exists)`;
}

/**
 * Detect a monorepo subpackage test runner mismatch (parse failure, zero tests found,
 * or module/rootDir mismatch) using a cached `PackageRunnerIndex`, and return a concise
 * actionable `shell:` suggestion (`cd <pkg> && ...`).
 */
export function detectSubpackageTestRunnerHint(
  workspaceRoot: string,
  command: string,
  output: string,
  runnerIndex?: PackageRunnerIndex,
): SubpackageRunnerHint | null {
  const candidates = extractSubpackageRunnerCandidates(command, output);
  if (candidates.length === 0) return null;
  const idx = runnerIndex ?? new PackageRunnerIndex(workspaceRoot);

  for (const cand of candidates) {
    const info = idx.get(cand.subpackageDir);
    if (info === null) continue;
    const isLegacyJestParse =
      info.runnerKind === "jest" &&
      cand.reason === "parse_failure" &&
      !info.manifestPath.endsWith("/package.json");
    const suggestions = buildSubpackageRunnerSuggestions(info, cand.relativeTarget);
    const summary = formatSubpackageFailureSummary(info, cand.reason);
    return {
      subpackageDir: cand.subpackageDir,
      manifestPath: info.manifestPath,
      runnerKind: info.runnerKind,
      relativeTarget: cand.relativeTarget,
      reason: cand.reason,
      hint: {
        kind: isLegacyJestParse ? "jest_subpackage_config" : "subpackage_test_runner",
        summary,
        suggestions,
      },
    };
  }
  return null;
}

/**
 * Detect a monorepo Jest parse/Babel failure where the targeted subpackage (`packages/<pkg>`
 * or `applications/<app>`) has its own `jest.config.*` file on disk, and build a concise
 * 1-line `shell:` hint pointing to `cd <pkg> && npx jest ...` or `--config <pkg>/jest.config.*`.
 */
export function detectJestSubpackageConfigHint(
  workspaceRoot: string,
  command: string,
  output: string,
): JestSubpackageConfigHint | null {
  const candidates = extractMonorepoJestSubpackageCandidates(command, output);
  for (const cand of candidates) {
    for (const cfgFile of JEST_CONFIG_FILENAMES) {
      const absCfg = join(workspaceRoot, cand.subpackageDir, cfgFile);
      if (existsSync(absCfg)) {
        const configPath = `${cand.subpackageDir}/${cfgFile}`;
        const relTarget = cand.relativeTarget;
        const cmdCd =
          relTarget !== null
            ? `cd ${cand.subpackageDir} && npx jest ${relTarget}`
            : `cd ${cand.subpackageDir} && npx jest <test-file>`;
        const cmdCfg =
          relTarget !== null
            ? `npx jest --config ${configPath} ${cand.subpackageDir}/${relTarget}`
            : `npx jest --config ${configPath} <test-file>`;
        return {
          subpackageDir: cand.subpackageDir,
          configPath,
          relativeTarget: relTarget,
          hint: {
            kind: "jest_subpackage_config",
            summary: `Jest Babel/parse failure in ${cand.subpackageDir} (${configPath} exists)`,
            suggestions: [cmdCd, cmdCfg],
          },
        };
      }
    }
  }
  return null;
}

export function formatShellHints(hints: readonly ShellHint[]): string {
  if (hints.length === 0) return "";
  return hints
    .map((h) => {
      if (h.kind === "graph_map") {
        return h.summary;
      }
      return formatUnifiedHint({
        kind: "shell",
        detail: h.summary,
        ...(h.suggestions.length > 0 ? { action: h.suggestions.join(", ") } : {}),
      });
    })
    .join("\n");
}

// ---------- Workspace Index Adapter (Impure) ----------

function parseMakefileTargets(workspaceRoot: string): readonly string[] {
  const mk = join(workspaceRoot, "Makefile");
  if (!existsSync(mk)) return [];
  try {
    const content = readFileSync(mk, "utf8");
    const targets = new Set<string>();
    for (const line of content.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:/.exec(line);
      if (m?.[1] && !m[1].startsWith(".")) targets.add(m[1]);
    }
    return [...targets].slice(0, 60);
  } catch {
    return [];
  }
}

function parsePackageJson(workspaceRoot: string): {
  readonly scripts: Readonly<Record<string, string>>;
  readonly packageManager: "yarn" | "pnpm" | "bun" | "npm" | null;
} {
  const pkgPath = join(workspaceRoot, "package.json");
  let scripts: Record<string, string> = {};
  if (existsSync(pkgPath)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (isRecord(raw) && isRecord(raw["scripts"])) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw["scripts"])) {
          if (typeof v === "string") out[k] = v;
        }
        scripts = out;
      }
    } catch {
      // ignore invalid package.json
    }
  }

  let packageManager: "yarn" | "pnpm" | "bun" | "npm" | null = null;
  if (existsSync(join(workspaceRoot, "yarn.lock"))) packageManager = "yarn";
  else if (existsSync(join(workspaceRoot, "pnpm-lock.yaml"))) packageManager = "pnpm";
  else if (existsSync(join(workspaceRoot, "bun.lockb")) || existsSync(join(workspaceRoot, "bun.lock"))) {
    packageManager = "bun";
  } else if (existsSync(pkgPath)) {
    packageManager = "npm";
  }
  return { scripts, packageManager };
}

function listLocalBins(workspaceRoot: string): readonly string[] {
  const binDir = join(workspaceRoot, "node_modules", ".bin");
  if (!existsSync(binDir)) return [];
  try {
    return readdirSync(binDir)
      .filter((name) => !name.startsWith("."))
      .sort()
      .slice(0, 120);
  } catch {
    return [];
  }
}

function listWorkspaceFiles(workspaceRoot: string): readonly string[] {
  try {
    const out = execFileSync("git", ["ls-files"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

function listModifiedFiles(workspaceRoot: string): readonly string[] {
  try {
    const out = execFileSync("git", ["diff", "--name-only"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

function buildWorkspaceShellIndex(workspaceRoot: string): WorkspaceShellIndex {
  const files = listWorkspaceFiles(workspaceRoot);
  const testFiles = files.filter((f) => TEST_FILE_RE.test(f));
  const { scripts, packageManager } = parsePackageJson(workspaceRoot);
  const makeTargets = parseMakefileTargets(workspaceRoot);
  const localBins = listLocalBins(workspaceRoot);
  return {
    workspaceRoot,
    loadedAtMs: Date.now(),
    files,
    testFiles,
    packageScripts: scripts,
    makeTargets,
    localBins,
    packageManager,
  };
}

export class ShellIdeEngine {
  private readonly cache = new Map<string, WorkspaceShellIndex>();
  private readonly runnerIndexes = new Map<string, PackageRunnerIndex>();

  getPackageRunnerIndex(workspaceRoot: string): PackageRunnerIndex {
    const existing = this.runnerIndexes.get(workspaceRoot);
    if (existing !== undefined) {
      return existing;
    }
    const created = new PackageRunnerIndex(workspaceRoot);
    this.runnerIndexes.set(workspaceRoot, created);
    return created;
  }

  getIndex(workspaceRoot: string): Result<DaemonError, WorkspaceShellIndex> {
    if (!existsSync(workspaceRoot)) {
      return Err({
        code: "WORKSPACE_NOT_FOUND",
        message: `Workspace directory does not exist: ${workspaceRoot}`,
      });
    }
    const existing = this.cache.get(workspaceRoot);
    if (existing !== undefined && Date.now() - existing.loadedAtMs < INDEX_TTL_MS) {
      return Ok(existing);
    }
    const fresh = buildWorkspaceShellIndex(workspaceRoot);
    this.cache.set(workspaceRoot, fresh);
    return Ok(fresh);
  }

  analyzeAfterShell(
    workspaceRoot: string,
    params: ShellAfterParams,
  ): Result<DaemonError, ShellAfterResult> {
    const t0 = performance.now();
    const indexRes = this.getIndex(workspaceRoot);
    if (indexRes.tag === "Err") return indexRes;
    const idx = indexRes.value;

    // Graph-accelerated map hint ONLY when a grep/rg/find search returned 0 matches
    // (never spam map: when exitCode === 0 and grep already found matches).
    const searchReturnedEmpty = params.exitCode !== 0 || params.stdout.trim().length === 0;
    const searchPattern = searchReturnedEmpty ? extractSearchPattern(params.command) : null;
    const searchScope =
      searchPattern !== null
        ? extractShellSearchScopePrefix(workspaceRoot, params.command)
        : undefined;
    const graphMapHint =
      searchPattern !== null
        ? WingboxMemoryGraph.loadForWorkspace(workspaceRoot)?.querySearchMap(
            searchPattern,
            3,
            searchScope,
          ) ?? null
        : null;

    // Even when exitCode === 0 (e.g. `cat missing.ts | head`, `No tests found, exiting with code 0`,
    // or piped `npx jest ... | head`), check for monorepo subpackage test runner mismatches
    // and stderr ENOENT missing paths
    const combined = `${params.stderr}\n${params.stdout}`;
    const subpackageRunnerHint = detectSubpackageTestRunnerHint(
      workspaceRoot,
      params.command,
      combined,
      this.getPackageRunnerIndex(workspaceRoot),
    );

    if (params.exitCode === 0) {
      const zeroExitHints: ShellHint[] = [];
      if (graphMapHint !== null) {
        zeroExitHints.push({ kind: "graph_map", summary: graphMapHint, suggestions: [] });
      }
      if (subpackageRunnerHint !== null) {
        zeroExitHints.push(subpackageRunnerHint.hint);
      }
      if (params.stderr.trim().length > 0) {
        const missingFromStderr = extractMissingPaths(params.stderr);
        for (const missing of missingFromStderr) {
          if (zeroExitHints.length >= 2) break;
          const matches = findClosestPaths(missing, idx.files, 5);
          if (matches.length > 0) {
            zeroExitHints.push({
              kind: "path_autocomplete",
              summary: `Path not found: ${missing} — closest files in repository:`,
              suggestions: matches,
            });
          }
        }
      }
      return Ok({
        workspaceRoot,
        hints: zeroExitHints,
        formatted: formatShellHints(zeroExitHints),
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
      });
    }

    const hints: ShellHint[] = [];
    const maxHints = Math.max(1, Math.min(params.maxHints ?? 4, 6));

    if (graphMapHint !== null) {
      hints.push({ kind: "graph_map", summary: graphMapHint, suggestions: [] });
    }

    if (subpackageRunnerHint !== null && hints.length < maxHints) {
      hints.push(subpackageRunnerHint.hint);
    }

    // 1. Path autocomplete on ENOENT / No such file
    const missingPaths = extractMissingPaths(combined);
    for (const missing of missingPaths) {
      if (hints.length >= maxHints) break;
      const matches = findClosestPaths(missing, idx.files, 5);
      if (matches.length > 0) {
        hints.push({
          kind: "path_autocomplete",
          summary: `Path not found: ${missing} — closest files in repository:`,
          suggestions: matches,
        });
      }
    }

    // 2. Unknown package.json / Makefile script
    const unknownScript = extractUnknownScript(combined);
    if (unknownScript !== null && hints.length < maxHints) {
      const allScripts = [...Object.keys(idx.packageScripts), ...idx.makeTargets];
      const ranked = rankStringMatches(unknownScript, allScripts, 6);
      const fallback = ranked.length > 0 ? ranked : allScripts.slice(0, 8);
      if (fallback.length > 0) {
        hints.push({
          kind: "script_autocomplete",
          summary: `Unknown script/target "${unknownScript}" — available scripts:`,
          suggestions: fallback.map((name) =>
            idx.packageScripts[name] ? `${name}: ${idx.packageScripts[name].slice(0, 80)}` : name,
          ),
        });
      }
    }

    // 3. Command not found -> local node_modules/.bin + package scripts
    const missingCmd = extractNotFoundCommand(combined);
    if (missingCmd !== null && hints.length < maxHints) {
      const binMatches = rankStringMatches(missingCmd, idx.localBins, 5);
      const scriptMatches = rankStringMatches(missingCmd, Object.keys(idx.packageScripts), 4);
      const suggestions: string[] = [];
      for (const b of binMatches) suggestions.push(`./node_modules/.bin/${b}`);
      for (const s of scriptMatches) {
        const pm = idx.packageManager ?? "npm run";
        suggestions.push(`${pm} ${s}`);
      }
      if (suggestions.length > 0) {
        hints.push({
          kind: "command_autocomplete",
          summary: `Command not found: "${missingCmd}" — available local tools/scripts:`,
          suggestions,
        });
      }
    }

    // 4. Unknown CLI flag hint
    const badFlag = extractUnknownFlag(combined);
    if (badFlag !== null && hints.length < maxHints) {
      hints.push({
        kind: "flag_autocomplete",
        summary: `Invalid CLI option "${badFlag.flag}" — run the tool with --help to inspect valid flags.`,
        suggestions: [],
      });
    }

    // 5. Targeted test recommendations & compact failure digest for test commands
    if (TEST_RUNNER_CMD_RE.test(params.command) && hints.length < maxHints) {
      const modified = listModifiedFiles(workspaceRoot);
      const relatedTests = matchRelatedTestsForModifiedFiles(modified, idx.testFiles, 5);
      if (relatedTests.length > 0 && params.exitCode === 124) {
        hints.push({
          kind: "targeted_tests",
          summary: "Test command timed out — run targeted test files matching modified sources:",
          suggestions: relatedTests,
        });
      }

      if (hints.length < maxHints) {
        const digest = extractCompactTestFailures(combined, 10);
        if (digest.length > 0) {
          hints.push({
            kind: "test_failure_digest",
            summary: "Compact test failure summary:",
            suggestions: digest,
          });
        }
      }
    }

    const formatted = formatShellHints(hints);
    return Ok({
      workspaceRoot,
      hints,
      formatted,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    });
  }

  complete(
    workspaceRoot: string,
    params: ShellCompleteParams,
  ): Result<DaemonError, ShellCompleteResult> {
    const t0 = performance.now();
    const indexRes = this.getIndex(workspaceRoot);
    if (indexRes.tag === "Err") return indexRes;
    const idx = indexRes.value;

    const kind: ShellCompleteKind = params.kind ?? "all";
    const limit = Math.max(1, Math.min(params.limit ?? 8, 20));
    const q = params.query.trim();

    const paths =
      kind === "all" || kind === "path" ? findClosestPaths(q, idx.files, limit) : [];
    const scripts =
      kind === "all" || kind === "script"
        ? (q.length > 0
            ? rankStringMatches(q, [...Object.keys(idx.packageScripts), ...idx.makeTargets], limit)
            : [...Object.keys(idx.packageScripts), ...idx.makeTargets].slice(0, limit))
        : [];
    const tests =
      kind === "all" || kind === "test"
        ? (q.length > 0
            ? findClosestPaths(q, idx.testFiles, limit)
            : matchRelatedTestsForModifiedFiles(listModifiedFiles(workspaceRoot), idx.testFiles, limit))
        : [];

    return Ok({
      workspaceRoot,
      query: q,
      kind,
      paths,
      scripts,
      tests,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    });
  }
}
