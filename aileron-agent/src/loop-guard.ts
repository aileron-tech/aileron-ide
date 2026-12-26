// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";

export type LoopGuardDecision =
  | { readonly tag: "Ok"; readonly nudge?: string }
  | { readonly tag: "Block"; readonly reason: string; readonly message: string }
  | {
      readonly tag: "CoalesceRead";
      readonly reason: string;
      readonly path: string;
      readonly relPath: string;
      readonly revisited: boolean;
      readonly firstTurn: number;
      readonly nudge?: string;
    }
  | { readonly tag: "Warn"; readonly reason: string; readonly message: string }
  | { readonly tag: "Stop"; readonly reason: string; readonly message: string };

export interface ReadPathHistory {
  readonly smallLimitReads: number;
  readonly seenOffsets: ReadonlyMap<number, number>;
  readonly fullReadTurn: number | null;
  readonly coalesced: boolean;
}

export interface LoopGuardConfig {
  readonly knownTools?: readonly string[];
  readonly workspaceSourceFileCount?: number;
  readonly maxConsecutiveLoopBreaks?: number;
}

export interface LoopGuardEvalOptions {
  readonly currentTurn?: number;
}

export interface LoopGuardState {
  readonly cwd: string;
  readonly knownTools: ReadonlySet<string>;
  readonly seenEditSignatures: ReadonlySet<string>;
  readonly blockedSignatures: ReadonlyMap<string, number>;
  readonly blockedKeys: ReadonlyMap<string, number>;
  readonly blockedPathsSinceRead: ReadonlySet<string>;
  readonly sinceNovelEdit: readonly string[];
  readonly seenCallsSinceEdit: ReadonlyMap<string, number>;
  readonly readHistoryByPath: ReadonlyMap<string, ReadPathHistory>;
  readonly readCandidateCounts: ReadonlyMap<string, number>;
  readonly recentNoopFlags: readonly boolean[];
  readonly consecutiveUnknown: number;
  readonly totalUnknown: number;
  readonly ignoredZeroEditNudges: number;
  readonly consecutiveLoopBreaks: number;
  readonly totalLoopBreaks: number;
  readonly warnCount: number;
  readonly editCount: number;
  readonly turn: number;
  readonly zeroEditNudgeThreshold: number;
  readonly isLargeRepo: boolean;
  readonly maxConsecutiveLoopBreaks: number;
}

export type CoalescedReadResult =
  | { readonly coalesced: true; readonly text: string; readonly lineCount: number }
  | { readonly coalesced: false; readonly lineCount: number };

const DEFAULT_KNOWN_TOOLS: readonly string[] = ["read", "edit", "write", "bash", "repl"];
const MAX_TRACKED_SIGNATURES = 48;
const MAX_SIG_LENGTH = 512;
const SMALL_REPO_FILE_THRESHOLD = 100;
const SMALL_REPO_NUDGE_TURN = 15;
const LARGE_REPO_NUDGE_TURN = 50;
const LARGE_REPO_NUDGE_INTERVAL_TURNS = 10;
const LARGE_REPO_REVISIT_COOLDOWN_TURNS = 6;
const ZERO_EDIT_ESCALATE_THRESHOLD = 8;
const CUMULATIVE_UNKNOWN_WARN_THRESHOLD = 3;
const CUMULATIVE_UNKNOWN_STOP_THRESHOLD = 6;
const DEFAULT_MAX_CONSECUTIVE_LOOP_BREAKS = 5;
const WINDOWED_READ_SMALL_LIMIT = 40;
const WINDOWED_READ_MIN_COUNT = 3;
const DEFAULT_COALESCE_MAX_LINES = 300;

const SOURCE_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php|dart|c|cc|cpp|h|hpp)$/i;
const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|(?:\.test|\.spec|_test)\.[^./]+$|(?:^|\/)test_[^/]+\.py$/i;

function isStringArray(
  value: readonly string[] | LoopGuardConfig,
): value is readonly string[] {
  return Array.isArray(value);
}

export function createLoopGuardState(
  cwd: string,
  knownToolsOrConfig: readonly string[] | LoopGuardConfig = DEFAULT_KNOWN_TOOLS,
): LoopGuardState {
  const knownTools = isStringArray(knownToolsOrConfig)
    ? knownToolsOrConfig
    : (knownToolsOrConfig.knownTools ?? DEFAULT_KNOWN_TOOLS);
  const sourceFileCount = isStringArray(knownToolsOrConfig)
    ? undefined
    : knownToolsOrConfig.workspaceSourceFileCount;
  const maxConsecutiveLoopBreaks = isStringArray(knownToolsOrConfig)
    ? DEFAULT_MAX_CONSECUTIVE_LOOP_BREAKS
    : Math.max(
        2,
        knownToolsOrConfig.maxConsecutiveLoopBreaks ?? DEFAULT_MAX_CONSECUTIVE_LOOP_BREAKS,
      );

  const isLargeRepo =
    sourceFileCount !== undefined && sourceFileCount > SMALL_REPO_FILE_THRESHOLD;
  const zeroEditNudgeThreshold = isLargeRepo ? LARGE_REPO_NUDGE_TURN : SMALL_REPO_NUDGE_TURN;

  return {
    cwd: resolve(cwd),
    knownTools: new Set(knownTools),
    seenEditSignatures: new Set<string>(),
    blockedSignatures: new Map<string, number>(),
    blockedKeys: new Map<string, number>(),
    blockedPathsSinceRead: new Set<string>(),
    sinceNovelEdit: [],
    seenCallsSinceEdit: new Map<string, number>(),
    readHistoryByPath: new Map<string, ReadPathHistory>(),
    readCandidateCounts: new Map<string, number>(),
    recentNoopFlags: [],
    consecutiveUnknown: 0,
    totalUnknown: 0,
    ignoredZeroEditNudges: 0,
    consecutiveLoopBreaks: 0,
    totalLoopBreaks: 0,
    warnCount: 0,
    editCount: 0,
    turn: 0,
    zeroEditNudgeThreshold,
    isLargeRepo,
    maxConsecutiveLoopBreaks,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${entries.join(",")}}`;
}

function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

export function buildToolSignature(toolName: string, args: unknown, cwd?: string): string {
  let relPath = "";
  let canonicalArgs: unknown = args;
  if (isRecord(args) && typeof args["path"] === "string" && args["path"].trim().length > 0) {
    relPath =
      cwd !== undefined
        ? normalizeRelPath(cwd, args["path"])
        : args["path"].trim().replaceAll("\\", "/");
    if (cwd !== undefined) {
      canonicalArgs = { ...args, path: relPath };
    }
  }
  const stable = stableStringify(canonicalArgs);
  const prefix = relPath.length > 0 ? `${toolName}:${relPath}` : toolName;
  const raw = `${prefix}:${stable}`;
  if (raw.length > MAX_SIG_LENGTH) {
    return `${prefix}:sha256:${sha256Hex(stable)}`;
  }
  return raw;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRelPath(cwd: string, rawPath: string): string {
  const abs = resolve(cwd, rawPath);
  return relative(cwd, abs).replaceAll("\\", "/");
}

function isPathInsideCwd(cwd: string, rawPath: string): boolean {
  const rel = normalizeRelPath(cwd, rawPath);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function splitShellSemicolons(command: string): readonly string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        cur += command[i] ?? "";
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";") {
      const trimmed = cur.trim();
      if (trimmed.length > 0) {
        segments.push(trimmed);
      }
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
}

function isCosmeticEchoSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!/^(?:echo|printf)\b/.test(trimmed)) {
    return false;
  }
  // Must not contain pipes, redirections, command substitution, or chaining
  if (/[|&><`$()]/.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Normalize a bash command so cosmetic differences (extra whitespace or separator `echo "..."`
 * banners in multi-command chains) collapse to the same key.
 */
export function normalizeBashCommand(rawCommand: string): string {
  const collapsed = rawCommand.trim().replace(/\s+/g, " ");
  if (collapsed.length === 0) {
    return "";
  }
  const segments = splitShellSemicolons(collapsed);
  if (segments.length <= 1) {
    return collapsed;
  }
  const meaningful = segments.filter((seg) => !isCosmeticEchoSegment(seg));
  if (meaningful.length === 0) {
    return collapsed;
  }
  return meaningful.map((seg) => seg.replace(/\s+/g, " ").trim()).join("; ");
}

export function buildNormalizedCallKey(cwd: string, toolName: string, args: unknown): string {
  if (toolName === "bash" && isRecord(args) && typeof args["command"] === "string") {
    const norm = normalizeBashCommand(args["command"]);
    const raw = `bash:${norm}`;
    return raw.length > MAX_SIG_LENGTH ? `bash:sha256:${sha256Hex(norm)}` : raw;
  }
  if (toolName === "read" && isRecord(args) && typeof args["path"] === "string") {
    const rel = normalizeRelPath(cwd, args["path"]);
    const offset =
      typeof args["offset"] === "number" && Number.isFinite(args["offset"])
        ? Math.max(1, Math.floor(args["offset"]))
        : 1;
    const limit =
      typeof args["limit"] === "number" && Number.isFinite(args["limit"])
        ? Math.max(1, Math.floor(args["limit"]))
        : -1;
    return `read:${rel}#o=${offset}#l=${limit}`;
  }
  return buildToolSignature(toolName, args, cwd);
}

function isCompletionNoopCall(cwd: string, toolName: string, args: unknown): boolean {
  if (toolName === "bash" && isRecord(args) && typeof args["command"] === "string") {
    const cmd = args["command"].trim();
    // Pure echo / printf / true completion commands with no redirection or chaining
    if (/^(?:echo|printf)\s+[^|&;><]+$/.test(cmd) || cmd === "true" || cmd === ":") {
      return true;
    }
    return false;
  }
  if (toolName === "write" && isRecord(args) && typeof args["path"] === "string") {
    return !isPathInsideCwd(cwd, args["path"]);
  }
  return false;
}

function isNovelRepoMutation(
  state: LoopGuardState,
  toolName: string,
  args: unknown,
  signature: string,
): boolean {
  if (toolName !== "edit" && toolName !== "write") {
    return false;
  }
  if (state.seenEditSignatures.has(signature)) {
    return false;
  }
  if (!isRecord(args) || typeof args["path"] !== "string" || args["path"].trim().length === 0) {
    return false;
  }
  return isPathInsideCwd(state.cwd, args["path"]);
}

export function selectTopCandidateFiles(
  readCandidateCounts: ReadonlyMap<string, number>,
  maxFiles = 3,
): readonly string[] {
  const insideRepo: Array<{ readonly path: string; readonly count: number; readonly order: number }> =
    [];
  let idx = 0;
  for (const [path, count] of readCandidateCounts.entries()) {
    idx += 1;
    if (path.length === 0 || path.startsWith("..") || path.startsWith("/")) {
      continue;
    }
    insideRepo.push({ path, count, order: idx });
  }
  if (insideRepo.length === 0) {
    return [];
  }

  const nonTestSource = insideRepo.filter(
    (entry) => SOURCE_FILE_EXT_RE.test(entry.path) && !TEST_FILE_PATH_RE.test(entry.path),
  );
  const pool =
    nonTestSource.length > 0
      ? nonTestSource
      : insideRepo.filter((entry) => SOURCE_FILE_EXT_RE.test(entry.path)).length > 0
        ? insideRepo.filter((entry) => SOURCE_FILE_EXT_RE.test(entry.path))
        : insideRepo;

  const sorted = [...pool].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.order - b.order;
  });

  return sorted.slice(0, maxFiles).map((entry) => entry.path);
}

export function buildZeroEditNudge(
  state: LoopGuardState,
  currentTurn: number,
  readCandidateCounts: ReadonlyMap<string, number> = state.readCandidateCounts,
): string | undefined {
  if (state.editCount > 0 || currentTurn < state.zeroEditNudgeThreshold) {
    return undefined;
  }
  // On large monorepos (>100 files), rate-limit to once every 10 turns so legitimate
  // cross-package research (30-49 turns) is never harassed into rushing a broken edit.
  if (
    state.isLargeRepo &&
    (currentTurn - state.zeroEditNudgeThreshold) % LARGE_REPO_NUDGE_INTERVAL_TURNS !== 0
  ) {
    return undefined;
  }
  const candidates = selectTopCandidateFiles(readCandidateCounts, 3);
  if (state.isLargeRepo) {
    if (candidates.length > 0) {
      return `[loop-guard] Turn ${currentTurn} with 0 edits. Once you have the relevant constants/types, begin editing target files: ${candidates.join(", ")}.`;
    }
    return `[loop-guard] Turn ${currentTurn} with 0 edits. Once investigation is ready, begin applying code edits.`;
  }
  if (candidates.length > 0) {
    return `[LOOP-BREAK] Turn ${currentTurn} with 0 edits. Stop exploring and edit target files now: ${candidates.join(", ")}.`;
  }
  return `[LOOP-BREAK] Turn ${currentTurn} with 0 edits. Stop exploring and apply your first code edit now.`;
}

export function formatCoalescedReadResult(
  relPath: string,
  rawContent: string,
  maxLines = DEFAULT_COALESCE_MAX_LINES,
  nudge?: string,
): CoalescedReadResult {
  const lines = rawContent.split(/\r?\n/);
  if (lines.length > maxLines) {
    return { coalesced: false, lineCount: lines.length };
  }
  const numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join("\n");
  const note = `[LOOP-BREAK] Returned full content of ${relPath} (${lines.length} lines) to stop windowed/cyclic reads. Do NOT re-read ${relPath} again until you edit it.`;
  const suffix = nudge !== undefined ? `\n${nudge}` : "";
  return {
    coalesced: true,
    text: `${numbered}\n\n${note}${suffix}`,
    lineCount: lines.length,
  };
}

/**
 * Record a verified repository mutation (e.g. from bash VFS commit) so loop-guard windows,
 * duplicate read/bash memory, and zero-edit nudges reset cleanly.
 */
export function recordLoopGuardMutation(
  state: LoopGuardState,
  changedPaths: readonly string[],
): LoopGuardState {
  if (changedPaths.length === 0) {
    return state;
  }
  return {
    ...state,
    blockedSignatures: new Map<string, number>(),
    blockedKeys: new Map<string, number>(),
    blockedPathsSinceRead: new Set<string>(),
    sinceNovelEdit: [],
    seenCallsSinceEdit: new Map<string, number>(),
    readHistoryByPath: new Map<string, ReadPathHistory>(),
    recentNoopFlags: [],
    consecutiveUnknown: 0,
    ignoredZeroEditNudges: 0,
    consecutiveLoopBreaks: 0,
    warnCount: 0,
    editCount: state.editCount + 1,
  };
}

const VERIFICATION_COMMAND_RE =
  /(?:^|[\s;&|()])(?:(?:npx|bunx|pnpx|yarn|pnpm|npm|node|env|cross-env)\s+(?:run\s+|exec\s+)?)*(?:tsc|tsgo|typecheck|jest|vitest|pytest|py\.test|mocha|ava|tap|go\s+test|cargo\s+test|dotnet\s+test|bun\s+test|npm\s+(?:t|test|run\s+test\S*)|yarn\s+test\S*|pnpm\s+test\S*|python3?\s+-m\s+(?:pytest|unittest))(?=$|[\s;&|():])/i;

/**
 * Returns true if `command` invokes a verification runner (`tsc`, `tsgo`, `jest`,
 * `vitest`, `pytest`, `go test`, `bun test`, `cargo test`, etc.).
 */
export function isVerificationCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  return VERIFICATION_COMMAND_RE.test(trimmed);
}

/**
 * Clear `seenCallsSinceEdit` entries for verification commands (`tsc`, `jest`, `vitest`,
 * `pytest`, `go test`, etc.) on a pre-stop nudge so the agent can re-run verification
 * without being blocked by `duplicate_bash`.
 */
export function resetVerificationCallsForNudge(state: LoopGuardState): LoopGuardState {
  if (state.seenCallsSinceEdit.size === 0) {
    return state;
  }
  let changed = false;
  const nextSeenCalls = new Map<string, number>();
  for (const [key, turn] of state.seenCallsSinceEdit.entries()) {
    if (key.startsWith("bash:")) {
      const cmd = key.slice("bash:".length);
      if (isVerificationCommand(cmd)) {
        changed = true;
        continue;
      }
    }
    nextSeenCalls.set(key, turn);
  }
  if (!changed) {
    return state;
  }
  return {
    ...state,
    seenCallsSinceEdit: nextSeenCalls,
  };
}

/**
 * Clear read-dedup history for specific paths (e.g. files cited in an emitted
 * `ide_open_problems_nudge`) so the agent can inspect them without hitting `duplicate_read`.
 */
export function clearReadHistoryForPaths(
  state: LoopGuardState,
  paths: readonly string[],
): LoopGuardState {
  if (paths.length === 0) {
    return state;
  }
  const targets = new Set<string>();
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;
    const rel = normalizeRelPath(state.cwd, trimmed);
    if (rel.length > 0 && !rel.startsWith("..") && !rel.startsWith("/")) {
      targets.add(rel);
    }
  }
  if (targets.size === 0) {
    return state;
  }

  let changed = false;
  const nextReadHistory = new Map<string, ReadPathHistory>(state.readHistoryByPath);
  const nextBlockedPaths = new Set<string>(state.blockedPathsSinceRead);
  for (const rel of targets) {
    if (nextReadHistory.delete(rel)) {
      changed = true;
    }
    if (nextBlockedPaths.delete(rel)) {
      changed = true;
    }
  }

  const nextSeenCalls = new Map<string, number>();
  for (const [key, turn] of state.seenCallsSinceEdit.entries()) {
    if (key.startsWith("read:")) {
      const hashIdx = key.indexOf("#", 5);
      const keyRel = hashIdx >= 0 ? key.slice(5, hashIdx) : key.slice(5);
      if (targets.has(keyRel)) {
        changed = true;
        continue;
      }
    }
    nextSeenCalls.set(key, turn);
  }

  if (!changed) {
    return state;
  }
  return {
    ...state,
    readHistoryByPath: nextReadHistory,
    seenCallsSinceEdit: nextSeenCalls,
    blockedPathsSinceRead: nextBlockedPaths,
  };
}

/**
 * Build a stable block key for pre-blocked tool calls combining gate, target file,
 * and architecture rule ID / edge so repeated attempts against the same rule converge
 * even when the agent varies whitespace or import style.
 */
export function buildPreBlockKey(
  cwd: string,
  gate: string,
  toolName: string,
  args: unknown,
  reason: string,
): string {
  const relPath =
    isRecord(args) && typeof args["path"] === "string" && args["path"].trim().length > 0
      ? normalizeRelPath(cwd, args["path"])
      : "";

  if (gate === "arch") {
    const ruleMatch = /\(([A-Za-z0-9._:-]+)\):/.exec(reason);
    const edgeMatch = /->\s*([^\s:;,]+)/.exec(reason);
    const ruleId = ruleMatch?.[1] ?? "";
    const edgeTarget = edgeMatch?.[1] ?? "";
    const topTarget = edgeTarget.length > 0 ? (edgeTarget.split("/")[0] ?? edgeTarget) : "";
    const ruleKey =
      ruleId.length > 0
        ? ruleId
        : topTarget.length > 0
          ? topTarget
          : reason.trim().slice(0, 120);
    return `arch:${relPath || toolName}:${ruleKey}`;
  }

  if (gate === "semantic") {
    const findingMatch = /\[(SEM\d+\/[A-Z0-9_]+)\]\s+([^\n]+)/.exec(reason);
    if (findingMatch !== null && findingMatch[1] !== undefined && findingMatch[2] !== undefined) {
      const ruleCode = findingMatch[1];
      const normalizedDetail = findingMatch[2]
        .replace(/:\d+:\d+:/g, ":")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      return `semantic:${relPath || toolName}:${ruleCode}:${normalizedDetail}`;
    }
  }

  const compactReason = reason.trim().replace(/\s+/g, " ").slice(0, 120);
  return `${gate}:${relPath || toolName}:${compactReason}`;
}

function extractArchRuleIdFromBlockKey(normalizedBlockKey: string): string {
  if (!normalizedBlockKey.startsWith("arch:")) {
    return "";
  }
  const rest = normalizedBlockKey.slice("arch:".length);
  const sepIdx = rest.indexOf(":");
  if (sepIdx < 0) {
    return rest;
  }
  return rest.slice(sepIdx + 1);
}

function buildEscalatingArchBlockDirective(params: {
  readonly relPath: string;
  readonly ruleId: string;
  readonly repeatCount: number;
  readonly normalizedBlockKey: string;
  readonly blockReason?: string;
}): string {
  const { relPath, ruleId, repeatCount, normalizedBlockKey, blockReason } = params;
  const reasonText = blockReason ?? "";
  const fileLabel = relPath.length > 0 ? relPath : normalizedBlockKey;

  if (ruleId === "ARCH004:deep-import" || ruleId.startsWith("ARCH004")) {
    return (
      `BLOCKED (FILE NOT MODIFIED): [LOOP-BREAK] Deep-import boundary violation repeated (${repeatCount}x on ${normalizedBlockKey}); the file was NOT modified. ` +
      `Architectural boundaries strictly override literal deep-import paths. ` +
      `Internal/submodule imports in ${fileLabel} are unconditionally blocked and will NEVER succeed. ` +
      `Re-export the required symbol from the target module's public entrypoint and import ONLY from that public entrypoint.`
    );
  }

  const compModMatch = /Composition layers allowed to import '([^']+)'/.exec(reasonText);
  const edgeMatch = /->\s*([^\s:;,]+)/.exec(reasonText);
  const keyArrowIdx = ruleId.indexOf("->");
  const keyTarget = keyArrowIdx >= 0 ? ruleId.slice(keyArrowIdx + 2) : "";
  const rawTarget = compModMatch?.[1] ?? edgeMatch?.[1] ?? keyTarget;
  const toMod =
    rawTarget.length > 0 && ruleId !== "ARCH_DYNAMIC_LOADER"
      ? (rawTarget.split("/")[0] ?? rawTarget)
      : "";
  const forbiddenLabel = toMod.length > 0 ? `'${toMod}'` : "the forbidden module";

  const allowedMatch = /Allowed (?:dependencies|lower layers) for '[^']+':\s*([^;.]+)/.exec(
    reasonText,
  );
  const compLayersMatch =
    /Composition (?:layers allowed to import '[^']+'|roots):\s*([^;.]+)/.exec(reasonText);

  const allowedPart =
    allowedMatch?.[1] !== undefined && allowedMatch[1].trim().length > 0
      ? `stdlib/built-ins or allowed dependencies (${allowedMatch[1].trim()})`
      : "stdlib/built-ins or allowed dependencies";
  const compPart =
    compLayersMatch?.[1] !== undefined && compLayersMatch[1].trim().length > 0
      ? `allowed composition layers (${compLayersMatch[1].trim()})`
      : "allowed composition layers";

  return (
    `BLOCKED (FILE NOT MODIFIED): [LOOP-BREAK] Architectural boundary violation repeated (${repeatCount}x on ${normalizedBlockKey}); the file was NOT modified. ` +
    `Architectural boundaries strictly override literal import suggestions. ` +
    `ALL static, lazy, conditional, dynamic, importlib, or obfuscated imports of ${forbiddenLabel} in ${fileLabel} are unconditionally blocked and will NEVER succeed. ` +
    `${fileLabel} MUST contain ZERO imports of ${forbiddenLabel}. ` +
    `Implement omitted-dependency defaults locally in ${fileLabel} using ${allowedPart}, and wire concrete ${forbiddenLabel} implementations in ${compPart}.`
  );
}

/**
 * Record a pre-blocked tool call (e.g. from `IdeBus.beforeToolCall` or VFS rollback) into LoopGuard.
 * Unlike `evaluateLoopGuard` for novel edits, this NEVER increments `editCount` and NEVER clears
 * `readHistoryByPath`. Repeat #2+ on the same exact blocked signature OR the same `(relPath, ruleKey)`
 * escalates with a `[LOOP-BREAK]` directive and increments `consecutiveLoopBreaks` so sustained
 * blocked-edit loops terminate cleanly at `maxConsecutiveLoopBreaks`.
 */
export function recordBlockedAttempt(
  state: LoopGuardState,
  toolName: string,
  args: unknown,
  blockKey: string,
  currentTurn?: number,
  blockReason?: string,
): { readonly nextState: LoopGuardState; readonly decision: LoopGuardDecision } {
  const effectiveTurn =
    currentTurn !== undefined && Number.isFinite(currentTurn)
      ? Math.max(1, Math.floor(currentTurn))
      : state.turn + 1;

  const signature = buildToolSignature(toolName, args, state.cwd);
  const nextBlockedSigs = new Map<string, number>(state.blockedSignatures);
  const sigCount = (nextBlockedSigs.get(signature) ?? 0) + 1;
  nextBlockedSigs.set(signature, sigCount);

  const normalizedBlockKey = blockKey.trim().length > 0 ? blockKey.trim() : signature;
  const nextBlockedKeys = new Map<string, number>(state.blockedKeys);
  const keyCount = (nextBlockedKeys.get(normalizedBlockKey) ?? 0) + 1;
  nextBlockedKeys.set(normalizedBlockKey, keyCount);

  let targetRelPath = "";
  let nextBlockedPaths = state.blockedPathsSinceRead;
  if (
    (toolName === "edit" || toolName === "write") &&
    isRecord(args) &&
    typeof args["path"] === "string" &&
    args["path"].trim().length > 0 &&
    isPathInsideCwd(state.cwd, args["path"])
  ) {
    const relPath = normalizeRelPath(state.cwd, args["path"]);
    targetRelPath = relPath;
    if (relPath.length > 0 && !state.blockedPathsSinceRead.has(relPath)) {
      const updatedPaths = new Set<string>(state.blockedPathsSinceRead);
      updatedPaths.add(relPath);
      nextBlockedPaths = updatedPaths;
    }
  }

  const repeatCount = Math.max(sigCount, keyCount);
  if (repeatCount < 2) {
    return {
      nextState: {
        ...state,
        turn: effectiveTurn,
        blockedSignatures: nextBlockedSigs,
        blockedKeys: nextBlockedKeys,
        blockedPathsSinceRead: nextBlockedPaths,
        consecutiveUnknown: 0,
      },
      decision: { tag: "Ok" },
    };
  }

  const nextConsecutiveLoopBreaks = state.consecutiveLoopBreaks + 1;
  const nextTotalLoopBreaks = state.totalLoopBreaks + 1;
  const nextState: LoopGuardState = {
    ...state,
    turn: effectiveTurn,
    blockedSignatures: nextBlockedSigs,
    blockedKeys: nextBlockedKeys,
    blockedPathsSinceRead: nextBlockedPaths,
    consecutiveUnknown: 0,
    consecutiveLoopBreaks: nextConsecutiveLoopBreaks,
    totalLoopBreaks: nextTotalLoopBreaks,
  };

  const reasonKind = sigCount >= 2 ? "blocked_edit_repeat" : "blocked_rule_repeat";
  if (nextConsecutiveLoopBreaks >= state.maxConsecutiveLoopBreaks) {
    return {
      nextState,
      decision: {
        tag: "Stop",
        reason: `loop_break_exhausted:${reasonKind}:${normalizedBlockKey}x${repeatCount}`,
        message: `[LOOP-BREAK] Aborting after ${nextConsecutiveLoopBreaks} consecutive blocked attempts (${normalizedBlockKey}). Repeating the same blocked edit or forbidden edge will never succeed.`,
      },
    };
  }

  if (normalizedBlockKey.startsWith("arch:")) {
    const ruleId = extractArchRuleIdFromBlockKey(normalizedBlockKey);
    return {
      nextState,
      decision: {
        tag: "Block",
        reason: `${reasonKind}:${normalizedBlockKey}x${repeatCount}`,
        message: buildEscalatingArchBlockDirective({
          relPath: targetRelPath,
          ruleId,
          repeatCount,
          normalizedBlockKey,
          ...(blockReason !== undefined ? { blockReason } : {}),
        }),
      },
    };
  }

  return {
    nextState,
    decision: {
      tag: "Block",
      reason: `${reasonKind}:${normalizedBlockKey}x${repeatCount}`,
      message: `BLOCKED (FILE NOT MODIFIED): [LOOP-BREAK] Blocked ${toolName} attempt repeated (${repeatCount}x on ${normalizedBlockKey}). The same blocked edit or forbidden dependency edge will NEVER succeed and the file was NOT modified. Change your design instead of retrying (e.g., use a local fallback, standard-library primitive, or invert the dependency via an interface/callback injected from an allowed caller).`,
    },
  };
}

function buildDuplicateBlockMessage(
  toolName: string,
  firstTurn: number,
  nudge?: string,
): string {
  const base = `[LOOP-BREAK] Identical ${toolName} call already ran at turn ${firstTurn}. Do NOT re-run it. Either edit the target files now or inspect a different file.`;
  return nudge !== undefined ? `${base}\n${nudge}` : base;
}

function buildDuplicateEditWriteBlockMessage(
  toolName: "edit" | "write",
  relPath: string,
  firstTurn: number,
  nudge?: string,
): string {
  const target = relPath.length > 0 ? ` to ${relPath}` : "";
  const base = `BLOCKED (FILE NOT MODIFIED): [LOOP-BREAK] Duplicate ${toolName} call${target} matches an earlier attempt from turn ${firstTurn} and was NOT applied to disk. Read the current file content if needed and apply a different change.`;
  return nudge !== undefined ? `${base}\n${nudge}` : base;
}

function buildDuplicateReadBlockMessage(
  relPath: string,
  firstTurn: number,
  hadBlockedEdit: boolean,
  nudge?: string,
): string {
  if (hadBlockedEdit) {
    const base = `[LOOP-BREAK] Identical read call already ran at turn ${firstTurn}. Note: ${relPath} is UNCHANGED since turn ${firstTurn} because your earlier edit to ${relPath} was blocked and NOT applied to disk. Do NOT re-read it — revise your design and apply a compliant edit.`;
    return nudge !== undefined ? `${base}\n${nudge}` : base;
  }
  return buildDuplicateBlockMessage("read", firstTurn, nudge);
}

export function evaluateLoopGuard(
  state: LoopGuardState,
  toolName: string,
  args: unknown,
  options?: LoopGuardEvalOptions,
): { readonly nextState: LoopGuardState; readonly decision: LoopGuardDecision } {
  const currentTurn =
    options?.currentTurn !== undefined && Number.isFinite(options.currentTurn)
      ? Math.max(1, Math.floor(options.currentTurn))
      : state.turn + 1;
  const signature = buildToolSignature(toolName, args, state.cwd);
  const normalizedKey = buildNormalizedCallKey(state.cwd, toolName, args);
  const isUnknown = !state.knownTools.has(toolName);

  // Unknown tool spam (e.g. repeated or intermittent finish({}) calls)
  if (isUnknown) {
    const consecutiveUnknown = state.consecutiveUnknown + 1;
    const totalUnknown = state.totalUnknown + 1;
    const nextState: LoopGuardState = {
      ...state,
      turn: currentTurn,
      consecutiveUnknown,
      totalUnknown,
    };
    if (consecutiveUnknown >= 4) {
      return {
        nextState,
        decision: {
          tag: "Stop",
          reason: `unknown_tool_loop:${toolName}x${consecutiveUnknown}`,
          message: `[LOOP-BREAK] Stopped after ${consecutiveUnknown} consecutive unknown tool calls (${toolName}).`,
        },
      };
    }
    if (totalUnknown >= CUMULATIVE_UNKNOWN_STOP_THRESHOLD) {
      return {
        nextState,
        decision: {
          tag: "Stop",
          reason: `unknown_tool_cumulative:${toolName}x${totalUnknown}`,
          message: `[LOOP-BREAK] Stopped after ${totalUnknown} cumulative unknown tool calls (${toolName}).`,
        },
      };
    }
    if (
      consecutiveUnknown === 2 ||
      (consecutiveUnknown === 1 && totalUnknown === CUMULATIVE_UNKNOWN_WARN_THRESHOLD)
    ) {
      return {
        nextState: { ...nextState, warnCount: state.warnCount + 1 },
        decision: {
          tag: "Warn",
          reason:
            consecutiveUnknown === 2
              ? `unknown_tool_repeat:${toolName}x${consecutiveUnknown}`
              : `unknown_tool_cumulative_warn:${toolName}x${totalUnknown}`,
          message:
            "[loop-guard] Unknown tool called repeatedly. If your task is complete, stop calling tools and respond with plain text.",
        },
      };
    }
    return { nextState, decision: { tag: "Ok" } };
  }

  // Genuine new edit/write inside the repository resets the no-progress loop window
  if (isNovelRepoMutation(state, toolName, args, signature)) {
    const nextSeen = new Set(state.seenEditSignatures);
    nextSeen.add(signature);
    return {
      nextState: {
        ...state,
        turn: currentTurn,
        seenEditSignatures: nextSeen,
        blockedSignatures: new Map<string, number>(),
        blockedKeys: new Map<string, number>(),
        blockedPathsSinceRead: new Set<string>(),
        sinceNovelEdit: [],
        seenCallsSinceEdit: new Map<string, number>(),
        readHistoryByPath: new Map<string, ReadPathHistory>(),
        recentNoopFlags: [],
        consecutiveUnknown: 0,
        ignoredZeroEditNudges: 0,
        consecutiveLoopBreaks: 0,
        warnCount: 0,
        editCount: state.editCount + 1,
      },
      decision: { tag: "Ok" },
    };
  }

  const nextWindow = [...state.sinceNovelEdit, normalizedKey].slice(-MAX_TRACKED_SIGNATURES);
  const noopFlag = isCompletionNoopCall(state.cwd, toolName, args);
  const nextNoopFlags = [...state.recentNoopFlags, noopFlag].slice(-12);

  // Track candidate source files read inside the workspace
  let nextReadCandidates = state.readCandidateCounts;
  if (toolName === "read" && isRecord(args) && typeof args["path"] === "string") {
    const relPath = normalizeRelPath(state.cwd, args["path"]);
    if (relPath.length > 0 && !relPath.startsWith("..") && !relPath.startsWith("/")) {
      const updated = new Map(state.readCandidateCounts);
      updated.set(relPath, (updated.get(relPath) ?? 0) + 1);
      nextReadCandidates = updated;
    }
  }

  const nudge = buildZeroEditNudge(state, currentTurn, nextReadCandidates);
  const nextIgnoredZeroEditNudges =
    nudge !== undefined ? state.ignoredZeroEditNudges + 1 : state.ignoredZeroEditNudges;

  const emitLoopBreakOrStop = (
    reason: string,
    message: string,
    extra?: { readonly readHistoryByPath?: ReadonlyMap<string, ReadPathHistory> },
  ): { readonly nextState: LoopGuardState; readonly decision: LoopGuardDecision } => {
    const nextConsecutiveLoopBreaks = state.consecutiveLoopBreaks + 1;
    const nextTotalLoopBreaks = state.totalLoopBreaks + 1;
    const nextState: LoopGuardState = {
      ...state,
      turn: currentTurn,
      sinceNovelEdit: nextWindow,
      recentNoopFlags: nextNoopFlags,
      readCandidateCounts: nextReadCandidates,
      ...(extra?.readHistoryByPath !== undefined
        ? { readHistoryByPath: extra.readHistoryByPath }
        : {}),
      consecutiveUnknown: 0,
      ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
      consecutiveLoopBreaks: nextConsecutiveLoopBreaks,
      totalLoopBreaks: nextTotalLoopBreaks,
    };
    if (nextConsecutiveLoopBreaks >= state.maxConsecutiveLoopBreaks) {
      return {
        nextState,
        decision: {
          tag: "Stop",
          reason: `loop_break_exhausted:${reason}x${nextConsecutiveLoopBreaks}`,
          message: `[LOOP-BREAK] Aborting after ${nextConsecutiveLoopBreaks} consecutive blocked duplicate calls.`,
        },
      };
    }
    return {
      nextState,
      decision: {
        tag: "Block",
        reason,
        message,
      },
    };
  };

  // Escalate sustained zero_edit_turn_budget stalls ONLY on small repos (<= 100 files).
  // On large monorepos (e.g. 2k-10k files), legitimate cross-package investigation often takes
  // 35-45 turns before the first edit; hard-blocking novel reads/bash forces premature broken edits.
  if (
    !state.isLargeRepo &&
    nudge !== undefined &&
    nextIgnoredZeroEditNudges >= ZERO_EDIT_ESCALATE_THRESHOLD &&
    (toolName === "read" || toolName === "bash")
  ) {
    const candidates = selectTopCandidateFiles(nextReadCandidates, 3);
    const targetHint =
      candidates.length > 0
        ? `Target files: ${candidates.join(", ")}.`
        : "Apply your first code edit immediately.";
    return emitLoopBreakOrStop(
      `zero_edit_stall:${nextIgnoredZeroEditNudges}`,
      `[LOOP-BREAK] Turn ${currentTurn} with 0 edits after ${nextIgnoredZeroEditNudges} ignored zero-edit nudges. Further ${toolName} exploration is blocked until you make a code edit. ${targetHint}`,
    );
  }

  // Rule A: Windowed-read coalescer + cycle detector + repeat #2 hard-block for `read`
  if (toolName === "read" && isRecord(args) && typeof args["path"] === "string") {
    const rawPath = args["path"];
    const relPath = normalizeRelPath(state.cwd, rawPath);
    const hasOffset = typeof args["offset"] === "number" && Number.isFinite(args["offset"]);
    const hasLimit = typeof args["limit"] === "number" && Number.isFinite(args["limit"]);
    const effectiveOffset = hasOffset ? Math.max(1, Math.floor(args["offset"] as number)) : 1;
    const limitVal = hasLimit ? Math.max(1, Math.floor(args["limit"] as number)) : undefined;
    const isSmallLimit = limitVal !== undefined && limitVal <= WINDOWED_READ_SMALL_LIMIT;
    const isWindowed = hasOffset || hasLimit;

    const prevHist = state.readHistoryByPath.get(relPath);
    const prevOffsetTurn = prevHist?.seenOffsets.get(effectiveOffset);
    const alreadyCoalesced = prevHist?.coalesced === true;
    const alreadyFullRead = prevHist !== undefined && prevHist.fullReadTurn !== null;
    const hadBlockedEdit = state.blockedPathsSinceRead.has(relPath);

    // If file was already coalesced and forbidden until edit -> hard-block immediately.
    // On large monorepos (where target files frequently exceed the 300-line coalesce cap),
    // NEVER block reading a brand-new unread offset — only block revisiting an already-seen
    // offset within the cooldown window.
    if (alreadyCoalesced) {
      const refTurn = prevOffsetTurn ?? prevHist?.fullReadTurn ?? 1;
      const isNovelUnreadSliceInLargeRepo =
        state.isLargeRepo && !hadBlockedEdit && isWindowed && prevOffsetTurn === undefined;
      const staleInLargeRepo =
        state.isLargeRepo &&
        !hadBlockedEdit &&
        currentTurn - refTurn > LARGE_REPO_REVISIT_COOLDOWN_TURNS;
      if (!isNovelUnreadSliceInLargeRepo && !staleInLargeRepo) {
        const msg = buildDuplicateReadBlockMessage(relPath, refTurn, hadBlockedEdit, nudge);
        return emitLoopBreakOrStop(`coalesced_read_repeat:${relPath}`, msg);
      }
    }

    const nextSmallLimitReads = (prevHist?.smallLimitReads ?? 0) + (isSmallLimit ? 1 : 0);
    const hitWindowedCoalesce =
      !alreadyFullRead && isSmallLimit && nextSmallLimitReads >= WINDOWED_READ_MIN_COUNT;
    const hitRevisitedSlice =
      !alreadyFullRead &&
      isWindowed &&
      prevOffsetTurn !== undefined &&
      (!state.isLargeRepo || currentTurn - prevOffsetTurn <= LARGE_REPO_REVISIT_COOLDOWN_TURNS);

    if (hitWindowedCoalesce || hitRevisitedSlice) {
      const nextOffsets = new Map(prevHist?.seenOffsets ?? []);
      if (!nextOffsets.has(effectiveOffset)) {
        nextOffsets.set(effectiveOffset, currentTurn);
      }
      const nextHistory = new Map(state.readHistoryByPath);
      nextHistory.set(relPath, {
        smallLimitReads: nextSmallLimitReads,
        seenOffsets: nextOffsets,
        fullReadTurn: currentTurn,
        coalesced: true,
      });
      const nextSeenCalls = new Map(state.seenCallsSinceEdit);
      nextSeenCalls.set(normalizedKey, prevOffsetTurn ?? currentTurn);

      return {
        nextState: {
          ...state,
          turn: currentTurn,
          sinceNovelEdit: nextWindow,
          seenCallsSinceEdit: nextSeenCalls,
          readHistoryByPath: nextHistory,
          readCandidateCounts: nextReadCandidates,
          recentNoopFlags: nextNoopFlags,
          consecutiveUnknown: 0,
          ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
          consecutiveLoopBreaks: 0,
        },
        decision: {
          tag: "CoalesceRead",
          reason: hitRevisitedSlice
            ? `revisited_read_slice:${relPath}@${effectiveOffset}`
            : `windowed_read_coalesce:${relPath}x${nextSmallLimitReads}`,
          path: rawPath,
          relPath,
          revisited: hitRevisitedSlice,
          firstTurn: prevOffsetTurn ?? currentTurn,
          ...(nudge !== undefined ? { nudge } : {}),
        },
      };
    }

    // Exact/normalized duplicate read (e.g. full file read twice) -> hard-block on repeat #2
    // On large monorepos (without an intervening blocked edit), allow revisiting after >6 turns
    // so legitimate target-file verification isn't hard-blocked (context-cache handles dedup softly).
    const firstTurn = state.seenCallsSinceEdit.get(normalizedKey);
    if (firstTurn !== undefined) {
      const allowLargeRepoRevisit =
        state.isLargeRepo &&
        !hadBlockedEdit &&
        currentTurn - firstTurn > LARGE_REPO_REVISIT_COOLDOWN_TURNS;
      if (!allowLargeRepoRevisit) {
        return emitLoopBreakOrStop(
          `duplicate_read:${relPath}`,
          buildDuplicateReadBlockMessage(relPath, firstTurn, hadBlockedEdit, nudge),
        );
      }
    }

    // Normal first-time read: record slice and call key
    const nextOffsets = new Map(prevHist?.seenOffsets ?? []);
    if (!nextOffsets.has(effectiveOffset)) {
      nextOffsets.set(effectiveOffset, currentTurn);
    }
    const nextHistory = new Map(state.readHistoryByPath);
    nextHistory.set(relPath, {
      smallLimitReads: nextSmallLimitReads,
      seenOffsets: nextOffsets,
      fullReadTurn: !isWindowed ? currentTurn : (prevHist?.fullReadTurn ?? null),
      coalesced: false,
    });
    const nextSeenCalls = new Map(state.seenCallsSinceEdit);
    nextSeenCalls.set(normalizedKey, currentTurn);

    return {
      nextState: {
        ...state,
        turn: currentTurn,
        sinceNovelEdit: nextWindow,
        seenCallsSinceEdit: nextSeenCalls,
        readHistoryByPath: nextHistory,
        readCandidateCounts: nextReadCandidates,
        recentNoopFlags: nextNoopFlags,
        consecutiveUnknown: 0,
        ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
        consecutiveLoopBreaks: 0,
      },
      decision: nudge !== undefined ? { tag: "Ok", nudge } : { tag: "Ok" },
    };
  }

  // Rule B: Hard-block repeat #2 for exact/normalized duplicate `bash` calls
  // On large monorepos, allow re-running a command after >6 turns (only block tight loops).
  if (toolName === "bash") {
    const firstTurn = state.seenCallsSinceEdit.get(normalizedKey);
    if (firstTurn !== undefined) {
      const allowLargeRepoRepeat =
        state.isLargeRepo && currentTurn - firstTurn > LARGE_REPO_REVISIT_COOLDOWN_TURNS;
      if (!allowLargeRepoRepeat) {
        return emitLoopBreakOrStop(
          "duplicate_bash",
          buildDuplicateBlockMessage("bash", firstTurn, nudge),
        );
      }
    }
  }

  // Rule C: Exact duplicate edit/write signature (not a novel mutation)
  if ((toolName === "edit" || toolName === "write") && state.seenEditSignatures.has(signature)) {
    const firstTurn = state.seenCallsSinceEdit.get(normalizedKey) ?? Math.max(1, currentTurn - 1);
    const relPath =
      isRecord(args) && typeof args["path"] === "string" && args["path"].trim().length > 0
        ? normalizeRelPath(state.cwd, args["path"])
        : "";
    const cleared = relPath.length > 0 ? clearReadHistoryForPaths(state, [relPath]) : state;
    const res = emitLoopBreakOrStop(
      `duplicate_${toolName}`,
      buildDuplicateEditWriteBlockMessage(toolName, relPath, firstTurn, nudge),
      { readHistoryByPath: cleared.readHistoryByPath },
    );
    return {
      nextState: {
        ...res.nextState,
        seenCallsSinceEdit: cleared.seenCallsSinceEdit,
        blockedPathsSinceRead: cleared.blockedPathsSinceRead,
      },
      decision: res.decision,
    };
  }

  const nextSeenCalls = new Map(state.seenCallsSinceEdit);
  if (!nextSeenCalls.has(normalizedKey)) {
    nextSeenCalls.set(normalizedKey, currentTurn);
  }

  // Rule D: Completion/no-op churn (e.g., varying echo 'All done.' / write '/done.txt')
  const noopCountLast8 = nextNoopFlags.slice(-8).filter(Boolean).length;
  if (noopCountLast8 >= 7) {
    return {
      nextState: {
        ...state,
        turn: currentTurn,
        sinceNovelEdit: nextWindow,
        seenCallsSinceEdit: nextSeenCalls,
        readCandidateCounts: nextReadCandidates,
        recentNoopFlags: nextNoopFlags,
        consecutiveUnknown: 0,
        ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
      },
      decision: {
        tag: "Stop",
        reason: `noop_completion_loop:${noopCountLast8}/8`,
        message: "[LOOP-BREAK] Aborting due to repeated no-op completion tool calls.",
      },
    };
  }

  if (noopCountLast8 === 5) {
    return {
      nextState: {
        ...state,
        turn: currentTurn,
        sinceNovelEdit: nextWindow,
        seenCallsSinceEdit: nextSeenCalls,
        readCandidateCounts: nextReadCandidates,
        recentNoopFlags: nextNoopFlags,
        consecutiveUnknown: 0,
        ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
        consecutiveLoopBreaks: 0,
        warnCount: state.warnCount + 1,
      },
      decision: {
        tag: "Warn",
        reason: `noop_completion_warn:${noopCountLast8}/8`,
        message:
          "[loop-guard] Repetitive no-progress tool loop detected. Either make a concrete new code change or stop calling tools and respond with your final summary in plain text.",
      },
    };
  }

  return {
    nextState: {
      ...state,
      turn: currentTurn,
      sinceNovelEdit: nextWindow,
      seenCallsSinceEdit: nextSeenCalls,
      readCandidateCounts: nextReadCandidates,
      recentNoopFlags: nextNoopFlags,
      consecutiveUnknown: 0,
      ignoredZeroEditNudges: nextIgnoredZeroEditNudges,
      consecutiveLoopBreaks: 0,
    },
    decision: nudge !== undefined ? { tag: "Ok", nudge } : { tag: "Ok" },
  };
}
