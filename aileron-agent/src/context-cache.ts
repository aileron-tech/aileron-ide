// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface CompactionOutcome {
  readonly text: string;
  readonly compacted: boolean;
  readonly bytesSaved: number;
  readonly strippedLines: number;
}

export interface ReadCacheEntry {
  readonly path: string;
  readonly contentHash: string;
  readonly firstTurn: number;
  readonly lastSeenTurn: number;
  readonly lineCount: number;
  readonly charCount: number;
}

export interface FileReadCacheState {
  readonly entries: ReadonlyMap<string, ReadCacheEntry>;
  readonly blockedWritePaths: ReadonlySet<string>;
  readonly dedupedCount: number;
  readonly bytesSaved: number;
}

export type ReadCacheDecision =
  | { readonly tag: "Miss"; readonly nextState: FileReadCacheState }
  | {
      readonly tag: "Hit";
      readonly nextState: FileReadCacheState;
      readonly anchorText: string;
      readonly bytesSaved: number;
    };

const TEST_OR_BUILD_CMD_RE =
  /\b(?:jest|vitest|mocha|ava|tap|pytest|cargo\s+test|go\s+test|nx\s+run|tsc|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+test)\b/i;

const PASS_NOISE_LINE_RE =
  /^\s*(?:PASS\s+\S+|[✓✔√]\s+.+|npm notice\b.*|\[INFO\]\s+Downloading.*|>\s+\S+@\S+\s+test\b.*|Ran all test suites matching.*|Determining test suites to run.*)\s*$/;

const KEEP_IMPORTANT_LINE_RE =
  /\b(?:FAIL|ERROR|Error:|AssertionError|Expected|Received|TS\d{4}|Test Suites:|Tests:|Snapshots:|Time:|Ran all test suites)\b|\b\d+\s+(?:passed|failed|passing|failing)\b|^\s*[✕×✗✖●]\s+/;

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const MIN_COMPACT_CHARS = 1200;
const MIN_SAVED_CHARS = 300;
const MIN_DEDUP_CHARS = 400;
const MAX_READ_CACHE_TURN_GAP = 25;

export function compactVerboseBashOutput(
  command: string,
  output: string,
): CompactionOutcome {
  if (output.length < MIN_COMPACT_CHARS || !TEST_OR_BUILD_CMD_RE.test(command)) {
    return { text: output, compacted: false, bytesSaved: 0, strippedLines: 0 };
  }

  const lines = output.split(/\r?\n/);
  const kept: string[] = [];
  let strippedLines = 0;

  for (const rawLine of lines) {
    const clean = rawLine.replace(ANSI_ESCAPE_RE, "");
    if (PASS_NOISE_LINE_RE.test(clean) && !KEEP_IMPORTANT_LINE_RE.test(clean)) {
      strippedLines += 1;
      continue;
    }
    kept.push(rawLine);
  }

  if (strippedLines < 5) {
    return { text: output, compacted: false, bytesSaved: 0, strippedLines: 0 };
  }

  // Collapse runs of >2 blank lines created by stripping passing lines
  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of kept) {
    if (line.trim().length === 0) {
      blankRun += 1;
      if (blankRun <= 1) collapsed.push(line);
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }

  const body = collapsed.join("\n").trim();
  const footer = `[ctx-compact] stripped ${strippedLines} passing/noise lines (${output.length} -> ${body.length} chars; all failures and summaries preserved)`;
  const compactedText = body.length > 0 ? `${body}\n${footer}` : footer;
  const bytesSaved = output.length - compactedText.length;

  if (bytesSaved < MIN_SAVED_CHARS) {
    return { text: output, compacted: false, bytesSaved: 0, strippedLines: 0 };
  }

  return {
    text: compactedText,
    compacted: true,
    bytesSaved,
    strippedLines,
  };
}

export function createFileReadCache(): FileReadCacheState {
  return {
    entries: new Map<string, ReadCacheEntry>(),
    blockedWritePaths: new Set<string>(),
    dedupedCount: 0,
    bytesSaved: 0,
  };
}

function hashText(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function buildReadCacheKey(
  cwd: string,
  rawPath: string,
  offset?: number,
  limit?: number,
): string {
  const abs = resolve(cwd, rawPath);
  const rel = relative(cwd, abs).replace(/\\/g, "/");
  return `${rel}#o=${offset ?? 0}#l=${limit ?? -1}`;
}

export function checkAndUpdateReadCache(
  state: FileReadCacheState,
  cwd: string,
  rawPath: string,
  content: string,
  currentTurn: number,
  offset?: number,
  limit?: number,
): ReadCacheDecision {
  if (content.length < MIN_DEDUP_CHARS) {
    return { tag: "Miss", nextState: state };
  }

  const rel = relative(cwd, resolve(cwd, rawPath)).replace(/\\/g, "/");
  const key = buildReadCacheKey(cwd, rawPath, offset, limit);
  const contentHash = hashText(content);
  const prev = state.entries.get(key);
  const hadBlockedWrite = state.blockedWritePaths.has(rel);

  if (
    !hadBlockedWrite &&
    prev !== undefined &&
    prev.contentHash === contentHash &&
    currentTurn - prev.lastSeenTurn <= MAX_READ_CACHE_TURN_GAP
  ) {
    const sliceLabel =
      offset !== undefined || limit !== undefined
        ? ` (offset=${offset ?? 1}, limit=${limit ?? "end"})`
        : "";
    const anchorText = `[read-cache] Unchanged since turn #${prev.firstTurn}: ${rel}${sliceLabel} (${prev.lineCount} lines, ${prev.charCount} chars). Refer to earlier content above; pass offset/limit for a different slice.`;
    const saved = Math.max(0, content.length - anchorText.length);
    const nextEntries = new Map(state.entries);
    nextEntries.set(key, { ...prev, lastSeenTurn: currentTurn });
    return {
      tag: "Hit",
      nextState: {
        ...state,
        entries: nextEntries,
        dedupedCount: state.dedupedCount + 1,
        bytesSaved: state.bytesSaved + saved,
      },
      anchorText,
      bytesSaved: saved,
    };
  }

  const nextEntries = new Map(state.entries);
  nextEntries.set(key, {
    path: rawPath,
    contentHash,
    firstTurn: currentTurn,
    lastSeenTurn: currentTurn,
    lineCount: content.split(/\r?\n/).length,
    charCount: content.length,
  });
  let nextBlockedWritePaths = state.blockedWritePaths;
  if (hadBlockedWrite) {
    const updated = new Set(state.blockedWritePaths);
    updated.delete(rel);
    nextBlockedWritePaths = updated;
  }
  return {
    tag: "Miss",
    nextState: {
      ...state,
      entries: nextEntries,
      blockedWritePaths: nextBlockedWritePaths,
    },
  };
}

export function invalidateReadCacheForPath(
  state: FileReadCacheState,
  cwd: string,
  rawPath: string,
): FileReadCacheState {
  const rel = relative(cwd, resolve(cwd, rawPath)).replace(/\\/g, "/");
  const prefix = `${rel}#`;
  let removed = false;
  const nextEntries = new Map<string, ReadCacheEntry>();
  for (const [k, v] of state.entries) {
    if (k.startsWith(prefix)) {
      removed = true;
    } else {
      nextEntries.set(k, v);
    }
  }
  let nextBlockedWritePaths = state.blockedWritePaths;
  if (state.blockedWritePaths.has(rel)) {
    const updated = new Set(state.blockedWritePaths);
    updated.delete(rel);
    nextBlockedWritePaths = updated;
    removed = true;
  }
  return removed
    ? { ...state, entries: nextEntries, blockedWritePaths: nextBlockedWritePaths }
    : state;
}

/**
 * Mark a path as having an intervening blocked `write`/`edit` attempt:
 * clears all cached read slices for `rawPath` AND records `rel` in `blockedWritePaths`
 * so the next `read` of that path NEVER returns a `[read-cache] Unchanged since turn #N` stub.
 */
export function markBlockedWriteForPath(
  state: FileReadCacheState,
  cwd: string,
  rawPath: string,
): FileReadCacheState {
  const rel = relative(cwd, resolve(cwd, rawPath)).replace(/\\/g, "/");
  const prefix = `${rel}#`;
  const nextEntries = new Map<string, ReadCacheEntry>();
  for (const [k, v] of state.entries) {
    if (!k.startsWith(prefix)) {
      nextEntries.set(k, v);
    }
  }
  const nextBlockedWritePaths = new Set(state.blockedWritePaths);
  nextBlockedWritePaths.add(rel);
  return {
    ...state,
    entries: nextEntries,
    blockedWritePaths: nextBlockedWritePaths,
  };
}

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "out",
  "target",
  "__pycache__",
  ".venv",
]);

const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php|dart)$/i;

/**
 * Fast bounded count of workspace source files (stops once `cap` is reached).
 * Used by LoopGuard v2 to pick small-repo (<=100 files -> turn 15) vs large-repo (turn 30) nudge thresholds.
 */
export function countWorkspaceSourceFiles(cwd: string, cap = 101): number {
  const root = resolve(cwd);
  let count = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || count >= cap) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (count >= cap) return;
      if (IGNORED_DIRS.has(name) || name.startsWith(".")) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile() && SOURCE_EXT_RE.test(name)) {
        count += 1;
      }
    }
  };

  walk(root, 0);
  return count;
}

/**
 * Builds a 100% deterministic, byte-stable repository layout prefix for Turn 0.
 * Zero timestamps, zero host paths, lexicographically sorted so vLLM / Nebius
 * Automatic Prefix Caching (APC) shares the exact KV-cache prefix across sessions
 * and tasks in the same repository.
 */
export function buildCanonicalRepoPrefix(cwd: string, maxFiles = 120): string | null {
  const root = resolve(cwd);
  const collected: string[] = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || collected.length >= maxFiles * 3) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (IGNORED_DIRS.has(name) || name.startsWith(".")) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile() && SOURCE_EXT_RE.test(name)) {
        collected.push(relative(root, full).replace(/\\/g, "/"));
      }
    }
  };

  walk(root, 0);
  if (collected.length === 0) return null;

  collected.sort();
  const shown = collected.slice(0, maxFiles);
  const pkgSummary: string[] = [];
  try {
    const pkgRaw = readFileSync(join(root, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as Readonly<Record<string, unknown>>;
    const scripts =
      typeof pkg["scripts"] === "object" && pkg["scripts"] !== null
        ? Object.keys(pkg["scripts"] as Readonly<Record<string, unknown>>).sort()
        : [];
    if (typeof pkg["name"] === "string") {
      pkgSummary.push(`package: ${pkg["name"]}`);
    }
    if (scripts.length > 0) {
      pkgSummary.push(`scripts: ${scripts.slice(0, 16).join(", ")}`);
    }
  } catch {
    // non-node repo or invalid package.json
  }

  const lines: string[] = [
    "[repo-index] Canonical workspace map (deterministic for prefix caching):",
    ...pkgSummary.map((s) => `  ${s}`),
    `  files (${shown.length}/${collected.length}):`,
    ...shown.map((f) => `  - ${f}`),
  ];
  return lines.join("\n");
}
