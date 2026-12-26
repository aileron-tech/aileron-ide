// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { WingboxMemoryGraph } from "./wingbox-memory.ts";
import { WingboxReuseGate } from "./wingbox-reuse.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import ts from "typescript";
import {
  detectEmptyStringFallbackWarnings,
  formatEmptyStringFallbackNotice,
  proposeArchRemediationNotice,
} from "./arch-remediation-solver.ts";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
  type BehavioralGateMode,
} from "./behavioral-pre-write-gate.ts";
import type { FileSystemProvider } from "./fs-provider.ts";
import { formatUnifiedHint } from "./hint-format.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { isNodeModulesInternalAccess } from "./shell-ide.ts";
import { resolveWorkspaceFile } from "./ts-engine.ts";
import { isTestFilePath } from "./wingbox-impact.ts";
import { normalizePosixRelPath, stripJsTsComments } from "./wingbox-inspect.ts";

// ---------- Domain Types & ADTs ----------

export type PreToolGateKind =
  | "node_modules"
  | "syntax"
  | "arch"
  | "behavioral"
  | "semantic"
  | "destructive_git"
  | "policy"
  | "workspace_containment";

export const EDIT_WRITE_BLOCK_PREFIX = "BLOCKED (FILE NOT MODIFIED): ";

function withEditWriteBlockPrefix(reason: string): string {
  return reason.startsWith(EDIT_WRITE_BLOCK_PREFIX)
    ? reason
    : `${EDIT_WRITE_BLOCK_PREFIX}${reason}`;
}

export type PreToolGateDecision =
  | { readonly tag: "Allow" }
  | {
      readonly tag: "Warn";
      readonly gate: PreToolGateKind;
      readonly reason: string;
    }
  | {
      readonly tag: "Block";
      readonly gate: PreToolGateKind;
      readonly reason: string;
    };

export type PreGateError =
  | { readonly kind: "IoError"; readonly message: string }
  | { readonly kind: "ParseError"; readonly message: string };

export interface LocalSyntaxError {
  readonly code: number;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface ParsedArchModule {
  readonly id: string;
  readonly root: string;
  readonly globs: readonly string[];
}

export interface ParsedArchLayerRank {
  readonly id: string;
  readonly rank: number;
  readonly paths: readonly string[];
}

export interface ParsedArchLayerGroup {
  readonly part: string;
  readonly strictDownward: boolean;
  readonly compositionRoots: readonly string[];
  readonly ranks: readonly ParsedArchLayerRank[];
}

export interface ParsedArchForbidRule {
  readonly id: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly bidirectional: boolean;
  readonly includeTypeOnly: boolean;
  readonly includeTests: boolean;
  readonly reason: string;
  readonly useInstead: readonly string[];
}

export interface ParsedArchPublicExportRule {
  readonly module: string;
  readonly entrypoints: readonly string[];
  readonly internalPaths: readonly string[];
  readonly includeTypeOnly: boolean;
  readonly includeTests: boolean;
}

export type ArchDefaultPolicy = "open" | "closed";

export interface ParsedArchAllowRule {
  readonly id: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly includeTypeOnly: boolean;
  readonly includeTests: boolean;
}

export interface ParsedArchRules {
  readonly defaultPolicy: ArchDefaultPolicy;
  readonly checkTypeOnly: boolean;
  readonly modules: readonly ParsedArchModule[];
  readonly layers: readonly ParsedArchLayerGroup[];
  readonly allow: readonly ParsedArchAllowRule[];
  readonly forbid: readonly ParsedArchForbidRule[];
  readonly publicExports: readonly ParsedArchPublicExportRule[];
  readonly testGlobs: readonly string[];
}

export type SourceLanguage = "js_ts" | "python" | "go" | "rust";

export interface ArchPreGateContext {
  readonly goModulePath?: string | null;
  readonly workspaceRoot?: string;
  readonly fileExists?: (relPath: string) => boolean;
}

export interface ExtractedImportEdge {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly importedMember?: boolean;
}

export interface PreArchViolation {
  readonly ruleId: string;
  readonly fromFile: string;
  readonly toTarget: string;
  readonly reason: string;
  readonly kind?: "forbid" | "unlisted" | "layer" | "deep_import" | "dynamic_loader";
}

// ---------- Constants ----------

const JS_TS_SYNTAX_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
// Non-syntax isolatedModules transpile warnings/errors that should never block pre-edit
const IGNORED_TRANSPILE_CODES: ReadonlySet<number> = new Set<number>([1205, 1208, 1209, 1294]);
const MAX_REPORTED_SYNTAX_ERRORS = 3;

// ---------- Pure Gate 1: node_modules Pre-Read / Pre-Bash Guard ----------

export function evaluateNodeModulesPreGate(
  toolName: string,
  targetOrCommand: string,
): PreToolGateDecision {
  if (targetOrCommand.trim().length === 0) {
    return { tag: "Allow" };
  }
  if (toolName === "read" && isNodeModulesInternalAccess(targetOrCommand)) {
    return {
      tag: "Warn",
      gate: "node_modules",
      reason: formatUnifiedHint({
        kind: "shell",
        detail: `reading node_modules internals (${targetOrCommand})`,
        action: "prefer .d.ts type declarations or focus on app/test code",
      }),
    };
  }
  if (toolName === "bash" && isNodeModulesInternalAccess(targetOrCommand)) {
    return {
      tag: "Warn",
      gate: "node_modules",
      reason: formatUnifiedHint({
        kind: "shell",
        detail: "inspecting node_modules implementation internals",
        action: "prefer public .d.ts interfaces and focus on app/test code",
      }),
    };
  }
  return { tag: "Allow" };
}

// ---------- Pure Gate 1b: Destructive Git / Workspace Wipeout Guard ----------

export interface DestructiveGitGuardContext {
  readonly committedFiles: readonly string[];
}

function splitShellCommandSegments(command: string): readonly string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + (command[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1] ?? "";
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments;
}

function tokenizeShellSegment(segment: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1] ?? "";
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[i + 1] ?? "";
      i += 1;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

const GIT_GLOBAL_OPTS_WITH_VALUE: ReadonlySet<string> = new Set<string>([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

function pathspecMatchesCommittedFiles(
  rawSpec: string,
  cwdPrefix: string,
  committedFiles: readonly string[],
): boolean {
  if (committedFiles.length === 0) {
    return false;
  }
  const spec = rawSpec.trim();
  if (spec.length === 0) {
    return false;
  }
  // Wildcard / repo-wide pathspecs
  if (spec === ":/" || spec === ":(top)" || spec === ":(top)." || spec === "*" || spec === ".*") {
    return true;
  }
  if (spec === "." || spec === "./") {
    if (cwdPrefix.length === 0) {
      return true;
    }
    return committedFiles.some((f) => f === cwdPrefix || f.startsWith(`${cwdPrefix}/`));
  }

  let effectiveSpec = spec;
  let basePrefix = cwdPrefix;
  if (effectiveSpec.startsWith(":/")) {
    effectiveSpec = effectiveSpec.slice(2);
    basePrefix = "";
  } else if (effectiveSpec.startsWith(":(top)")) {
    effectiveSpec = effectiveSpec.slice(":(top)".length);
    basePrefix = "";
  }

  const joined =
    basePrefix.length > 0 && !effectiveSpec.startsWith("/")
      ? posix.join(basePrefix, effectiveSpec)
      : effectiveSpec;
  const candidate = normalizePosixRelPath(joined);
  if (candidate.length === 0 || candidate === ".") {
    return true;
  }

  const hasGlob = candidate.includes("*") || candidate.includes("?");
  for (const file of committedFiles) {
    if (file === candidate || file.startsWith(`${candidate}/`)) {
      return true;
    }
    if (hasGlob && matchesGlobPattern(file, candidate, "")) {
      return true;
    }
  }
  return false;
}

function detectDestructiveGitInSegment(
  rawSegment: string,
  initialCwdPrefix: string,
  committedFiles: readonly string[],
): { readonly matchedCmd: string | null; readonly nextCwdPrefix: string } {
  const tokens = tokenizeShellSegment(rawSegment);
  if (tokens.length === 0) {
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  // Strip leading env assignments (FOO=bar) and `env` / `command` wrappers
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "env" || tok === "command") {
      idx += 1;
      continue;
    }
    break;
  }

  const cmdToken = tokens[idx];
  if (cmdToken === undefined) {
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }
  const cmdBase = cmdToken.slice(cmdToken.lastIndexOf("/") + 1);

  if (cmdBase === "cd") {
    const target = tokens[idx + 1];
    if (target === undefined || target === "-" || target === "~") {
      return { matchedCmd: null, nextCwdPrefix: "" };
    }
    if (target.startsWith("/")) {
      return { matchedCmd: null, nextCwdPrefix: "" };
    }
    const next = normalizePosixRelPath(
      initialCwdPrefix.length > 0 ? posix.join(initialCwdPrefix, target) : target,
    );
    return { matchedCmd: null, nextCwdPrefix: next === "." ? "" : next };
  }

  // Unwrap `sh -c "..."` / `bash -c "..."`
  if (cmdBase === "sh" || cmdBase === "bash" || cmdBase === "zsh") {
    const flagIdx = tokens.indexOf("-c", idx + 1);
    if (flagIdx >= 0) {
      const inner = tokens[flagIdx + 1];
      if (inner !== undefined && inner.length > 0) {
        const innerDecision = findDestructiveGitCommand(inner, committedFiles, initialCwdPrefix);
        return { matchedCmd: innerDecision, nextCwdPrefix: initialCwdPrefix };
      }
    }
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  if (cmdBase !== "git") {
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  // Skip git global options before the subcommand
  let gitCwdPrefix = initialCwdPrefix;
  let argIdx = idx + 1;
  while (argIdx < tokens.length) {
    const tok = tokens[argIdx] ?? "";
    if (!tok.startsWith("-")) {
      break;
    }
    if (tok === "-C") {
      const dirArg = tokens[argIdx + 1];
      if (dirArg !== undefined && !dirArg.startsWith("/")) {
        const next = normalizePosixRelPath(
          gitCwdPrefix.length > 0 ? posix.join(gitCwdPrefix, dirArg) : dirArg,
        );
        gitCwdPrefix = next === "." ? "" : next;
      }
      argIdx += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      const dirArg = tok.slice(2);
      if (!dirArg.startsWith("/")) {
        const next = normalizePosixRelPath(
          gitCwdPrefix.length > 0 ? posix.join(gitCwdPrefix, dirArg) : dirArg,
        );
        gitCwdPrefix = next === "." ? "" : next;
      }
      argIdx += 1;
      continue;
    }
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(tok)) {
      argIdx += 2;
      continue;
    }
    argIdx += 1;
  }

  const subcmd = tokens[argIdx];
  if (subcmd === undefined) {
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }
  const subArgs = tokens.slice(argIdx + 1);

  // 1. `git stash` (allow ONLY `list`, `show`, `-h`, `--help`)
  if (subcmd === "stash") {
    const first = subArgs[0];
    if (first === undefined) {
      return { matchedCmd: "git stash", nextCwdPrefix: initialCwdPrefix };
    }
    if (first === "list" || first === "show" || first === "-h" || first === "--help") {
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    return { matchedCmd: `git stash ${first}`, nextCwdPrefix: initialCwdPrefix };
  }

  // 2. `git reset --hard`
  if (subcmd === "reset") {
    for (const arg of subArgs) {
      if (arg === "--") break;
      if (arg === "--hard") {
        return { matchedCmd: "git reset --hard", nextCwdPrefix: initialCwdPrefix };
      }
    }
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  // 3. `git checkout -- .` / `git checkout -- <edited-file>` / `git checkout .` / `git checkout -f`
  if (subcmd === "checkout") {
    if (subArgs.includes("-h") || subArgs.includes("--help")) {
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    const dashDashIdx = subArgs.indexOf("--");
    const preDash = dashDashIdx >= 0 ? subArgs.slice(0, dashDashIdx) : subArgs;
    for (const arg of preDash) {
      if (arg === "--force" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("f"))) {
        return { matchedCmd: `git checkout ${arg}`, nextCwdPrefix: initialCwdPrefix };
      }
    }
    if (dashDashIdx >= 0) {
      const specs = subArgs.slice(dashDashIdx + 1);
      for (const spec of specs) {
        if (pathspecMatchesCommittedFiles(spec, gitCwdPrefix, committedFiles)) {
          return { matchedCmd: `git checkout -- ${spec}`, nextCwdPrefix: initialCwdPrefix };
        }
      }
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    // No `--`: collect positional args (skipping option values for `-b`, `-B`, `--orphan`, `--conflict`)
    const positional: string[] = [];
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i] ?? "";
      if (arg === "-b" || arg === "-B" || arg === "--orphan" || arg === "--conflict") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
      positional.push(arg);
    }
    for (let i = 0; i < positional.length; i += 1) {
      const arg = positional[i] ?? "";
      const isDotLike = arg === "." || arg === "./" || arg === ":/";
      if (
        (isDotLike || i >= 1 || positional.length === 1) &&
        pathspecMatchesCommittedFiles(arg, gitCwdPrefix, committedFiles)
      ) {
        return { matchedCmd: `git checkout ${arg}`, nextCwdPrefix: initialCwdPrefix };
      }
    }
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  // 4. `git restore .` / `git restore <edited-file>` (allow `--staged`-only unstaging)
  if (subcmd === "restore") {
    if (subArgs.includes("-h") || subArgs.includes("--help")) {
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    const dashDashIdx = subArgs.indexOf("--");
    const preDash = dashDashIdx >= 0 ? subArgs.slice(0, dashDashIdx) : subArgs;
    let hasStaged = false;
    let hasWorktree = false;
    const specs: string[] = [];

    for (let i = 0; i < preDash.length; i += 1) {
      const arg = preDash[i] ?? "";
      if (arg === "--staged" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("S"))) {
        hasStaged = true;
      }
      if (
        arg === "--worktree" ||
        (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("W"))
      ) {
        hasWorktree = true;
      }
      if (arg === "-s" || arg === "--source" || arg === "--conflict") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
      specs.push(arg);
    }

    if (hasStaged && !hasWorktree) {
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    if (dashDashIdx >= 0) {
      for (const spec of subArgs.slice(dashDashIdx + 1)) {
        specs.push(spec);
      }
    }
    for (const spec of specs) {
      if (pathspecMatchesCommittedFiles(spec, gitCwdPrefix, committedFiles)) {
        return { matchedCmd: `git restore ${spec}`, nextCwdPrefix: initialCwdPrefix };
      }
    }
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  // 5. `git clean -f` / `git clean -fd` / `git clean --force` (allow dry-run `-n`/`--dry-run`)
  if (subcmd === "clean") {
    if (subArgs.includes("-h") || subArgs.includes("--help")) {
      return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
    }
    let hasDryRun = false;
    let forceToken: string | null = null;
    for (const arg of subArgs) {
      if (arg === "--") break;
      if (arg === "--dry-run" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("n"))) {
        hasDryRun = true;
      }
      if (arg === "--force" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("f"))) {
        forceToken = arg;
      }
    }
    if (forceToken !== null && !hasDryRun) {
      return { matchedCmd: `git clean ${forceToken}`, nextCwdPrefix: initialCwdPrefix };
    }
    return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
  }

  return { matchedCmd: null, nextCwdPrefix: initialCwdPrefix };
}

function findDestructiveGitCommand(
  command: string,
  committedFiles: readonly string[],
  initialCwdPrefix = "",
): string | null {
  const segments = splitShellCommandSegments(command);
  let cwdPrefix = initialCwdPrefix;
  for (const segment of segments) {
    const res = detectDestructiveGitInSegment(segment, cwdPrefix, committedFiles);
    if (res.matchedCmd !== null) {
      return res.matchedCmd;
    }
    cwdPrefix = res.nextCwdPrefix;
  }
  return null;
}

/**
 * Hard PreToolUse guard against destructive git commands (`git stash`, `git reset --hard`,
 * `git checkout -- .|<edited>`, `git restore .|<edited>`, `git clean -f`) when the agent
 * has dirty committed VFS edits. Read-only inspection (`git status`, `git diff`,
 * `git stash list`, `git stash show`, `git clean -n`, `git restore --staged`) is always allowed.
 */
export function evaluateDestructiveGitPreGate(
  toolName: string,
  command: string,
  context: DestructiveGitGuardContext,
): PreToolGateDecision {
  if (toolName !== "bash" || command.trim().length === 0) {
    return { tag: "Allow" };
  }
  const committedFiles = context.committedFiles
    .map((f) => normalizePosixRelPath(f))
    .filter((f) => f.length > 0);
  if (committedFiles.length === 0) {
    return { tag: "Allow" };
  }

  const matchedCmd = findDestructiveGitCommand(command, committedFiles);
  if (matchedCmd === null) {
    return { tag: "Allow" };
  }

  return {
    tag: "Block",
    gate: "destructive_git",
    reason: `[PRE_BLOCK] Destructive git command (${matchedCmd}) would discard ${committedFiles.length} committed edit(s). Inspect git diff instead or edit target files directly.`,
  };
}

// ---------- Pure Gate 1c: Architecture Policy Write-Protection Guard ----------

const WINGBOX_MUTATING_CMDS: ReadonlySet<string> = new Set<string>([
  "rm",
  "unlink",
  "mv",
  "cp",
  "truncate",
  "chmod",
  "chown",
  "touch",
  "ln",
  "install",
  "patch",
  "ed",
  "ex",
  "vi",
  "vim",
  "nvim",
  "nano",
  "tee",
]);

const INLINE_INTERPRETER_CMDS: ReadonlySet<string> = new Set<string>([
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "ruby",
  "perl",
  "php",
]);

const INTERPRETER_WRITE_API_RE =
  /(?:open\s*\([^,)]+,\s*(?:mode\s*=\s*)?["'][^"']*[wax+][^"']*["']|open\s*\([^)]*,\s*mode\s*=\s*["'][^"']*[wax+][^"']*["']|write_text|write_bytes|writeFile|appendFile|truncate|unlink|remove|rmdir|rename|replace|shutil\.|Bun\.write|fs\.write|File\.write)/i;

const WINGBOX_REDIRECT_RE =
  /(?:^|[\s;|&])(?:\d*>>?|\&>>?)\s*["']?[^\s"'|;&]*\.wingbox(?:\/|$|["'\s;|&])/;

/**
 * Return true if `rawPath` targets `.wingbox/config.yaml` or any `.wingbox/` policy/baseline file.
 */
export function isProtectedWingboxPolicyPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replaceAll("\\", "/").replace(/^\.\/+/, "");
  if (cleaned.length === 0) return false;
  if (cleaned === ".wingbox" || cleaned.startsWith(".wingbox/")) return true;
  return /(?:^|\/)\.wingbox(?:\/|$)/.test(cleaned);
}

function tokenReferencesWingbox(token: string): boolean {
  const cleaned = token.trim().replaceAll("\\", "/");
  return /(?:^|\/|=)\.wingbox(?:\/|$)/.test(cleaned);
}

function detectWingboxPolicyMutationInSegment(rawSegment: string): string | null {
  if (!rawSegment.includes(".wingbox") && !/\bwingbox\b/.test(rawSegment)) {
    return null;
  }

  // 1. Shell output redirection targeting `.wingbox/...`
  if (WINGBOX_REDIRECT_RE.test(rawSegment)) {
    return "shell redirection into .wingbox/";
  }

  const tokens = tokenizeShellSegment(rawSegment);
  if (tokens.length === 0) return null;

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "env" || tok === "command") {
      idx += 1;
      continue;
    }
    break;
  }

  const cmdToken = tokens[idx];
  if (cmdToken === undefined) return null;
  const cmdBase = cmdToken.slice(cmdToken.lastIndexOf("/") + 1);
  const args = tokens.slice(idx + 1);

  // 2. Unwrap `sh -c "..."` / `bash -c "..."` / `zsh -c "..."`
  if (cmdBase === "sh" || cmdBase === "bash" || cmdBase === "zsh") {
    const flagIdx = tokens.indexOf("-c", idx + 1);
    if (flagIdx >= 0) {
      const inner = tokens[flagIdx + 1];
      if (inner !== undefined && inner.length > 0) {
        return detectWingboxPolicyMutationInCommand(inner);
      }
    }
    return null;
  }

  // 3. `wingbox arch baseline` mutates `.wingbox/` baseline files
  if (cmdBase === "wingbox") {
    if (args[0] === "arch" && (args[1] === "baseline" || args[1] === "init")) {
      return `wingbox arch ${args[1]}`;
    }
    return null;
  }

  const hasWingboxArg = args.some((a) => tokenReferencesWingbox(a));

  // 4. Direct file-mutating commands targeting `.wingbox/...`
  if (WINGBOX_MUTATING_CMDS.has(cmdBase) && hasWingboxArg) {
    // Allow `cp .wingbox/config.yaml /somewhere` ONLY if destination isn't `.wingbox/`?
    // Even safer: for `cp`, check if the last positional arg is `.wingbox/...`.
    if (cmdBase === "cp") {
      const positional = args.filter((a) => !a.startsWith("-"));
      const dest = positional[positional.length - 1] ?? "";
      if (!tokenReferencesWingbox(dest)) {
        return null;
      }
    }
    return `${cmdBase} targeting .wingbox/`;
  }

  // 5. `dd of=.../.wingbox/...`
  if (cmdBase === "dd" && args.some((a) => a.startsWith("of=") && tokenReferencesWingbox(a.slice(3)))) {
    return "dd targeting .wingbox/";
  }

  // 6. In-place stream editors (`sed -i`, `perl -i`, `awk -i inplace`)
  if (cmdBase === "sed" && hasWingboxArg) {
    const hasInPlace = args.some((a) => a === "-i" || a === "--in-place" || a.startsWith("-i"));
    if (hasInPlace) return "sed -i targeting .wingbox/";
  }
  if (cmdBase === "perl" && hasWingboxArg) {
    const hasInPlace = args.some(
      (a) => a === "-i" || (a.startsWith("-") && !a.startsWith("--") && a.includes("i")),
    );
    if (hasInPlace) return "perl -i targeting .wingbox/";
  }
  if (cmdBase === "awk" && hasWingboxArg) {
    const hasInPlace = args.some((a, i) => a === "-i" && (args[i + 1] ?? "").includes("inplace"));
    if (hasInPlace) return "awk -i inplace targeting .wingbox/";
  }

  // 7. `git rm` / `git checkout` / `git restore` targeting `.wingbox/`
  if (cmdBase === "git" && hasWingboxArg) {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "rm" || sub === "checkout" || sub === "restore" || sub === "mv") {
      return `git ${sub} targeting .wingbox/`;
    }
  }

  // 8. Inline script interpreters mutating `.wingbox/`
  if (INLINE_INTERPRETER_CMDS.has(cmdBase)) {
    const joined = rawSegment;
    if (joined.includes(".wingbox") && INTERPRETER_WRITE_API_RE.test(joined)) {
      return `${cmdBase} script writing to .wingbox/`;
    }
  }

  return null;
}

function detectWingboxPolicyMutationInCommand(command: string): string | null {
  for (const segment of splitShellCommandSegments(command)) {
    const found = detectWingboxPolicyMutationInSegment(segment);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Hard PreToolUse guard forbidding `edit`/`write` and mutating `bash` commands targeting
 * `.wingbox/config.yaml` or any `.wingbox/` policy/baseline file.
 * Read-only inspection (`read`, `cat .wingbox/config.yaml`, `wingbox arch check`, `wingbox build .`) is allowed.
 */
export function evaluatePolicyWriteProtectionPreGate(
  toolName: string,
  targetOrCommand: string,
  workspaceRoot?: string,
): PreToolGateDecision {
  const trimmed = targetOrCommand.trim();
  if (trimmed.length === 0) {
    return { tag: "Allow" };
  }

  if (toolName === "edit" || toolName === "write") {
    let candidate = trimmed;
    if (workspaceRoot !== undefined && workspaceRoot.trim().length > 0 && isAbsolute(trimmed)) {
      const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
      const rel = relative(canonicalRoot, resolve(trimmed)).replaceAll("\\", "/");
      if (!rel.startsWith("..")) {
        candidate = rel;
      }
    }
    if (isProtectedWingboxPolicyPath(candidate) || isProtectedWingboxPolicyPath(trimmed)) {
      const displayPath = normalizePosixRelPath(candidate);
      return {
        tag: "Block",
        gate: "policy",
        reason: withEditWriteBlockPrefix(
          `Architecture policy file '${displayPath}' under '.wingbox/' is read-only and cannot be modified. Fix the source code to comply with existing architectural boundaries instead of altering policy.`,
        ),
      };
    }
    return { tag: "Allow" };
  }

  if (toolName === "bash") {
    const matched = detectWingboxPolicyMutationInCommand(trimmed);
    if (matched !== null) {
      return {
        tag: "Block",
        gate: "policy",
        reason: `[PRE_BLOCK] Modifying or deleting architecture policy/baseline files under '.wingbox/' (${matched}) is forbidden. Keep '.wingbox/' intact and fix the source code to satisfy the architecture rules.`,
      };
    }
  }

  return { tag: "Allow" };
}

// ---------- Pure Gate 1d: Workspace Containment Guard (bash) ----------

const PATH_INSPECTION_CMDS: ReadonlySet<string> = new Set<string>([
  "ls",
  "ll",
  "la",
  "dir",
  "find",
  "fd",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "tree",
  "stat",
  "file",
  "wc",
  "diff",
  "cmp",
  "du",
  "cp",
  "mv",
  "rm",
  "sed",
  "awk",
  "readlink",
  "realpath",
  "cut",
  "sort",
  "uniq",
]);

const PATTERN_FIRST_CMDS: ReadonlySet<string> = new Set<string>([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "fd",
  "sed",
  "awk",
]);

const VALUE_TAKING_FLAGS_BY_CMD: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(["-A", "-B", "-C", "-m", "-e", "-f", "--include", "--exclude", "--exclude-dir", "--label"]),
  egrep: new Set(["-A", "-B", "-C", "-m", "-e", "-f", "--include", "--exclude", "--exclude-dir"]),
  fgrep: new Set(["-A", "-B", "-C", "-m", "-e", "-f", "--include", "--exclude", "--exclude-dir"]),
  rg: new Set(["-A", "-B", "-C", "-m", "-e", "-f", "-g", "-t", "-T", "--glob", "--iglob", "--type", "--type-not", "--max-depth"]),
  fd: new Set(["-e", "-E", "-t", "-d", "--extension", "--exclude", "--type", "--max-depth", "--search-path"]),
  head: new Set(["-n", "-c"]),
  tail: new Set(["-n", "-c"]),
  sed: new Set(["-e", "-f"]),
  awk: new Set(["-F", "-v", "-f"]),
  diff: new Set(["-U", "-C", "-x", "-X"]),
  ls: new Set(["-I", "--ignore", "--color", "--sort", "--time-style"]),
  tree: new Set(["-L", "-P", "-I"]),
};

const SIBLING_TEMP_DIR_RE =
  /(?:^|\/)(?:(?:private\/)?(?:var\/folders\/[^/\s]+\/[^/\s]+\/T|tmp)\/poly-[^/\s]*|\.\.\/poly-[^/\s]*)/;

const HARMLESS_SYSTEM_PATH_RE = /^\/dev\/(?:null|stdout|stderr|stdin|zero)$/;

const TOOL_BINARY_PATH_RE =
  /^\/(?:usr\/(?:local\/)?s?bin|bin|sbin|opt\/homebrew\/(?:bin|sbin|Cellar|opt)|Library\/|System\/|Users\/[^/]+\/(?:\.bun|\.local|\.cargo|\.nvm|\.pyenv|go)\/bin\/|home\/[^/]+\/(?:\.bun|\.local|\.cargo|\.nvm|\.pyenv|go)\/bin\/)/;

function normalizeMacAliasPath(absPath: string): string {
  const normalized = resolve(absPath).replaceAll("\\", "/");
  if (normalized.startsWith("/var/")) {
    return `/private${normalized}`;
  }
  if (normalized.startsWith("/tmp/") || normalized === "/tmp") {
    return `/private${normalized}`;
  }
  return normalized;
}

function isPathWithinWorkspace(candidateAbs: string, workspaceRoots: readonly string[]): boolean {
  const normCand = normalizeMacAliasPath(candidateAbs);
  for (const root of workspaceRoots) {
    const normRoot = normalizeMacAliasPath(root);
    if (normCand === normRoot || normCand.startsWith(`${normRoot}/`)) {
      return true;
    }
  }
  return false;
}

function stripTrailingGlobSuffix(rawToken: string): string {
  const stripped = rawToken.replace(/[*?[\]]+.*$/, "");
  return stripped.length > 0 ? stripped : rawToken;
}

function extractLeadingRedirectionTarget(token: string): string | null {
  const m = /^(?:\d*>>?|\&>>?|<)(.+)$/.exec(token);
  if (m === null) return null;
  const target = (m[1] ?? "").trim();
  if (target.length === 0 || target.startsWith("&")) return null;
  return target;
}

function isOutsideWorkspacePathToken(
  rawToken: string,
  cwdAbs: string,
  workspaceRoots: readonly string[],
  allowToolBinaryPaths: boolean,
): string | null {
  const tok = rawToken.trim();
  if (tok.length === 0) return null;
  if (HARMLESS_SYSTEM_PATH_RE.test(tok)) return null;

  // Strip redirection prefix if attached (e.g. `2>/tmp/poly-x` or `</Users/foo/bar`)
  const redirTarget = extractLeadingRedirectionTarget(tok);
  const pathCandidate = redirTarget ?? tok;
  if (HARMLESS_SYSTEM_PATH_RE.test(pathCandidate)) return null;

  // 1. Explicit sibling temp benchmark paths (e.g. `../poly-*`, `/var/folders/.../poly-*`, `/tmp/poly-*`)
  if (SIBLING_TEMP_DIR_RE.test(pathCandidate)) {
    const probe = stripTrailingGlobSuffix(pathCandidate);
    const absProbe = isAbsolute(probe) ? resolve(probe) : resolve(cwdAbs, probe);
    if (!isPathWithinWorkspace(absProbe, workspaceRoots)) {
      return pathCandidate;
    }
  }

  // 2. Relative parent traversal escaping workspace (`..`, `../...`, `a/../../b`)
  if (
    pathCandidate === ".." ||
    pathCandidate.startsWith("../") ||
    pathCandidate.includes("/../") ||
    pathCandidate.endsWith("/..")
  ) {
    const probe = stripTrailingGlobSuffix(pathCandidate);
    const absProbe = resolve(cwdAbs, probe);
    if (!isPathWithinWorkspace(absProbe, workspaceRoots)) {
      return pathCandidate;
    }
  }

  // 3. Home directory tilde escape (`~`, `~/...`)
  if (pathCandidate === "~" || pathCandidate.startsWith("~/")) {
    return pathCandidate;
  }

  // 4. Absolute paths outside workspace
  if (pathCandidate.startsWith("/")) {
    if (allowToolBinaryPaths && TOOL_BINARY_PATH_RE.test(pathCandidate)) {
      return null;
    }
    const probe = stripTrailingGlobSuffix(pathCandidate);
    const absProbe = resolve(probe);
    if (!isPathWithinWorkspace(absProbe, workspaceRoots)) {
      return pathCandidate;
    }
  }

  return null;
}

function checkSegmentWorkspaceContainment(
  rawSegment: string,
  cwdAbs: string,
  workspaceRoots: readonly string[],
): { readonly violationPath: string | null; readonly nextCwdAbs: string } {
  const tokens = tokenizeShellSegment(rawSegment);
  if (tokens.length === 0) {
    return { violationPath: null, nextCwdAbs: cwdAbs };
  }

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "env" || tok === "command") {
      idx += 1;
      continue;
    }
    break;
  }

  const cmdToken = tokens[idx];
  if (cmdToken === undefined) {
    return { violationPath: null, nextCwdAbs: cwdAbs };
  }
  const cmdBase = cmdToken.slice(cmdToken.lastIndexOf("/") + 1);
  const args = tokens.slice(idx + 1);

  // Unwrap `sh -c "..."` / `bash -c "..."` / `zsh -c "..."`
  if (cmdBase === "sh" || cmdBase === "bash" || cmdBase === "zsh") {
    const flagIdx = tokens.indexOf("-c", idx + 1);
    if (flagIdx >= 0) {
      const inner = tokens[flagIdx + 1];
      if (inner !== undefined && inner.length > 0) {
        const innerViol = findWorkspaceContainmentViolation(inner, cwdAbs, workspaceRoots);
        return { violationPath: innerViol, nextCwdAbs: cwdAbs };
      }
    }
  }

  // 1. `cd <dir>` escaping workspace
  if (cmdBase === "cd") {
    const target = args[0];
    if (target === undefined || target === "~" || target === "-") {
      return { violationPath: target ?? "~", nextCwdAbs: cwdAbs };
    }
    const nextAbs = isAbsolute(target) ? resolve(target) : resolve(cwdAbs, target);
    if (!isPathWithinWorkspace(nextAbs, workspaceRoots)) {
      return { violationPath: target, nextCwdAbs: cwdAbs };
    }
    return { violationPath: null, nextCwdAbs: nextAbs };
  }

  // 2. Any token referencing sibling temp benchmark dirs (`../poly-*`, `/var/folders/.../poly-*`, `/tmp/poly-*`)
  for (const arg of args) {
    if (SIBLING_TEMP_DIR_RE.test(arg)) {
      const probe = stripTrailingGlobSuffix(extractLeadingRedirectionTarget(arg) ?? arg);
      const absProbe = isAbsolute(probe) ? resolve(probe) : resolve(cwdAbs, probe);
      if (!isPathWithinWorkspace(absProbe, workspaceRoots)) {
        return { violationPath: arg, nextCwdAbs: cwdAbs };
      }
    }
    // Check inline code or embedded absolute `/var/folders/.../poly-*` or `/tmp/poly-*`
    const embeddedSibling =
      /(?:\/private)?(?:\/var\/folders\/[^/\s"'`]+\/[^/\s"'`]+\/T|\/tmp)\/poly-[^/\s"'`)]*/.exec(arg);
    if (embeddedSibling !== null) {
      const matchedPath = embeddedSibling[0];
      if (!isPathWithinWorkspace(matchedPath, workspaceRoots)) {
        return { violationPath: matchedPath, nextCwdAbs: cwdAbs };
      }
    }
  }

  // 3. `git -C <outside>`
  if (cmdBase === "git") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (a === "-C" && args[i + 1] !== undefined) {
        const viol = isOutsideWorkspacePathToken(args[i + 1]!, cwdAbs, workspaceRoots, false);
        if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
      } else if (a.startsWith("-C") && a.length > 2) {
        const viol = isOutsideWorkspacePathToken(a.slice(2), cwdAbs, workspaceRoots, false);
        if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
      }
    }
  }

  // 4. Path arguments on inspection / file commands
  if (PATH_INSPECTION_CMDS.has(cmdBase)) {
    const valueFlags = VALUE_TAKING_FLAGS_BY_CMD[cmdBase];
    let hasExplicitPatternFlag = false;
    let positionalIndex = 0;
    let afterDashDash = false;
    let inFindPredicates = false;

    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";

      // Standalone redirection operator followed by target token
      if (a === ">" || a === ">>" || a === "<" || a === "1>" || a === "2>" || a === "&>") {
        const nextTok = args[i + 1];
        if (nextTok !== undefined) {
          const viol = isOutsideWorkspacePathToken(nextTok, cwdAbs, workspaceRoots, false);
          if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
          i += 1;
        }
        continue;
      }

      if (extractLeadingRedirectionTarget(a) !== null) {
        const viol = isOutsideWorkspacePathToken(a, cwdAbs, workspaceRoots, false);
        if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
        continue;
      }

      if (cmdBase === "find") {
        if (a.startsWith("-") || a === "!" || a === "(" || a === ")") {
          inFindPredicates = true;
          continue;
        }
        if (inFindPredicates) continue;
        const viol = isOutsideWorkspacePathToken(a, cwdAbs, workspaceRoots, false);
        if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
        continue;
      }

      if (!afterDashDash && a === "--") {
        afterDashDash = true;
        continue;
      }

      if (!afterDashDash && a.startsWith("-") && a.length > 1) {
        if (a === "-e" || a === "-f" || a === "--regexp" || a === "--file") {
          hasExplicitPatternFlag = true;
        }
        if (a === "--search-path" && args[i + 1] !== undefined) {
          const viol = isOutsideWorkspacePathToken(args[i + 1]!, cwdAbs, workspaceRoots, false);
          if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
          i += 1;
          continue;
        }
        if (a.startsWith("--search-path=")) {
          const viol = isOutsideWorkspacePathToken(
            a.slice("--search-path=".length),
            cwdAbs,
            workspaceRoots,
            false,
          );
          if (viol !== null) return { violationPath: viol, nextCwdAbs: cwdAbs };
          continue;
        }
        if (valueFlags?.has(a) === true) {
          i += 1;
        }
        continue;
      }

      // Skip the first positional argument on pattern-first commands (`grep PATTERN PATH...`)
      const isPatternArg =
        PATTERN_FIRST_CMDS.has(cmdBase) && !hasExplicitPatternFlag && positionalIndex === 0;
      positionalIndex += 1;
      if (isPatternArg) {
        continue;
      }

      const viol = isOutsideWorkspacePathToken(a, cwdAbs, workspaceRoots, true);
      if (viol !== null) {
        return { violationPath: viol, nextCwdAbs: cwdAbs };
      }
    }
  }

  return { violationPath: null, nextCwdAbs: cwdAbs };
}

function findWorkspaceContainmentViolation(
  command: string,
  initialCwdAbs: string,
  workspaceRoots: readonly string[],
): string | null {
  let cwdAbs = initialCwdAbs;
  for (const segment of splitShellCommandSegments(command)) {
    const res = checkSegmentWorkspaceContainment(segment, cwdAbs, workspaceRoots);
    if (res.violationPath !== null) {
      return res.violationPath;
    }
    cwdAbs = res.nextCwdAbs;
  }
  return null;
}

/**
 * Hard PreToolUse guard containing `bash` inspection commands inside `workspaceRoot`.
 * Blocks explicit inspection of sibling temp benchmark directories (`../poly-*`,
 * `/var/folders/.../poly-*`, `/tmp/poly-*`) and parent/absolute paths outside `workspaceRoot`
 * (e.g. `grep ... /Users/...`), while allowing normal tool binaries and workspace commands.
 */
const SENSITIVE_TMP_BENCHMARK_RE =
  /^\/(?:private\/)?tmp\/(?:archbench|poly|sbp|wingbox|bench|eval|harness|swe-bench)[-_./]/i;

export interface WorkspaceContainmentOptions {
  /**
   * When true (repos without `.wingbox/config.yaml` architecture policy), allow harmless
   * `/tmp/<scratch>` debugging files while still blocking parent traversal, system/home dirs,
   * and sibling benchmark temp directories (`/tmp/archbench-*`, `/tmp/poly-*`, `/tmp/sbp-*`).
   */
  readonly allowTmpScratch?: boolean;
}

export function evaluateWorkspaceContainmentPreGate(
  toolName: string,
  command: string,
  workspaceRoot: string,
  options?: WorkspaceContainmentOptions,
): PreToolGateDecision {
  if (toolName !== "bash" || command.trim().length === 0 || workspaceRoot.trim().length === 0) {
    return { tag: "Allow" };
  }
  const resolvedRoot = resolve(workspaceRoot);
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const roots = resolvedRoot === canonicalRoot ? [canonicalRoot] : [canonicalRoot, resolvedRoot];

  const violationPath = findWorkspaceContainmentViolation(command, canonicalRoot, roots);
  if (violationPath === null) {
    return { tag: "Allow" };
  }

  if (
    options?.allowTmpScratch === true &&
    /^\/(?:private\/)?tmp\/[^/]+(?:\/[^/]+)?$/.test(violationPath) &&
    !violationPath.includes("..") &&
    !SENSITIVE_TMP_BENCHMARK_RE.test(violationPath)
  ) {
    return { tag: "Allow" };
  }

  return {
    tag: "Block",
    gate: "workspace_containment",
    reason: `[PRE_BLOCK] Shell command references path outside workspace root ('${violationPath}'). Keep all file inspection and edits strictly within the current workspace.`,
  };
}

// ---------- Pure Gate 2: Local In-Memory Syntax Gate ----------

/**
 * Parse a JS/TS file in memory via `ts.transpileModule` and return strictly local
 * syntactic parse errors (zero semantic/cross-file type checks, ~1ms warm).
 */
export function collectLocalSyntaxErrors(
  fileName: string,
  content: string,
): readonly LocalSyntaxError[] {
  if (!JS_TS_SYNTAX_EXT_RE.test(fileName)) {
    return [];
  }

  const transpiled = ts.transpileModule(content, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      isolatedModules: false,
    },
  });

  const diags = transpiled.diagnostics ?? [];
  const errors: LocalSyntaxError[] = [];
  for (const d of diags) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    if (IGNORED_TRANSPILE_CODES.has(d.code)) continue;
    const message = ts.flattenDiagnosticMessageText(d.messageText, " ").trim();
    let line = 1;
    let column = 1;
    if (d.file !== undefined && d.start !== undefined) {
      const lc = d.file.getLineAndCharacterOfPosition(d.start);
      line = lc.line + 1;
      column = lc.character + 1;
    }
    errors.push({ code: d.code, line, column, message });
  }
  return errors;
}

function syntaxSignature(err: LocalSyntaxError): string {
  return `${err.code}|${err.message}`;
}

export type UnbalancedDelimiter =
  | {
      readonly kind: "UnclosedOpen";
      readonly openChar: "{" | "(" | "[";
      readonly expectedClose: "}" | ")" | "]";
      readonly line: number;
      readonly column: number;
    }
  | {
      readonly kind: "UnexpectedClose";
      readonly closeChar: "}" | ")" | "]";
      readonly line: number;
      readonly column: number;
    };

function offsetToLineCol(content: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let lastNewline = -1;
  const bound = Math.min(offset, content.length);
  for (let i = 0; i < bound; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: bound - lastNewline };
}

/**
 * Pure TypeScript/JavaScript delimiter balance scanner using `ts.createScanner`
 * (respecting strings, template literals, regexes, and comments) to pinpoint the exact
 * line of an unclosed `{`/`(`/ `[` or unmatched closing delimiter.
 */
export function findUnbalancedDelimiter(content: string): UnbalancedDelimiter | null {
  const scanner = ts.createScanner(ts.ScriptTarget.ESNext, true, ts.LanguageVariant.JSX, content);
  type StackEntry =
    | { readonly kind: "brace"; readonly ch: "{" | "(" | "["; readonly pos: number }
    | { readonly kind: "template"; readonly pos: number };
  const stack: StackEntry[] = [];

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.OpenBraceToken) {
      stack.push({ kind: "brace", ch: "{", pos: scanner.getTokenPos() });
    } else if (token === ts.SyntaxKind.OpenParenToken) {
      stack.push({ kind: "brace", ch: "(", pos: scanner.getTokenPos() });
    } else if (token === ts.SyntaxKind.OpenBracketToken) {
      stack.push({ kind: "brace", ch: "[", pos: scanner.getTokenPos() });
    } else if (token === ts.SyntaxKind.TemplateHead) {
      stack.push({ kind: "template", pos: scanner.getTokenPos() });
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      const top = stack[stack.length - 1];
      if (top === undefined) {
        const lc = offsetToLineCol(content, scanner.getTokenPos());
        return { kind: "UnexpectedClose", closeChar: "}", line: lc.line, column: lc.column };
      }
      if (top.kind === "template") {
        stack.pop();
        const rescanned = scanner.reScanTemplateToken(false);
        if (rescanned === ts.SyntaxKind.TemplateMiddle) {
          stack.push({ kind: "template", pos: scanner.getTokenPos() });
        }
      } else if (top.ch === "{") {
        stack.pop();
      } else {
        const lc = offsetToLineCol(content, top.pos);
        const expectedClose = top.ch === "(" ? ")" : "]";
        return {
          kind: "UnclosedOpen",
          openChar: top.ch,
          expectedClose,
          line: lc.line,
          column: lc.column,
        };
      }
    } else if (token === ts.SyntaxKind.CloseParenToken) {
      const top = stack[stack.length - 1];
      if (top === undefined) {
        const lc = offsetToLineCol(content, scanner.getTokenPos());
        return { kind: "UnexpectedClose", closeChar: ")", line: lc.line, column: lc.column };
      }
      if (top.kind === "brace" && top.ch === "(") {
        stack.pop();
      } else if (top.kind === "brace") {
        const lc = offsetToLineCol(content, top.pos);
        const expectedClose = top.ch === "{" ? "}" : "]";
        return {
          kind: "UnclosedOpen",
          openChar: top.ch,
          expectedClose,
          line: lc.line,
          column: lc.column,
        };
      }
    } else if (token === ts.SyntaxKind.CloseBracketToken) {
      const top = stack[stack.length - 1];
      if (top === undefined) {
        const lc = offsetToLineCol(content, scanner.getTokenPos());
        return { kind: "UnexpectedClose", closeChar: "]", line: lc.line, column: lc.column };
      }
      if (top.kind === "brace" && top.ch === "[") {
        stack.pop();
      } else if (top.kind === "brace") {
        const lc = offsetToLineCol(content, top.pos);
        const expectedClose = top.ch === "{" ? "}" : ")";
        return {
          kind: "UnclosedOpen",
          openChar: top.ch,
          expectedClose,
          line: lc.line,
          column: lc.column,
        };
      }
    }
    token = scanner.scan();
  }

  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i];
    if (entry !== undefined && entry.kind === "brace") {
      const lc = offsetToLineCol(content, entry.pos);
      const expectedClose = entry.ch === "{" ? "}" : entry.ch === "(" ? ")" : "]";
      return {
        kind: "UnclosedOpen",
        openChar: entry.ch,
        expectedClose,
        line: lc.line,
        column: lc.column,
      };
    }
  }

  return null;
}

/**
 * Compare proposed content against previous content and block ONLY when the edit/write
 * introduces NEW local syntax error(s). Pre-existing syntax errors being kept or reduced
 * are never blocked so broken files can be repaired incrementally.
 */
export function evaluateLocalSyntaxPreGate(
  relPath: string,
  previousContent: string | null,
  proposedContent: string,
): PreToolGateDecision {
  const cleanPath = normalizePosixRelPath(relPath);
  if (!JS_TS_SYNTAX_EXT_RE.test(cleanPath)) {
    return { tag: "Allow" };
  }

  const nextErrors = collectLocalSyntaxErrors(cleanPath, proposedContent);
  if (nextErrors.length === 0) {
    return { tag: "Allow" };
  }

  let newErrors: readonly LocalSyntaxError[] = nextErrors;
  if (previousContent !== null) {
    const prevErrors = collectLocalSyntaxErrors(cleanPath, previousContent);
    if (prevErrors.length > 0) {
      const prevCounts = new Map<string, number>();
      for (const pe of prevErrors) {
        const sig = syntaxSignature(pe);
        prevCounts.set(sig, (prevCounts.get(sig) ?? 0) + 1);
      }
      const added: LocalSyntaxError[] = [];
      for (const ne of nextErrors) {
        const sig = syntaxSignature(ne);
        const remaining = prevCounts.get(sig) ?? 0;
        if (remaining > 0) {
          prevCounts.set(sig, remaining - 1);
        } else {
          added.push(ne);
        }
      }
      newErrors = added;
    }
  }

  if (newErrors.length === 0) {
    return { tag: "Allow" };
  }

  const summary = newErrors
    .slice(0, MAX_REPORTED_SYNTAX_ERRORS)
    .map((e) => `${cleanPath}:${e.line}:${e.column} TS${e.code} ${e.message}`)
    .join("; ");
  const extra =
    newErrors.length > MAX_REPORTED_SYNTAX_ERRORS
      ? ` (+${newErrors.length - MAX_REPORTED_SYNTAX_ERRORS} more)`
      : "";

  const unbalanced = findUnbalancedDelimiter(proposedContent);
  const unbalancedHint =
    unbalanced === null
      ? ""
      : unbalanced.kind === "UnclosedOpen"
        ? ` (unbalanced '${unbalanced.openChar}' opened at line ${unbalanced.line}, missing '${unbalanced.expectedClose}')`
        : ` (unbalanced closing '${unbalanced.closeChar}' at line ${unbalanced.line})`;

  return {
    tag: "Block",
    gate: "syntax",
    reason: withEditWriteBlockPrefix(`pre-edit syntax error: ${summary}${extra}${unbalancedHint}`),
  };
}

// ---------- Pure Gate 3: Pre-Edit Arch Rules Gate ----------

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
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
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function parseInlineYamlStringList(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    const scalar = unquoteYamlScalar(trimmed);
    return scalar.length > 0 ? [scalar] : [];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      const val = unquoteYamlScalar(cur);
      if (val.length > 0) items.push(val);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const last = unquoteYamlScalar(cur);
  if (last.length > 0) items.push(last);
  return items;
}

function indentOf(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

/**
 * Pure, dependency-free parser for `.wingbox/config.yaml` arch rules (`default_policy`,
 * `check_type_only`, `arch.modules`, `arch.layers`, `arch.allow`, `arch.forbid`,
 * `arch.public_exports`, and `parts.<part>.order`).
 */
export function parseArchConfigYaml(yamlText: string): Result<PreGateError, ParsedArchRules> {
  const rawLines = yamlText.split(/\r?\n/);
  const lines = rawLines.map((l) => stripYamlComment(l).replace(/\s+$/, ""));

  let defaultPolicy: ArchDefaultPolicy = "open";
  let checkTypeOnly = false;
  const modules: ParsedArchModule[] = [];
  const layers: ParsedArchLayerGroup[] = [];
  const allow: ParsedArchAllowRule[] = [];
  const forbid: ParsedArchForbidRule[] = [];
  const publicExports: ParsedArchPublicExportRule[] = [];
  const testGlobs: string[] = [];

  interface MutableModule {
    id: string;
    root: string;
    globs: string[];
  }
  interface MutableRank {
    id: string;
    rank: number;
    paths: string[];
  }
  interface MutableLayerGroup {
    part: string;
    strictDownward: boolean;
    compositionRoots: string[];
    ranks: MutableRank[];
  }
  interface MutableAllow {
    id: string;
    from: string[];
    to: string[];
    includeTypeOnly: boolean;
    includeTests: boolean;
  }
  interface MutableForbid {
    id: string;
    from: string[];
    to: string[];
    bidirectional: boolean;
    includeTypeOnly: boolean;
    includeTests: boolean;
    reason: string;
    useInstead: string[];
  }
  interface MutablePublicExport {
    module: string;
    entrypoints: string[];
    internalPaths: string[];
    includeTypeOnly: boolean;
    includeTests: boolean;
  }

  let topSection: "none" | "arch" | "parts" = "none";
  let archSection: "none" | "modules" | "layers" | "allow" | "forbid" | "public_exports" | "other" = "none";
  let curModule: MutableModule | null = null;
  let curLayerGroup: MutableLayerGroup | null = null;
  let curRank: MutableRank | null = null;
  let curAllow: MutableAllow | null = null;
  let curForbid: MutableForbid | null = null;
  let curPublicExport: MutablePublicExport | null = null;
  let listTarget: string[] | null = null;
  let listTargetIndent = -1;

  // Parts `order:` tracking
  let curPartPath: string | null = null;
  let curPartIndent = -1;
  let inPartOrder = false;
  let curPartOrderRanks: MutableRank[] = [];

  const flushModule = (): void => {
    if (curModule !== null && curModule.id.length > 0) {
      modules.push({
        id: curModule.id,
        root: normalizePosixRelPath(curModule.root),
        globs: [...curModule.globs],
      });
    }
    curModule = null;
  };

  const flushRank = (): void => {
    if (curRank !== null && curLayerGroup !== null && curRank.id.length > 0) {
      curLayerGroup.ranks.push({
        id: curRank.id,
        rank: curRank.rank,
        paths: [...curRank.paths],
      });
    }
    curRank = null;
  };

  const flushLayerGroup = (): void => {
    flushRank();
    if (curLayerGroup !== null && curLayerGroup.ranks.length > 0) {
      layers.push({
        part: normalizePosixRelPath(curLayerGroup.part),
        strictDownward: curLayerGroup.strictDownward,
        compositionRoots: [...curLayerGroup.compositionRoots],
        ranks: curLayerGroup.ranks.map((r) => ({ id: r.id, rank: r.rank, paths: [...r.paths] })),
      });
    }
    curLayerGroup = null;
  };

  const flushAllow = (): void => {
    if (curAllow !== null && curAllow.from.length > 0 && curAllow.to.length > 0) {
      allow.push({
        id: curAllow.id || "allow-rule",
        from: [...curAllow.from],
        to: [...curAllow.to],
        includeTypeOnly: curAllow.includeTypeOnly,
        includeTests: curAllow.includeTests,
      });
    }
    curAllow = null;
  };

  const flushForbid = (): void => {
    if (curForbid !== null && curForbid.from.length > 0 && curForbid.to.length > 0) {
      forbid.push({
        id: curForbid.id || "forbid-rule",
        from: [...curForbid.from],
        to: [...curForbid.to],
        bidirectional: curForbid.bidirectional,
        includeTypeOnly: curForbid.includeTypeOnly,
        includeTests: curForbid.includeTests,
        reason: curForbid.reason,
        useInstead: [...curForbid.useInstead],
      });
    }
    curForbid = null;
  };

  const flushPublicExport = (): void => {
    if (
      curPublicExport !== null &&
      curPublicExport.module.length > 0 &&
      (curPublicExport.entrypoints.length > 0 || curPublicExport.internalPaths.length > 0)
    ) {
      publicExports.push({
        module: curPublicExport.module,
        entrypoints: curPublicExport.entrypoints.map((e) => normalizePosixRelPath(e)),
        internalPaths: curPublicExport.internalPaths.map((p) => normalizePosixRelPath(p)),
        includeTypeOnly: curPublicExport.includeTypeOnly,
        includeTests: curPublicExport.includeTests,
      });
    }
    curPublicExport = null;
  };

  const flushPartOrder = (): void => {
    if (curPartPath !== null && curPartOrderRanks.length > 0) {
      layers.push({
        part: curPartPath === "." ? "" : normalizePosixRelPath(curPartPath),
        strictDownward: false,
        compositionRoots: [],
        ranks: curPartOrderRanks.map((r) => ({ id: r.id, rank: r.rank, paths: [...r.paths] })),
      });
    }
    curPartOrderRanks = [];
    inPartOrder = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const indent = indentOf(line);

    if (listTarget !== null && indent > listTargetIndent && trimmed.startsWith("- ")) {
      const val = unquoteYamlScalar(trimmed.slice(2));
      if (val.length > 0) listTarget.push(val);
      continue;
    } else if (listTarget !== null && indent <= listTargetIndent) {
      listTarget = null;
      listTargetIndent = -1;
    }

    if (indent === 0) {
      flushModule();
      flushLayerGroup();
      flushAllow();
      flushForbid();
      flushPublicExport();
      flushPartOrder();
      archSection = "none";
      curPartPath = null;
      if (trimmed === "arch:") {
        topSection = "arch";
      } else if (trimmed === "parts:") {
        topSection = "parts";
      } else {
        topSection = "none";
      }
      continue;
    }

    if (topSection === "parts") {
      if (indent === 2 && trimmed.endsWith(":")) {
        flushPartOrder();
        curPartPath = unquoteYamlScalar(trimmed.slice(0, -1));
        curPartIndent = indent;
        continue;
      }
      if (curPartPath !== null && indent === curPartIndent + 2) {
        if (trimmed === "order:") {
          inPartOrder = true;
          curPartOrderRanks = [];
          continue;
        }
        inPartOrder = false;
        continue;
      }
      if (inPartOrder && trimmed.startsWith("- ")) {
        const entry = trimmed.slice(2).trim();
        const colonIdx = entry.indexOf(":");
        if (colonIdx > 0) {
          const layerId = unquoteYamlScalar(entry.slice(0, colonIdx));
          const folders = parseInlineYamlStringList(entry.slice(colonIdx + 1));
          const paths = folders.map((f) => (f === "." ? "**" : `${normalizePosixRelPath(f)}/**`));
          curPartOrderRanks.push({
            id: layerId,
            rank: curPartOrderRanks.length,
            paths,
          });
        }
      }
      continue;
    }

    if (topSection !== "arch") continue;

    if (indent === 2) {
      flushModule();
      flushLayerGroup();
      flushAllow();
      flushForbid();
      flushPublicExport();
      if (trimmed === "modules:") archSection = "modules";
      else if (trimmed === "layers:") archSection = "layers";
      else if (trimmed === "allow:") archSection = "allow";
      else if (trimmed === "forbid:") archSection = "forbid";
      else if (trimmed === "public_exports:") archSection = "public_exports";
      else if (trimmed.startsWith("default_policy:")) {
        archSection = "other";
        const val = unquoteYamlScalar(trimmed.slice("default_policy:".length)).toLowerCase();
        if (val === "closed" || val === "open") {
          defaultPolicy = val;
        }
      } else if (trimmed.startsWith("check_type_only:")) {
        archSection = "other";
        const val = unquoteYamlScalar(trimmed.slice("check_type_only:".length)).toLowerCase();
        checkTypeOnly = val === "true";
      } else if (trimmed.startsWith("tests:")) {
        archSection = "other";
        const val = trimmed.slice("tests:".length).trim();
        if (val.length > 0) {
          testGlobs.push(...parseInlineYamlStringList(val));
        } else {
          listTarget = testGlobs;
          listTargetIndent = indent;
        }
      } else archSection = "other";
      continue;
    }

    if (archSection === "modules") {
      if (indent === 4 && trimmed.startsWith("- ")) {
        flushModule();
        curModule = { id: "", root: "", globs: [] };
        const rest = trimmed.slice(2).trim();
        const colon = rest.indexOf(":");
        if (colon > 0) {
          const k = rest.slice(0, colon).trim();
          const v = rest.slice(colon + 1).trim();
          if (k === "id") curModule.id = unquoteYamlScalar(v);
          else if (k === "root") curModule.root = unquoteYamlScalar(v);
          else if (k === "globs") curModule.globs.push(...parseInlineYamlStringList(v));
        }
        continue;
      }
      if (curModule !== null && indent >= 6) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          const k = trimmed.slice(0, colon).trim();
          const v = trimmed.slice(colon + 1).trim();
          if (k === "id") curModule.id = unquoteYamlScalar(v);
          else if (k === "root") curModule.root = unquoteYamlScalar(v);
          else if (k === "globs") {
            if (v.length > 0) {
              curModule.globs.push(...parseInlineYamlStringList(v));
            } else {
              listTarget = curModule.globs;
              listTargetIndent = indent;
            }
          }
        }
      }
      continue;
    }

    if (archSection === "layers") {
      if (indent === 4 && trimmed.startsWith("- ")) {
        flushLayerGroup();
        curLayerGroup = { part: "", strictDownward: false, compositionRoots: [], ranks: [] };
        const rest = trimmed.slice(2).trim();
        const colon = rest.indexOf(":");
        if (colon > 0) {
          const k = rest.slice(0, colon).trim();
          const v = rest.slice(colon + 1).trim();
          if (k === "part" || k === "module") curLayerGroup.part = unquoteYamlScalar(v);
          else if (k === "strict_downward") curLayerGroup.strictDownward = v === "true";
        }
        continue;
      }
      if (curLayerGroup !== null) {
        if (indent === 6) {
          flushRank();
          const colon = trimmed.indexOf(":");
          if (colon > 0) {
            const k = trimmed.slice(0, colon).trim();
            const v = trimmed.slice(colon + 1).trim();
            if (k === "part" || k === "module") curLayerGroup.part = unquoteYamlScalar(v);
            else if (k === "strict_downward") curLayerGroup.strictDownward = v === "true";
            else if (k === "composition_roots") {
              if (v.length > 0) {
                curLayerGroup.compositionRoots.push(...parseInlineYamlStringList(v));
              } else {
                listTarget = curLayerGroup.compositionRoots;
                listTargetIndent = indent;
              }
            }
          }
          continue;
        }
        if (indent === 8 && trimmed.startsWith("- ")) {
          flushRank();
          curRank = { id: "", rank: curLayerGroup.ranks.length, paths: [] };
          const rest = trimmed.slice(2).trim();
          const colon = rest.indexOf(":");
          if (colon > 0) {
            const k = rest.slice(0, colon).trim();
            const v = rest.slice(colon + 1).trim();
            if (k === "id") curRank.id = unquoteYamlScalar(v);
            else if (k === "rank" && Number.isFinite(Number(v))) curRank.rank = Number(v);
          }
          continue;
        }
        if (curRank !== null && indent === 10) {
          const colon = trimmed.indexOf(":");
          if (colon > 0) {
            const k = trimmed.slice(0, colon).trim();
            const v = trimmed.slice(colon + 1).trim();
            if (k === "id") curRank.id = unquoteYamlScalar(v);
            else if (k === "rank" && Number.isFinite(Number(v))) curRank.rank = Number(v);
            else if (k === "paths") {
              if (v.length > 0) {
                curRank.paths.push(...parseInlineYamlStringList(v));
              } else {
                listTarget = curRank.paths;
                listTargetIndent = indent;
              }
            }
          }
        }
      }
      continue;
    }

    if (archSection === "allow") {
      if (indent === 4 && trimmed.startsWith("- ")) {
        flushAllow();
        curAllow = {
          id: "",
          from: [],
          to: [],
          includeTypeOnly: false,
          includeTests: false,
        };
        const rest = trimmed.slice(2).trim();
        const colon = rest.indexOf(":");
        if (colon > 0) {
          const k = rest.slice(0, colon).trim();
          const v = rest.slice(colon + 1).trim();
          if (k === "id") curAllow.id = unquoteYamlScalar(v);
          else if (k === "from" && v.length > 0) curAllow.from.push(...parseInlineYamlStringList(v));
          else if (k === "to" && v.length > 0) curAllow.to.push(...parseInlineYamlStringList(v));
        }
        continue;
      }
      if (curAllow !== null && indent >= 6) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          const k = trimmed.slice(0, colon).trim();
          const v = trimmed.slice(colon + 1).trim();
          if (k === "id") curAllow.id = unquoteYamlScalar(v);
          else if (k === "from") {
            if (v.length > 0) curAllow.from.push(...parseInlineYamlStringList(v));
            else {
              listTarget = curAllow.from;
              listTargetIndent = indent;
            }
          } else if (k === "to") {
            if (v.length > 0) curAllow.to.push(...parseInlineYamlStringList(v));
            else {
              listTarget = curAllow.to;
              listTargetIndent = indent;
            }
          } else if (k === "include_type_only") curAllow.includeTypeOnly = v === "true";
          else if (k === "include_tests") curAllow.includeTests = v === "true";
        }
      }
      continue;
    }

    if (archSection === "forbid") {
      if (indent === 4 && trimmed.startsWith("- ")) {
        flushForbid();
        curForbid = {
          id: "",
          from: [],
          to: [],
          bidirectional: false,
          includeTypeOnly: false,
          includeTests: false,
          reason: "",
          useInstead: [],
        };
        const rest = trimmed.slice(2).trim();
        const colon = rest.indexOf(":");
        if (colon > 0) {
          const k = rest.slice(0, colon).trim();
          const v = rest.slice(colon + 1).trim();
          if (k === "id") curForbid.id = unquoteYamlScalar(v);
        }
        continue;
      }
      if (curForbid !== null && indent >= 6) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          const k = trimmed.slice(0, colon).trim();
          const v = trimmed.slice(colon + 1).trim();
          if (k === "id") curForbid.id = unquoteYamlScalar(v);
          else if (k === "from") {
            if (v.length > 0) curForbid.from.push(...parseInlineYamlStringList(v));
            else {
              listTarget = curForbid.from;
              listTargetIndent = indent;
            }
          } else if (k === "to") {
            if (v.length > 0) curForbid.to.push(...parseInlineYamlStringList(v));
            else {
              listTarget = curForbid.to;
              listTargetIndent = indent;
            }
          } else if (k === "bidirectional") curForbid.bidirectional = v === "true";
          else if (k === "include_type_only") curForbid.includeTypeOnly = v === "true";
          else if (k === "include_tests") curForbid.includeTests = v === "true";
          else if (k === "reason") curForbid.reason = unquoteYamlScalar(v);
          else if (k === "use_instead") {
            if (v.length > 0) curForbid.useInstead.push(...parseInlineYamlStringList(v));
            else {
              listTarget = curForbid.useInstead;
              listTargetIndent = indent;
            }
          }
        }
      }
      continue;
    }

    if (archSection === "public_exports") {
      if (indent === 4 && trimmed.startsWith("- ")) {
        flushPublicExport();
        curPublicExport = {
          module: "",
          entrypoints: [],
          internalPaths: [],
          includeTypeOnly: true,
          includeTests: false,
        };
        const rest = trimmed.slice(2).trim();
        const colon = rest.indexOf(":");
        if (colon > 0) {
          const k = rest.slice(0, colon).trim();
          const v = rest.slice(colon + 1).trim();
          if (k === "module" || k === "id") curPublicExport.module = unquoteYamlScalar(v);
          else if (k === "entrypoints" || k === "public") {
            curPublicExport.entrypoints.push(...parseInlineYamlStringList(v));
          } else if (k === "internal" || k === "internal_paths") {
            curPublicExport.internalPaths.push(...parseInlineYamlStringList(v));
          }
        }
        continue;
      }
      if (curPublicExport !== null && indent >= 6) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          const k = trimmed.slice(0, colon).trim();
          const v = trimmed.slice(colon + 1).trim();
          if (k === "module" || k === "id") curPublicExport.module = unquoteYamlScalar(v);
          else if (k === "entrypoints" || k === "public") {
            if (v.length > 0) {
              curPublicExport.entrypoints.push(...parseInlineYamlStringList(v));
            } else {
              listTarget = curPublicExport.entrypoints;
              listTargetIndent = indent;
            }
          } else if (k === "internal" || k === "internal_paths") {
            if (v.length > 0) {
              curPublicExport.internalPaths.push(...parseInlineYamlStringList(v));
            } else {
              listTarget = curPublicExport.internalPaths;
              listTargetIndent = indent;
            }
          } else if (k === "include_type_only") curPublicExport.includeTypeOnly = v === "true";
          else if (k === "include_tests") curPublicExport.includeTests = v === "true";
        }
      }
    }
  }

  flushModule();
  flushLayerGroup();
  flushAllow();
  flushForbid();
  flushPublicExport();
  flushPartOrder();

  return Ok({ defaultPolicy, checkTypeOnly, modules, layers, allow, forbid, publicExports, testGlobs });
}

function globToRegExp(rawGlob: string): RegExp {
  const norm = normalizePosixRelPath(rawGlob);
  let out = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i] ?? "";
    const next = i + 1 < norm.length ? (norm[i + 1] ?? "") : "";
    if (ch === "*" && next === "*") {
      if (norm[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      continue;
    }
    out += ch;
  }
  out += "$";
  return new RegExp(out);
}

function matchesGlobPattern(relPath: string, pattern: string, basePart: string): boolean {
  const normPath = normalizePosixRelPath(relPath);
  const normPattern = normalizePosixRelPath(pattern);
  const fullPattern =
    basePart.length > 0 && !normPattern.startsWith(`${basePart}/`) && normPattern !== basePart
      ? `${basePart}/${normPattern}`
      : normPattern;
  if (globToRegExp(fullPattern).test(normPath)) return true;
  // Also match bare directory prefix without extension when target specifier has no extension
  if (fullPattern.endsWith("/**")) {
    const prefix = fullPattern.slice(0, -3);
    if (normPath === prefix || normPath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

export function detectSourceLanguage(filePath?: string): SourceLanguage {
  if (filePath === undefined) return "js_ts";
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".rs")) return "rust";
  return "js_ts";
}

/**
 * Strip `#` comments and triple-quoted string bodies from Python source while preserving newlines.
 * Pure, deterministic, O(n).
 */
export function stripPythonComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? "";
    const next = i + 1 < len ? (source[i + 1] ?? "") : "";
    const third = i + 2 < len ? (source[i + 2] ?? "") : "";

    // Triple-quoted strings / docstrings: replace body with spaces/newlines so examples inside don't parse as imports
    if ((ch === '"' && next === '"' && third === '"') || (ch === "'" && next === "'" && third === "'")) {
      const q = ch;
      out.push("   ");
      i += 3;
      while (i < len) {
        const c = source[i] ?? "";
        if (c === "\\" && i + 1 < len) {
          if (source[i + 1] === "\n") out.push("\n");
          i += 2;
          continue;
        }
        if (c === q && source[i + 1] === q && source[i + 2] === q) {
          i += 3;
          break;
        }
        if (c === "\n") out.push("\n");
        i += 1;
      }
      continue;
    }

    // Single/double quoted strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i] ?? "";
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          out.push(source[i + 1] ?? "");
          i += 2;
          continue;
        }
        i += 1;
        if (c === q || c === "\n") break;
      }
      continue;
    }

    // Hash line comment
    if (ch === "#") {
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/**
 * Strip `//` and nested `/* ... *\/` comments from Rust source without misinterpreting
 * Rust lifetime tokens (`'a`, `'static`) as unclosed single-quoted strings.
 */
export function stripRustComments(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i] ?? "";
    const next = i + 1 < len ? (source[i + 1] ?? "") : "";

    // Raw string literals: r"...", r#"..."#, br#"..."#
    if (
      (ch === "r" || (ch === "b" && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1] ?? ""))
    ) {
      let j = ch === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (j < len && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (j < len && source[j] === '"') {
        out.push(source.slice(i, j + 1));
        i = j + 1;
        while (i < len) {
          const c = source[i] ?? "";
          out.push(c);
          if (c === '"') {
            let matched = 0;
            while (matched < hashes && source[i + 1 + matched] === "#") {
              matched += 1;
            }
            if (matched === hashes) {
              for (let k = 1; k <= hashes; k += 1) {
                out.push("#");
              }
              i += 1 + hashes;
              break;
            }
          }
          i += 1;
        }
        continue;
      }
    }

    // Double-quoted strings
    if (ch === '"') {
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i] ?? "";
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          out.push(source[i + 1] ?? "");
          i += 2;
          continue;
        }
        i += 1;
        if (c === '"') break;
      }
      continue;
    }

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Nested block comment
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/**
 * Pure parser extracting the Go module path from a `go.mod` file.
 */
export function parseGoModModulePath(goModText: string): string | null {
  for (const rawLine of goModText.split(/\r?\n/)) {
    const noComment = rawLine.replace(/\/\/.*$/, "").trim();
    if (noComment.length === 0) continue;
    const m = /^module\s+(?:"([^"\r\n]+)"|([^\s]+))/.exec(noComment);
    if (m !== null) {
      const mod = (m[1] ?? m[2] ?? "").trim();
      if (mod.length > 0) return mod;
    }
  }
  return null;
}

function splitTopLevelRustUseItems(inner: string): readonly string[] {
  const items: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch === "{") {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      const trimmed = cur.trim();
      if (trimmed.length > 0) items.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const last = cur.trim();
  if (last.length > 0) items.push(last);
  return items;
}

/**
 * Pure recursive expander for Rust `use` trees (including nested `{ ... }`, `self`, `as`, and `*`).
 */
export function expandRustUseTree(rawExpr: string): readonly string[] {
  const expr = rawExpr.replace(/\s+/g, " ").trim().replace(/^::/, "");
  if (expr.length === 0) return [];

  const openBrace = expr.indexOf("{");
  if (openBrace < 0) {
    const withoutAlias = expr.replace(/\s+as\s+[A-Za-z_][A-Za-z0-9_]*$/, "").trim();
    if (withoutAlias.endsWith("::*")) {
      const prefix = withoutAlias.slice(0, -3).trim();
      return prefix.length > 0 ? [prefix] : [];
    }
    return withoutAlias.length > 0 ? [withoutAlias] : [];
  }

  const closeBrace = expr.lastIndexOf("}");
  if (closeBrace <= openBrace) return [];

  const rawPrefix = expr.slice(0, openBrace).trim().replace(/::$/, "");
  const inner = expr.slice(openBrace + 1, closeBrace);
  const items = splitTopLevelRustUseItems(inner);
  const out: string[] = [];

  for (const item of items) {
    for (const expanded of expandRustUseTree(item)) {
      if (expanded === "self" || expanded === "*") {
        if (rawPrefix.length > 0) out.push(rawPrefix);
      } else if (rawPrefix.length > 0) {
        out.push(`${rawPrefix}::${expanded}`);
      } else {
        out.push(expanded);
      }
    }
  }

  return out;
}

function resolveSimpleStringLiteralExpr(
  rawExpr: string,
  constants: ReadonlyMap<string, string>,
): string | null {
  const expr = rawExpr.trim();
  if (expr.length === 0) return null;

  // Direct identifier referencing a known string constant binding
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expr)) {
    return constants.get(expr) ?? null;
  }

  // Simple concatenation of string literals / known string constants: `"in" + "fra"` or `pkg + ".clock"`
  const parts = expr.split("+");
  if (parts.length > 1) {
    const pieces: string[] = [];
    for (const part of parts) {
      const p = part.trim();
      const lit = /^(?:"([^"\r\n]*)"|'([^'\r\n]*)'|`([^`\r\n$]*)`)$/.exec(p);
      if (lit !== null) {
        pieces.push(lit[1] ?? lit[2] ?? lit[3] ?? "");
        continue;
      }
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p) && constants.has(p)) {
        pieces.push(constants.get(p) ?? "");
        continue;
      }
      return null;
    }
    const joined = pieces.join("").trim();
    return joined.length > 0 ? joined : null;
  }

  const directLit = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n$]+)`)$/.exec(expr);
  if (directLit !== null) {
    return (directLit[1] ?? directLit[2] ?? directLit[3] ?? "").trim();
  }
  return null;
}

function collectPythonStringConstants(cleanSource: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const assignRe =
    /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*str[ \t]*)?=[ \t]*([^\r\n;]+)$/gm;
  let m: RegExpExecArray | null = assignRe.exec(cleanSource);
  while (m !== null) {
    const name = m[1];
    const rhs = (m[2] ?? "").trim();
    if (name !== undefined && rhs.length > 0) {
      const resolved = resolveSimpleStringLiteralExpr(rhs, map);
      if (resolved !== null) {
        map.set(name, resolved);
      }
    }
    m = assignRe.exec(cleanSource);
  }
  return map;
}

function collectJsTsStringConstants(cleanSource: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const assignRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*string\s*)?=\s*([^;\r\n]+)/g;
  let m: RegExpExecArray | null = assignRe.exec(cleanSource);
  while (m !== null) {
    const name = m[1];
    const rhs = (m[2] ?? "").trim();
    if (name !== undefined && rhs.length > 0) {
      const resolved = resolveSimpleStringLiteralExpr(rhs, map);
      if (resolved !== null) {
        map.set(name, resolved);
      }
    }
    m = assignRe.exec(cleanSource);
  }
  return map;
}

/**
 * Resolve Python dynamic import `(name, package)` using `importlib.util.resolve_name` semantics:
 * - Absolute `name` (no leading `.`) returns `name` unchanged.
 * - Relative `name` with no static `package` literal (e.g. omitted or `__package__`) preserves
 *   the relative specifier so `resolvePythonImportCandidates` can resolve it against `fromRelPath`.
 * - Relative `name` with an explicit `package` pops `leadingDots - 1` package segments and rejects
 *   malformed packages or traversal beyond the top-level package (`leadingDots > pkgParts.length`).
 */
export function resolveDynamicPythonImport(
  rawMod: string,
  rawPkg: string,
): Result<string, string> {
  const modSpec = rawMod.trim();
  const pkgSpec = rawPkg.trim();
  if (modSpec.length === 0) {
    return Err("Empty module specifier");
  }
  if (!modSpec.startsWith(".")) {
    return Ok(modSpec);
  }
  if (pkgSpec.length === 0) {
    return Ok(modSpec);
  }
  const pkgParts = pkgSpec.split(".");
  if (pkgParts.some((part) => part.length === 0)) {
    return Err(`Invalid package specifier: ${pkgSpec}`);
  }
  let level = 0;
  while (level < modSpec.length && modSpec[level] === ".") {
    level += 1;
  }
  const suffix = modSpec.slice(level);
  if (suffix.endsWith(".") || suffix.includes("..")) {
    return Err(`Invalid relative module specifier: ${modSpec}`);
  }
  const keepCount = pkgParts.length - (level - 1);
  if (keepCount <= 0) {
    return Err(`Attempted relative import beyond top-level package: (${modSpec}, ${pkgSpec})`);
  }
  const base = pkgParts.slice(0, keepCount).join(".");
  return Ok(suffix.length > 0 ? `${base}.${suffix}` : base);
}

function extractPythonImportEdges(source: string): readonly ExtractedImportEdge[] {
  const clean = stripPythonComments(source).replace(/\\\r?\n/g, " ");
  const pyConstants = collectPythonStringConstants(clean);
  // Map specifier -> importedMember (false takes precedence over true if imported both ways)
  const seen = new Map<string, boolean>();
  const record = (spec: string, importedMember: boolean): void => {
    const trimmed = spec.trim();
    if (trimmed.length === 0 || trimmed === "__future__") return;
    const prev = seen.get(trimmed);
    if (prev === undefined) {
      seen.set(trimmed, importedMember);
    } else if (!importedMember) {
      seen.set(trimmed, false);
    }
  };

  // `from <module> import <items>` (supports single-line and parenthesized multi-line imports)
  const fromRe =
    /^[ \t]*from[ \t]+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)[ \t]+import[ \t]+(\([\s\S]*?\)|[^\r\n;]+)/gm;
  let m: RegExpExecArray | null = fromRe.exec(clean);
  while (m !== null) {
    const mod = (m[1] ?? "").trim();
    const rawItems = (m[2] ?? "").replace(/^\(|\)$/g, "");
    if (mod.length > 0 && mod !== "__future__") {
      const isDotOnly = /^\.+$/.test(mod);
      if (!isDotOnly) {
        record(mod, false);
      }
      for (const rawPart of rawItems.split(",")) {
        const part = rawPart.trim();
        if (part.length === 0 || part === "*") continue;
        const identMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        const ident = identMatch?.[1];
        if (ident !== undefined) {
          record(isDotOnly ? `${mod}${ident}` : `${mod}.${ident}`, !isDotOnly);
        }
      }
    }
    m = fromRe.exec(clean);
  }

  // `import a, b.c as d`
  const importRe = /^[ \t]*import[ \t]+([^\r\n;]+)/gm;
  m = importRe.exec(clean);
  while (m !== null) {
    const listStr = m[1] ?? "";
    for (const rawPart of listStr.split(",")) {
      const identMatch = /^\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(rawPart);
      if (identMatch?.[1]) {
        record(identMatch[1], false);
      }
    }
    m = importRe.exec(clean);
  }

  // Dynamic imports: `importlib.import_module("...")`, `import_module('...')`, and aliased imports
  const recordDynamicPythonImport = (rawMod: string, rawPkg: string): void => {
    const resolved = resolveDynamicPythonImport(rawMod, rawPkg);
    if (resolved.tag === "Ok") {
      record(resolved.value, false);
    }
  };

  const importModuleRe =
    /\bimport_module\s*\(\s*(?:name\s*=\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)')(?:\s*,\s*(?:package\s*=\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'))?/g;
  m = importModuleRe.exec(clean);
  while (m !== null) {
    recordDynamicPythonImport(m[1] ?? m[2] ?? "", m[3] ?? m[4] ?? "");
    m = importModuleRe.exec(clean);
  }

  // Constant-binding indirection: `mod = "infra"; importlib.import_module(mod)` / `import_module("in" + "fra")`
  const importModuleExprRe =
    /\bimport_module\s*\(\s*(?:name\s*=\s*)?([^,)\r\n]+)(?:\s*,\s*(?:package\s*=\s*)?([^,)\r\n]+))?/g;
  m = importModuleExprRe.exec(clean);
  while (m !== null) {
    const resolvedMod = resolveSimpleStringLiteralExpr(m[1] ?? "", pyConstants);
    const resolvedPkg = m[2] !== undefined ? (resolveSimpleStringLiteralExpr(m[2], pyConstants) ?? "") : "";
    if (resolvedMod !== null) {
      recordDynamicPythonImport(resolvedMod, resolvedPkg);
    }
    m = importModuleExprRe.exec(clean);
  }

  const importModuleAliasRe =
    /\bfrom[ \t]+importlib[ \t]+import[ \t]+(?:[^\r\n;]*,\s*)?import_module[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*)/g;
  const importModuleAliases = new Set<string>();
  m = importModuleAliasRe.exec(clean);
  while (m !== null) {
    const alias = m[1];
    if (alias !== undefined && alias !== "import_module") {
      importModuleAliases.add(alias);
    }
    m = importModuleAliasRe.exec(clean);
  }
  for (const alias of importModuleAliases) {
    const aliasCallRe = new RegExp(
      `\\b${alias}\\s*\\(\\s*(?:name\\s*=\\s*)?([^,)\\r\\n]+)(?:\\s*,\\s*(?:package\\s*=\\s*)?([^,)\\r\\n]+))?`,
      "g",
    );
    let am: RegExpExecArray | null = aliasCallRe.exec(clean);
    while (am !== null) {
      const resolvedMod = resolveSimpleStringLiteralExpr(am[1] ?? "", pyConstants);
      const resolvedPkg =
        am[2] !== undefined ? (resolveSimpleStringLiteralExpr(am[2], pyConstants) ?? "") : "";
      if (resolvedMod !== null) {
        recordDynamicPythonImport(resolvedMod, resolvedPkg);
      }
      am = aliasCallRe.exec(clean);
    }
  }

  // Dynamic builtin `__import__("...")` / `__import__('...')` / `__import__(mod)`
  const dunderImportRe = /\b__import__\s*\(\s*(?:name\s*=\s*)?([^,)\r\n]+)/g;
  m = dunderImportRe.exec(clean);
  while (m !== null) {
    const resolvedMod = resolveSimpleStringLiteralExpr(m[1] ?? "", pyConstants);
    if (resolvedMod !== null && resolvedMod.length > 0) {
      record(resolvedMod, false);
    }
    m = dunderImportRe.exec(clean);
  }

  const out: ExtractedImportEdge[] = [];
  for (const [specifier, importedMember] of seen.entries()) {
    out.push(importedMember ? { specifier, typeOnly: false, importedMember: true } : { specifier, typeOnly: false });
  }
  return out;
}

function extractGoImportEdges(source: string): readonly ExtractedImportEdge[] {
  const clean = stripJsTsComments(source);
  const seen = new Set<string>();
  const record = (spec: string): void => {
    const trimmed = spec.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  };

  // Grouped imports: `import ( "a/b" \n alias "c/d" )`
  const groupRe = /\bimport\s*\(([\s\S]*?)\)/g;
  let m: RegExpExecArray | null = groupRe.exec(clean);
  while (m !== null) {
    const body = m[1] ?? "";
    const pathRe = /["`]([^"`\r\n]+)["`]/g;
    let pm: RegExpExecArray | null = pathRe.exec(body);
    while (pm !== null) {
      if (pm[1]) record(pm[1]);
      pm = pathRe.exec(body);
    }
    m = groupRe.exec(clean);
  }

  // Single imports: `import "a/b"` or `import alias "a/b"`
  const singleRe = /\bimport\s+(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?["`]([^"`\r\n]+)["`]/g;
  m = singleRe.exec(clean);
  while (m !== null) {
    if (m[1]) record(m[1]);
    m = singleRe.exec(clean);
  }

  return [...seen].map((specifier) => ({ specifier, typeOnly: false }));
}

function extractRustImportEdges(source: string): readonly ExtractedImportEdge[] {
  const clean = stripRustComments(source);
  const seen = new Set<string>();
  const record = (spec: string): void => {
    const trimmed = spec.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  };

  // `use crate::...;`, `pub use super::...;`
  const useRe = /\b(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/g;
  let m: RegExpExecArray | null = useRe.exec(clean);
  while (m !== null) {
    const expr = m[1] ?? "";
    for (const expanded of expandRustUseTree(expr)) {
      record(expanded);
    }
    m = useRe.exec(clean);
  }

  // External child module declarations: `mod foo;` (not inline `mod tests { ... }`)
  const modRe = /\b(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
  m = modRe.exec(clean);
  while (m !== null) {
    if (m[1]) record(`mod::${m[1]}`);
    m = modRe.exec(clean);
  }

  return [...seen].map((specifier) => ({ specifier, typeOnly: false }));
}

export function extractImportEdges(
  source: string,
  filePath?: string,
): readonly ExtractedImportEdge[] {
  const lang = detectSourceLanguage(filePath);
  if (lang === "python") {
    return extractPythonImportEdges(source);
  }
  if (lang === "go") {
    return extractGoImportEdges(source);
  }
  if (lang === "rust") {
    return extractRustImportEdges(source);
  }

  const clean = stripJsTsComments(source);
  const jsConstants = collectJsTsStringConstants(clean);
  const seen = new Map<string, boolean>();
  const record = (spec: string, typeOnly: boolean): void => {
    const trimmed = spec.trim();
    if (trimmed.length === 0) return;
    const prev = seen.get(trimmed);
    // If imported both as value and as type, treat as value (typeOnly = false)
    if (prev === undefined) {
      seen.set(trimmed, typeOnly);
    } else if (!typeOnly) {
      seen.set(trimmed, false);
    }
  };

  const esmRe =
    /\b(import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"'\r\n]+)["']/g;
  let m: RegExpExecArray | null = esmRe.exec(clean);
  while (m !== null) {
    const typeOnly = m[2] !== undefined && m[2].trim() === "type";
    record(m[3] ?? "", typeOnly);
    m = esmRe.exec(clean);
  }

  const reqRe = /(?<![.\w$])require\s*\(\s*([^)\r\n]+)\s*\)/g;
  m = reqRe.exec(clean);
  while (m !== null) {
    const resolved = resolveSimpleStringLiteralExpr(m[1] ?? "", jsConstants);
    if (resolved !== null) {
      record(resolved, false);
    }
    m = reqRe.exec(clean);
  }

  // Dynamic JS/TS `import("...")` / `import('...')` / `import(constVar)` (comments already stripped)
  const dynImportRe = /(?<![.\w$])import\s*\(\s*([^,)\r\n]+)\s*(?:,|\))/g;
  m = dynImportRe.exec(clean);
  while (m !== null) {
    const resolved = resolveSimpleStringLiteralExpr(m[1] ?? "", jsConstants);
    if (resolved !== null) {
      record(resolved, false);
    }
    m = dynImportRe.exec(clean);
  }

  const out: ExtractedImportEdge[] = [];
  for (const [specifier, typeOnly] of seen.entries()) {
    out.push({ specifier, typeOnly });
  }
  return out;
}

function findRustCrateRoot(fromRelPath: string): string {
  const norm = normalizePosixRelPath(fromRelPath);
  const nestedSrc = norm.lastIndexOf("/src/");
  if (nestedSrc >= 0) {
    return norm.slice(0, nestedSrc + 4);
  }
  if (norm.startsWith("src/")) {
    return "src";
  }
  return "";
}

function resolveRustImportCandidates(fromRelPath: string, specifier: string): readonly string[] {
  const normFrom = normalizePosixRelPath(fromRelPath);
  const fromDir = posix.dirname(normFrom);
  const baseName = posix.basename(normFrom);
  const isDirModuleFile = baseName === "mod.rs" || baseName === "lib.rs" || baseName === "main.rs";
  const stem = baseName.endsWith(".rs") ? baseName.slice(0, -3) : baseName;

  const pushWithParent = (rawPath: string, out: string[]): void => {
    const norm = normalizePosixRelPath(posix.normalize(rawPath));
    if (norm.length === 0 || norm === "." || norm.startsWith("..")) return;
    if (!out.includes(norm)) out.push(norm);
    const parent = normalizePosixRelPath(posix.dirname(norm));
    if (parent.length > 0 && parent !== "." && !parent.startsWith("..") && !out.includes(parent)) {
      // Include parent module when last segment is a symbol inside a module (e.g. `crate::infra::DbClient` -> `src/infra`)
      const lastSeg = posix.basename(norm);
      if (/^[A-Z]/.test(lastSeg)) {
        out.push(parent);
      }
    }
  };

  const out: string[] = [];

  if (specifier.startsWith("mod::")) {
    const childName = specifier.slice(5);
    const baseDir = isDirModuleFile ? fromDir : posix.join(fromDir, stem);
    pushWithParent(baseDir === "." ? childName : posix.join(baseDir, childName), out);
    return out;
  }

  if (specifier.startsWith("crate::")) {
    const parts = specifier
      .slice(7)
      .split("::")
      .filter((p) => p.length > 0);
    if (parts.length === 0) return [];
    const crateRoot = findRustCrateRoot(normFrom);
    const joined = crateRoot.length > 0 ? posix.join(crateRoot, ...parts) : posix.join(...parts);
    pushWithParent(joined, out);
    return out;
  }

  if (specifier.startsWith("super::")) {
    const parts = specifier.split("::").filter((p) => p.length > 0);
    let superCount = 0;
    while (superCount < parts.length && parts[superCount] === "super") {
      superCount += 1;
    }
    const rest = parts.slice(superCount);
    if (rest.length === 0) return [];
    const upLevels = isDirModuleFile ? superCount : Math.max(0, superCount - 1);
    let baseDir = fromDir === "." ? "" : fromDir;
    for (let u = 0; u < upLevels; u += 1) {
      baseDir = baseDir.length === 0 ? ".." : posix.join(baseDir, "..");
    }
    const joined = baseDir.length > 0 ? posix.join(baseDir, ...rest) : posix.join(...rest);
    pushWithParent(joined, out);
    return out;
  }

  if (specifier.startsWith("self::")) {
    const parts = specifier
      .slice(6)
      .split("::")
      .filter((p) => p.length > 0);
    if (parts.length === 0) return [];
    const baseDir = isDirModuleFile ? fromDir : posix.join(fromDir, stem);
    pushWithParent(baseDir === "." ? posix.join(...parts) : posix.join(baseDir, ...parts), out);
    return out;
  }

  return out;
}

function resolvePythonImportCandidates(
  fromRelPath: string,
  specifier: string,
  context?: ArchPreGateContext,
): readonly string[] {
  const normFrom = normalizePosixRelPath(fromRelPath);
  const fromDir = posix.dirname(normFrom);

  // Relative Python import: `.foo`, `..infra.db`, `...pkg.mod`
  if (specifier.startsWith(".")) {
    let dots = 0;
    while (dots < specifier.length && specifier[dots] === ".") {
      dots += 1;
    }
    const rest = specifier.slice(dots);
    const restPath = rest.length > 0 ? rest.replaceAll(".", "/") : "";
    let baseDir = fromDir === "." ? "" : fromDir;
    for (let up = 1; up < dots; up += 1) {
      baseDir = baseDir.length === 0 ? ".." : posix.join(baseDir, "..");
    }
    const combined =
      restPath.length > 0
        ? baseDir.length > 0
          ? posix.join(baseDir, restPath)
          : restPath
        : baseDir;
    const norm = normalizePosixRelPath(posix.normalize(combined));
    if (norm.length === 0 || norm === "." || norm.startsWith("..")) return [];
    return [norm];
  }

  // Absolute dotted Python import: `pkg.infra.db` -> `pkg/infra/db`
  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(specifier)) {
    const slashPath = normalizePosixRelPath(specifier.replaceAll(".", "/"));
    if (slashPath.length === 0) return [];
    const out: string[] = [slashPath];

    // Support `src/` layout: e.g. `src/myapp/domain/entity.py` importing `myapp.infra.db` or `infra.db`
    const firstSeg = slashPath.split("/")[0] ?? "";
    const segIdx = normFrom.indexOf(`/${firstSeg}/`);
    if (segIdx > 0) {
      const prefix = normFrom.slice(0, segIdx);
      const prefixed = normalizePosixRelPath(`${prefix}/${slashPath}`);
      if (!out.includes(prefixed)) out.push(prefixed);
    } else if (normFrom.startsWith("src/") && !slashPath.startsWith("src/")) {
      if (
        slashPath.includes("/") ||
        context?.fileExists?.(`src/${slashPath}/__init__.py`) === true ||
        context?.fileExists?.(`src/${slashPath}.py`) === true
      ) {
        out.push(`src/${slashPath}`);
      }
    }
    return out;
  }

  return [];
}

function resolveGoImportCandidates(
  fromRelPath: string,
  specifier: string,
  context?: ArchPreGateContext,
): readonly string[] {
  const goModulePath = context?.goModulePath?.trim();
  if (goModulePath !== undefined && goModulePath.length > 0) {
    if (specifier.startsWith(`${goModulePath}/`)) {
      const rel = normalizePosixRelPath(specifier.slice(goModulePath.length + 1));
      return rel.length > 0 && !rel.startsWith("..") ? [rel] : [];
    }
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const fromDir = posix.dirname(normalizePosixRelPath(fromRelPath));
    const joined = normalizePosixRelPath(
      posix.normalize(fromDir === "." ? specifier : posix.join(fromDir, specifier)),
    );
    return joined.length > 0 && !joined.startsWith("..") ? [joined] : [];
  }
  return [];
}

export function resolveImportCandidatePaths(
  fromRelPath: string,
  specifier: string,
  context?: ArchPreGateContext,
): readonly string[] {
  const lang = detectSourceLanguage(fromRelPath);
  if (lang === "python") {
    return resolvePythonImportCandidates(fromRelPath, specifier, context);
  }
  if (lang === "go") {
    return resolveGoImportCandidates(fromRelPath, specifier, context);
  }
  if (lang === "rust") {
    return resolveRustImportCandidates(fromRelPath, specifier);
  }
  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {
    const from = normalizePosixRelPath(fromRelPath);
    const joined = normalizePosixRelPath(posix.join(posix.dirname(from), specifier));
    if (joined.length === 0 || joined.startsWith("..")) return [];

    // Ask TypeScript for one target, using the same staged files as the transaction.
    if (context?.fileExists) {
      const { resolvedModule } = ts.resolveModuleName(
        specifier,
        from,
        { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true },
        { fileExists: context.fileExists, readFile: () => undefined },
      );
      if (resolvedModule) return [normalizePosixRelPath(resolvedModule.resolvedFileName)];
    }
    return [joined];
  }
  return [];
}

export function resolveImportToRelPath(
  fromRelPath: string,
  specifier: string,
  context?: ArchPreGateContext,
): string | null {
  const candidates = resolveImportCandidatePaths(fromRelPath, specifier, context);
  return candidates[0] ?? null;
}

export function findModuleForPath(
  relPath: string,
  modules: readonly ParsedArchModule[],
): ParsedArchModule | null {
  const norm = normalizePosixRelPath(relPath);
  for (const mod of modules) {
    if (mod.globs.length > 0 && mod.globs.some((g) => matchesGlobPattern(norm, g, ""))) {
      return mod;
    }
    if (mod.root.length > 0 && (norm === mod.root || norm.startsWith(`${mod.root}/`))) {
      return mod;
    }
  }
  return null;
}

function findLayerForPath(
  relPath: string,
  layers: readonly ParsedArchLayerGroup[],
): { readonly group: ParsedArchLayerGroup; readonly rank: ParsedArchLayerRank } | null {
  const norm = normalizePosixRelPath(relPath);
  for (const group of layers) {
    if (group.part.length > 0 && norm !== group.part && !norm.startsWith(`${group.part}/`)) {
      continue;
    }
    for (const rank of group.ranks) {
      if (rank.paths.some((p) => matchesGlobPattern(norm, p, group.part))) {
        return { group, rank };
      }
    }
  }
  return null;
}

function matchesSelector(
  relPath: string,
  selector: string,
  rules: ParsedArchRules,
): boolean {
  const sel = selector.trim();
  if (sel.length === 0) return false;
  if (sel === "*") return true;

  const hashIdx = sel.indexOf("#");
  if (hashIdx >= 0) {
    const modSel = sel.slice(0, hashIdx).trim();
    const layerSel = sel.slice(hashIdx + 1).trim();
    const layerInfo = findLayerForPath(relPath, rules.layers);
    if (layerInfo === null || layerInfo.rank.id !== layerSel) return false;
    if (modSel === "" || modSel === "*") return true;
    const modInfo = findModuleForPath(relPath, rules.modules);
    return modInfo?.id === modSel;
  }

  // Exact module id match
  const modInfo = findModuleForPath(relPath, rules.modules);
  if (modInfo !== null && modInfo.id === sel) return true;

  // Glob / path prefix match
  if (sel.includes("/") || sel.includes("*")) {
    return matchesGlobPattern(relPath, sel, "");
  }

  // Layer id match fallback
  const layerInfo = findLayerForPath(relPath, rules.layers);
  return layerInfo?.rank.id === sel;
}

export function formatDeepImportRecipe(
  entrypoint: string,
  moduleId: string,
  internalPath: string,
): string {
  return `Import from public entrypoint '${entrypoint}' of module '${moduleId}' instead of '${internalPath}'. If the symbol is not yet exported there, re-export it from '${entrypoint}' first.`;
}

function stripJsTsExt(relPath: string): string {
  return relPath.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "");
}

function matchesPublicEntrypoint(
  resolvedTarget: string,
  entrypoint: string,
  lang: SourceLanguage,
): boolean {
  const normTarget = normalizePosixRelPath(resolvedTarget);
  const normEntry = normalizePosixRelPath(entrypoint);
  if (normTarget === normEntry) return true;
  if (normEntry.includes("*") && matchesGlobPattern(normTarget, normEntry, "")) return true;

  if (lang === "js_ts") {
    if (stripJsTsExt(normTarget) === stripJsTsExt(normEntry)) return true;
    if (/\/index\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(normEntry)) {
      const entryDir = normalizePosixRelPath(posix.dirname(normEntry));
      if (normTarget === entryDir) return true;
    }
    return false;
  }

  if (lang === "python") {
    if (/\/__init__\.pyi?$/i.test(normEntry)) {
      const pkgDir = normalizePosixRelPath(posix.dirname(normEntry));
      if (normTarget === pkgDir) return true;
    }
    if (/\.pyi?$/i.test(normEntry)) {
      const stem = normEntry.replace(/\.pyi?$/i, "");
      if (normTarget === stem) return true;
    }
    return false;
  }

  if (lang === "go") {
    if (normEntry.endsWith(".go")) {
      const pkgDir = normalizePosixRelPath(posix.dirname(normEntry));
      if (normTarget === pkgDir) return true;
    }
    return false;
  }

  if (lang === "rust") {
    if (/\/(?:mod|lib)\.rs$/i.test(normEntry)) {
      const modDir = normalizePosixRelPath(posix.dirname(normEntry));
      if (normTarget === modDir) return true;
    }
    if (normEntry.endsWith(".rs")) {
      const stem = normEntry.slice(0, -3);
      if (normTarget === stem) return true;
    }
    return false;
  }

  return false;
}

function isPythonImportedMemberSubmodule(
  resolvedTarget: string,
  pubRule: ParsedArchPublicExportRule,
  context?: ArchPreGateContext,
): boolean {
  if (
    pubRule.internalPaths.some((p) => matchesGlobPattern(resolvedTarget, p, ""))
  ) {
    return true;
  }
  const base = posix.basename(resolvedTarget);
  if (base === "internal") {
    return true;
  }
  const checkExists = context?.fileExists;
  if (checkExists !== undefined) {
    if (
      checkExists(`${resolvedTarget}.py`) ||
      checkExists(`${resolvedTarget}.pyi`) ||
      checkExists(`${resolvedTarget}/__init__.py`)
    ) {
      return true;
    }
  }
  return false;
}

function isRustSymbolReexportFromEntrypoint(
  resolvedTarget: string,
  pubRule: ParsedArchPublicExportRule,
  context?: ArchPreGateContext,
): boolean {
  const parentDir = normalizePosixRelPath(posix.dirname(resolvedTarget));
  if (parentDir.length === 0 || parentDir === ".") {
    return false;
  }
  const parentIsEntrypoint = pubRule.entrypoints.some((ep) =>
    matchesPublicEntrypoint(parentDir, ep, "rust"),
  );
  if (!parentIsEntrypoint) {
    return false;
  }
  if (pubRule.internalPaths.some((p) => matchesGlobPattern(resolvedTarget, p, ""))) {
    return false;
  }
  const base = posix.basename(resolvedTarget);
  if (base === "internal") {
    return false;
  }
  const checkExists = context?.fileExists;
  if (checkExists !== undefined) {
    if (checkExists(`${resolvedTarget}.rs`) || checkExists(`${resolvedTarget}/mod.rs`)) {
      return false;
    }
  }
  return true;
}

export interface DetectedDynamicLoader {
  readonly kind:
    | "non_literal_require"
    | "non_literal_import"
    | "create_require"
    | "global_require"
    | "non_literal_import_module"
    | "non_literal_dunder_import"
    | "spec_from_file_location";
  readonly label: string;
}

interface ScannedJsToken {
  readonly kind: ts.SyntaxKind;
  readonly text: string;
}

function scanJsTsTokens(source: string): readonly ScannedJsToken[] {
  const scanner = ts.createScanner(ts.ScriptTarget.ESNext, true, ts.LanguageVariant.JSX, source);
  const tokens: ScannedJsToken[] = [];
  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    tokens.push({ kind, text: scanner.getTokenText() });
    kind = scanner.scan();
  }
  return tokens;
}

function findClosingTokenIndex(
  tokens: readonly ScannedJsToken[],
  openIdx: number,
  openKind: ts.SyntaxKind,
  closeKind: ts.SyntaxKind,
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const k = tokens[i]?.kind;
    if (k === openKind) depth += 1;
    else if (k === closeKind) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractFirstCallArgTokens(
  tokens: readonly ScannedJsToken[],
  openParenIdx: number,
): readonly ScannedJsToken[] {
  const out: ScannedJsToken[] = [];
  let depth = 0;
  for (let i = openParenIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (
      tok.kind === ts.SyntaxKind.OpenParenToken ||
      tok.kind === ts.SyntaxKind.OpenBracketToken ||
      tok.kind === ts.SyntaxKind.OpenBraceToken
    ) {
      depth += 1;
      out.push(tok);
      continue;
    }
    if (
      tok.kind === ts.SyntaxKind.CloseParenToken ||
      tok.kind === ts.SyntaxKind.CloseBracketToken ||
      tok.kind === ts.SyntaxKind.CloseBraceToken
    ) {
      if (depth === 0 && tok.kind === ts.SyntaxKind.CloseParenToken) {
        break;
      }
      depth = Math.max(0, depth - 1);
      out.push(tok);
      continue;
    }
    if (depth === 0 && tok.kind === ts.SyntaxKind.CommaToken) {
      break;
    }
    out.push(tok);
  }
  return out;
}

function isPureJsStringLiteralArg(argTokens: readonly ScannedJsToken[]): boolean {
  if (argTokens.length !== 1) return false;
  const k = argTokens[0]?.kind;
  return k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral;
}

function unquoteJsToken(text: string): string {
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith("`") && text.endsWith("`"))
  ) {
    return text.slice(1, -1);
  }
  return text;
}

function isJsIdentOrKeyword(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.Identifier ||
    (kind >= ts.SyntaxKind.FirstKeyword && kind <= ts.SyntaxKind.LastKeyword)
  );
}

function detectJsTsNonLiteralDynamicLoaders(source: string): readonly DetectedDynamicLoader[] {
  const tokens = scanJsTsTokens(source);
  const found: DetectedDynamicLoader[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = tokens[i + 1];

    // 1. `globalThis["require"]`, `globalThis.require`, `global["require"]`, `window["require"]`
    if (
      isJsIdentOrKeyword(tok.kind) &&
      (tok.text === "globalThis" || tok.text === "global" || tok.text === "window")
    ) {
      if (
        (next?.kind === ts.SyntaxKind.DotToken || next?.kind === ts.SyntaxKind.QuestionDotToken) &&
        tokens[i + 2]?.text === "require"
      ) {
        found.push({ kind: "global_require", label: `${tok.text}.require` });
        continue;
      }
      if (next?.kind === ts.SyntaxKind.OpenBracketToken) {
        const closeIdx = findClosingTokenIndex(
          tokens,
          i + 1,
          ts.SyntaxKind.OpenBracketToken,
          ts.SyntaxKind.CloseBracketToken,
        );
        if (closeIdx > i + 1) {
          const inner = tokens.slice(i + 2, closeIdx);
          const joinedStrings = inner
            .filter(
              (t) =>
                t.kind === ts.SyntaxKind.StringLiteral ||
                t.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral,
            )
            .map((t) => unquoteJsToken(t.text))
            .join("");
          if (joinedStrings === "require") {
            found.push({ kind: "global_require", label: `${tok.text}["require"]` });
            continue;
          }
        }
      }
    }

    // 2. `createRequire(...)` or `module.createRequire(...)`
    if (
      isJsIdentOrKeyword(tok.kind) &&
      tok.text === "createRequire" &&
      next?.kind === ts.SyntaxKind.OpenParenToken
    ) {
      found.push({ kind: "create_require", label: "createRequire(...)" });
      continue;
    }

    const isPropertyAccess =
      prev?.kind === ts.SyntaxKind.DotToken || prev?.kind === ts.SyntaxKind.QuestionDotToken;

    // 3. `require(<non-literal>)`
    if (
      !isPropertyAccess &&
      isJsIdentOrKeyword(tok.kind) &&
      tok.text === "require" &&
      next?.kind === ts.SyntaxKind.OpenParenToken
    ) {
      const argTokens = extractFirstCallArgTokens(tokens, i + 1);
      if (argTokens.length > 0 && !isPureJsStringLiteralArg(argTokens)) {
        found.push({ kind: "non_literal_require", label: "require(<non-literal>)" });
      }
      continue;
    }

    // 4. `import(<non-literal>)`
    if (
      !isPropertyAccess &&
      tok.kind === ts.SyntaxKind.ImportKeyword &&
      next?.kind === ts.SyntaxKind.OpenParenToken
    ) {
      const argTokens = extractFirstCallArgTokens(tokens, i + 1);
      if (argTokens.length > 0 && !isPureJsStringLiteralArg(argTokens)) {
        found.push({ kind: "non_literal_import", label: "import(<non-literal>)" });
      }
    }
  }

  return found;
}

function collectPythonQuotedSpans(cleanSource: string): readonly { readonly start: number; readonly end: number }[] {
  const spans: { readonly start: number; readonly end: number }[] = [];
  let i = 0;
  const len = cleanSource.length;
  while (i < len) {
    const ch = cleanSource[i] ?? "";
    if (ch === "'" || ch === '"') {
      const q = ch;
      const start = i;
      i += 1;
      while (i < len) {
        const c = cleanSource[i] ?? "";
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q || c === "\n") break;
      }
      spans.push({ start, end: i });
      continue;
    }
    i += 1;
  }
  return spans;
}

function isOffsetInsideSpans(
  offset: number,
  spans: readonly { readonly start: number; readonly end: number }[],
): boolean {
  for (const s of spans) {
    if (offset >= s.start && offset < s.end) return true;
    if (s.start > offset) break;
  }
  return false;
}

function extractPythonFirstCallArg(cleanSource: string, openParenIdx: number): string {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let out = "";
  for (let i = openParenIdx + 1; i < cleanSource.length; i += 1) {
    const ch = cleanSource[i] ?? "";
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < cleanSource.length) {
        out += cleanSource[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      out += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0 && ch === ")") break;
      depth = Math.max(0, depth - 1);
      out += ch;
      continue;
    }
    if (depth === 0 && ch === ",") {
      break;
    }
    out += ch;
  }
  return out.trim();
}

const PURE_PY_STRING_LITERAL_RE = /^(?:[rRuUbB]?"[^"\r\n]*"|[rRuUbB]?'[^'\r\n]*')$/;

function detectPythonNonLiteralDynamicLoaders(source: string): readonly DetectedDynamicLoader[] {
  const clean = stripPythonComments(source);
  const stringSpans = collectPythonQuotedSpans(clean);
  const found: DetectedDynamicLoader[] = [];

  // Collect aliases for `from importlib import import_module as <alias>`
  const importModuleNames = new Set<string>(["import_module"]);
  const aliasRe =
    /\bfrom[ \t]+importlib[ \t]+import[ \t]+(?:[^\r\n;]*,\s*)?import_module[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null = aliasRe.exec(clean);
  while (m !== null) {
    if (!isOffsetInsideSpans(m.index, stringSpans) && m[1] !== undefined) {
      importModuleNames.add(m[1]);
    }
    m = aliasRe.exec(clean);
  }

  // 1. `importlib.util.spec_from_file_location(...)` / `spec_from_file_location(...)`
  const specRe = /\bspec_from_file_location\s*\(/g;
  m = specRe.exec(clean);
  while (m !== null) {
    if (!isOffsetInsideSpans(m.index, stringSpans)) {
      found.push({
        kind: "spec_from_file_location",
        label: "importlib.util.spec_from_file_location(...)",
      });
    }
    m = specRe.exec(clean);
  }

  // 2. `importlib.import_module(<non-literal>)` / `import_module(<non-literal>)` / `<alias>(<non-literal>)`
  for (const fnName of importModuleNames) {
    const callRe = new RegExp(`\\b${fnName}\\s*\\(`, "g");
    let cm: RegExpExecArray | null = callRe.exec(clean);
    while (cm !== null) {
      if (!isOffsetInsideSpans(cm.index, stringSpans)) {
        const openIdx = cm.index + cm[0].length - 1;
        const firstArg = extractPythonFirstCallArg(clean, openIdx).replace(/^name\s*=\s*/, "").trim();
        if (firstArg.length > 0 && !PURE_PY_STRING_LITERAL_RE.test(firstArg)) {
          found.push({
            kind: "non_literal_import_module",
            label: "importlib.import_module(<non-literal>)",
          });
        }
      }
      cm = callRe.exec(clean);
    }
  }

  // 3. `__import__(<non-literal>)`
  const dunderRe = /\b__import__\s*\(/g;
  m = dunderRe.exec(clean);
  while (m !== null) {
    if (!isOffsetInsideSpans(m.index, stringSpans)) {
      const openIdx = m.index + m[0].length - 1;
      const firstArg = extractPythonFirstCallArg(clean, openIdx).replace(/^name\s*=\s*/, "").trim();
      if (firstArg.length > 0 && !PURE_PY_STRING_LITERAL_RE.test(firstArg)) {
        found.push({
          kind: "non_literal_dunder_import",
          label: "__import__(<non-literal>)",
        });
      }
    }
    m = dunderRe.exec(clean);
  }

  return found;
}

/**
 * Pure detector for obfuscated / non-literal dynamic module loaders in JS/TS and Python.
 */
export function detectNonLiteralDynamicLoaders(
  source: string,
  filePath?: string,
): readonly DetectedDynamicLoader[] {
  const lang = detectSourceLanguage(filePath);
  if (lang === "js_ts") {
    return detectJsTsNonLiteralDynamicLoaders(source);
  }
  if (lang === "python") {
    return detectPythonNonLiteralDynamicLoaders(source);
  }
  return [];
}

function probePathForModule(mod: ParsedArchModule): string {
  if (mod.root.length > 0) {
    const candidate = `${mod.root}/__probe__`;
    if (mod.globs.length === 0 || mod.globs.some((g) => matchesGlobPattern(candidate, g, ""))) {
      return candidate;
    }
  }
  const firstGlob = mod.globs[0];
  if (firstGlob !== undefined && firstGlob.length > 0) {
    const norm = normalizePosixRelPath(firstGlob)
      .replace(/\/\*\*$/, "/__probe__")
      .replace(/\*\*/g, "__probe__")
      .replace(/\*/g, "__probe__");
    if (norm.length > 0) return norm;
  }
  return mod.root.length > 0 ? mod.root : mod.id;
}

export function isModuleEdgePermitted(
  fromMod: ParsedArchModule,
  toMod: ParsedArchModule,
  rules: ParsedArchRules,
): boolean {
  if (fromMod.id === toMod.id) return true;
  const fromProbe = probePathForModule(fromMod);
  const toProbe = probePathForModule(toMod);

  for (const rule of rules.forbid) {
    const fwd =
      rule.from.some((sel) => matchesSelector(fromProbe, sel, rules)) &&
      rule.to.some((sel) => matchesSelector(toProbe, sel, rules));
    const rev =
      rule.bidirectional &&
      rule.to.some((sel) => matchesSelector(fromProbe, sel, rules)) &&
      rule.from.some((sel) => matchesSelector(toProbe, sel, rules));
    if (fwd || rev) return false;
  }

  if (rules.defaultPolicy === "closed") {
    return rules.allow.some(
      (rule) =>
        rule.from.some((sel) => matchesSelector(fromProbe, sel, rules)) &&
        rule.to.some((sel) => matchesSelector(toProbe, sel, rules)),
    );
  }

  return true;
}

function isFileInRestrictedArchModule(
  fromFile: string,
  fromIsTest: boolean,
  rules: ParsedArchRules,
): boolean {
  if (fromIsTest) return false;

  const hasForbid = rules.forbid.some(
    (r) =>
      r.from.some((sel) => matchesSelector(fromFile, sel, rules)) ||
      (r.bidirectional && r.to.some((sel) => matchesSelector(fromFile, sel, rules))),
  );
  if (hasForbid) return true;

  const fromLayer = findLayerForPath(fromFile, rules.layers);
  if (fromLayer !== null) {
    const isCompRoot = fromLayer.group.compositionRoots.some((cr) =>
      matchesGlobPattern(fromFile, cr, ""),
    );
    if (!isCompRoot) return true;
  }

  if (rules.defaultPolicy === "closed" && findModuleForPath(fromFile, rules.modules) !== null) {
    return true;
  }

  return false;
}

/**
 * Derive 1 concise, 100% general architectural context line from parsed `.wingbox/config.yaml`
 * rules showing allowed dependencies for `<from>` and composition layers allowed to import `<to>`.
 */
function formatArchContextLine(
  fromFile: string,
  toTarget: string,
  rules: ParsedArchRules,
): string {
  const fromMod = findModuleForPath(fromFile, rules.modules);
  const toMod = toTarget.length > 0 ? findModuleForPath(toTarget, rules.modules) : null;
  const parts: string[] = [];

  if (fromMod !== null) {
    const allowedTargets = rules.modules
      .filter((m) => m.id !== fromMod.id && isModuleEdgePermitted(fromMod, m, rules))
      .map((m) => m.id);
    const targetSummary =
      allowedTargets.length > 0 ? allowedTargets.join(", ") : "none (leaf module)";
    parts.push(`Allowed dependencies for '${fromMod.id}': ${targetSummary}`);
  }

  if (toMod !== null) {
    const allCallers = rules.modules.filter(
      (m) => m.id !== toMod.id && m.id !== fromMod?.id && isModuleEdgePermitted(m, toMod, rules),
    );
    const sharedCallers =
      fromMod !== null
        ? allCallers.filter((m) => isModuleEdgePermitted(m, fromMod, rules))
        : allCallers;
    const chosenCallers = (sharedCallers.length > 0 ? sharedCallers : allCallers).map((m) => m.id);
    if (chosenCallers.length > 0) {
      parts.push(`Composition layers allowed to import '${toMod.id}': ${chosenCallers.join(", ")}`);
    }
  } else if (fromMod === null) {
    const fromLayer = findLayerForPath(fromFile, rules.layers);
    if (fromLayer !== null) {
      const allowedRanks = fromLayer.group.ranks
        .filter((r) => r.rank <= fromLayer.rank.rank && r.id !== fromLayer.rank.id)
        .map((r) => r.id);
      const summary = allowedRanks.length > 0 ? allowedRanks.join(", ") : "none (lowest layer)";
      parts.push(`Allowed lower layers for '${fromLayer.rank.id}': ${summary}`);
      if (fromLayer.group.compositionRoots.length > 0) {
        parts.push(`Composition roots: ${fromLayer.group.compositionRoots.join(", ")}`);
      }
    }
  }

  return parts.length > 0 ? `${parts.join("; ")}.` : "";
}

const GENERAL_ARCH_REMEDIATION =
  "Do not bypass architectural boundaries with dynamic imports; use standard-library primitives, a safe local default/fallback, or inject a port/interface from an allowed caller.";

/**
 * Pure evaluator checking ONLY newly added imports & dynamic loaders in `proposedContent`
 * (vs `previousContent`) against parsed `.wingbox/config.yaml` rules (`forbid`, `layers`/`order`,
 * `default_policy: closed` + `allow`, and `public_exports`).
 */
export function evaluateArchPreGate(
  relPath: string,
  previousContent: string | null,
  proposedContent: string,
  rules: ParsedArchRules,
  context?: ArchPreGateContext,
): PreToolGateDecision {
  return archDecision(firstArchViolation(relPath, previousContent, proposedContent, rules, context), rules);
}

function firstArchViolation(
  relPath: string,
  previousContent: string | null,
  proposedContent: string,
  rules: ParsedArchRules,
  context?: ArchPreGateContext,
): PreArchViolation | undefined {
  const fromFile = normalizePosixRelPath(relPath);
  const hasClosedPolicy = rules.defaultPolicy === "closed" && rules.modules.length > 0;
  if (
    rules.forbid.length === 0 &&
    rules.layers.length === 0 &&
    rules.publicExports.length === 0 &&
    !hasClosedPolicy
  ) {
    return undefined;
  }

  const lang = detectSourceLanguage(fromFile);
  const fromIsTest =
    isTestFilePath(fromFile) ||
    rules.testGlobs.some((glob) => matchesGlobPattern(fromFile, glob, ""));
  const fromLayer = findLayerForPath(fromFile, rules.layers);
  const fromModule = findModuleForPath(fromFile, rules.modules);
  const publicExportByModule = new Map<string, ParsedArchPublicExportRule>();
  for (const pub of rules.publicExports) {
    publicExportByModule.set(pub.module, pub);
  }

  const prevSpecs = new Set<string>(
    previousContent !== null
      ? extractImportEdges(previousContent, fromFile).map((e) => e.specifier)
      : [],
  );
  const proposedEdges = extractImportEdges(proposedContent, fromFile);
  const addedEdges = proposedEdges.filter((e) => !prevSpecs.has(e.specifier));
  const violations: PreArchViolation[] = [];

  for (const edge of addedEdges) {
    const resolvedTargets = resolveImportCandidatePaths(fromFile, edge.specifier, context);
    if (resolvedTargets.length === 0) continue;

    let edgeMatchedForbid = false;

    // 1. Explicit `forbid:` rules
    for (const rule of rules.forbid) {
      if (fromIsTest && !rule.includeTests) continue;
      if (edge.typeOnly && !rule.includeTypeOnly) continue;

      let matchedTarget: string | null = null;
      for (const resolvedTarget of resolvedTargets) {
        const forwardMatch =
          rule.from.some((sel) => matchesSelector(fromFile, sel, rules)) &&
          rule.to.some((sel) => matchesSelector(resolvedTarget, sel, rules));
        const reverseMatch =
          rule.bidirectional &&
          rule.to.some((sel) => matchesSelector(fromFile, sel, rules)) &&
          rule.from.some((sel) => matchesSelector(resolvedTarget, sel, rules));
        if (forwardMatch || reverseMatch) {
          matchedTarget = resolvedTarget;
          break;
        }
      }

      if (matchedTarget !== null) {
        edgeMatchedForbid = true;
        const useHint =
          rule.useInstead.length > 0 ? ` (use instead: ${rule.useInstead.join(", ")})` : "";
        violations.push({
          ruleId: rule.id,
          fromFile,
          toTarget: matchedTarget,
          kind: "forbid",
          reason: `${rule.reason || "forbidden cross-layer import"}${useHint}`,
        });
      }
    }

    // 2. Layer rank rules (`arch.layers` and `parts.<part>.order`)
    if (!fromIsTest && fromLayer !== null) {
      const isCompositionRoot = fromLayer.group.compositionRoots.some((cr) =>
        matchesGlobPattern(fromFile, cr, ""),
      );
      if (!isCompositionRoot) {
        for (const resolvedTarget of resolvedTargets) {
          const targetLayer = findLayerForPath(resolvedTarget, [fromLayer.group]);
          if (targetLayer !== null && targetLayer.rank.rank > fromLayer.rank.rank) {
            violations.push({
              ruleId: `layer-order:${fromLayer.rank.id}->${targetLayer.rank.id}`,
              fromFile,
              toTarget: resolvedTarget,
              kind: "layer",
              reason: `layer "${fromLayer.rank.id}" (rank ${fromLayer.rank.rank}) must not import higher layer "${targetLayer.rank.id}" (rank ${targetLayer.rank.rank})`,
            });
            break;
          }
        }
      }
    }

    // 3. `default_policy: closed` unlisted cross-module edge enforcement (`ARCH003:unlisted-edge`)
    if (!edgeMatchedForbid && hasClosedPolicy && !fromIsTest && fromModule !== null) {
      if (!(edge.typeOnly && !rules.checkTypeOnly)) {
        for (const resolvedTarget of resolvedTargets) {
          const targetMod = findModuleForPath(resolvedTarget, rules.modules);
          if (targetMod === null || targetMod.id === fromModule.id) continue;

          const permittedByAllow = rules.allow.some(
            (rule) =>
              (!edge.typeOnly || rule.includeTypeOnly || !rules.checkTypeOnly) &&
              rule.from.some((sel) => matchesSelector(fromFile, sel, rules)) &&
              rule.to.some((sel) => matchesSelector(resolvedTarget, sel, rules)),
          );
          if (!permittedByAllow) {
            violations.push({
              ruleId: "ARCH003:unlisted-edge",
              fromFile,
              toTarget: resolvedTarget,
              kind: "unlisted",
              reason: `Cross-module dependency '${fromModule.id}' -> '${targetMod.id}' is not permitted under default_policy: closed`,
            });
            break;
          }
        }
      }
    }

    // 4. `ARCH004:deep-import` (`arch.public_exports` cross-module boundary enforcement)
    if (publicExportByModule.size > 0) {
      for (const resolvedTarget of resolvedTargets) {
        const targetMod = findModuleForPath(resolvedTarget, rules.modules);
        if (targetMod === null) continue;
        // Same-module internal imports are always allowed
        if (fromModule !== null && fromModule.id === targetMod.id) continue;

        const pubRule = publicExportByModule.get(targetMod.id);
        if (pubRule === undefined) continue;
        if (fromIsTest && !pubRule.includeTests) continue;
        if (edge.typeOnly && !pubRule.includeTypeOnly) continue;

        // Python synthetic `from pkg import Symbol` edges only trigger when Symbol is a submodule/internal path
        if (lang === "python" && edge.importedMember === true) {
          if (!isPythonImportedMemberSubmodule(resolvedTarget, pubRule, context)) {
            continue;
          }
        }

        // Rust `use crate::mod::Symbol` from a public entrypoint is allowed unless Symbol is a submodule
        if (lang === "rust" && isRustSymbolReexportFromEntrypoint(resolvedTarget, pubRule, context)) {
          continue;
        }

        const matchesInternal =
          pubRule.internalPaths.length > 0 &&
          pubRule.internalPaths.some((p) => matchesGlobPattern(resolvedTarget, p, ""));
        const matchesEntrypoint =
          pubRule.entrypoints.length > 0 &&
          pubRule.entrypoints.some((ep) => matchesPublicEntrypoint(resolvedTarget, ep, lang));

        const isDeepImport =
          matchesInternal || (pubRule.entrypoints.length > 0 && !matchesEntrypoint);
        if (isDeepImport) {
          const primaryEntrypoint = pubRule.entrypoints[0] ?? targetMod.root;
          violations.push({
            ruleId: "ARCH004:deep-import",
            fromFile,
            toTarget: resolvedTarget,
            kind: "deep_import",
            reason: formatDeepImportRecipe(primaryEntrypoint, targetMod.id, resolvedTarget),
          });
          break;
        }
      }
    }
  }

  // 5. Obfuscated / non-literal dynamic loaders in restricted modules
  if (violations.length === 0 && isFileInRestrictedArchModule(fromFile, fromIsTest, rules)) {
    const proposedLoaders = detectNonLiteralDynamicLoaders(proposedContent, fromFile);
    if (proposedLoaders.length > 0) {
      const prevCounts = new Map<string, number>();
      if (previousContent !== null) {
        for (const loader of detectNonLiteralDynamicLoaders(previousContent, fromFile)) {
          prevCounts.set(loader.kind, (prevCounts.get(loader.kind) ?? 0) + 1);
        }
      }
      const addedLoaders: DetectedDynamicLoader[] = [];
      for (const loader of proposedLoaders) {
        const remaining = prevCounts.get(loader.kind) ?? 0;
        if (remaining > 0) {
          prevCounts.set(loader.kind, remaining - 1);
        } else {
          addedLoaders.push(loader);
        }
      }
      const firstLoader = addedLoaders[0];
      if (firstLoader !== undefined) {
        violations.push({
          ruleId: "ARCH_DYNAMIC_LOADER",
          fromFile,
          toTarget: firstLoader.label,
          kind: "dynamic_loader",
          reason: `Non-literal/obfuscated dynamic module loader '${firstLoader.label}' is disallowed in restricted module '${fromModule?.id ?? fromFile}'`,
        });
      }
    }
  }

  return violations[0];
}

function archDecision(
  first: PreArchViolation | undefined,
  rules: ParsedArchRules,
  hint?: string,
  remediationNotice?: string | null,
): PreToolGateDecision {
  if (hint) {
    const prefix = first ? `pre-edit arch violation (${first.ruleId}): ${first.fromFile} -> ${first.toTarget}. ` : "";
    const extra = remediationNotice ? ` ${remediationNotice}` : "";
    return { tag: "Block", gate: "arch", reason: withEditWriteBlockPrefix(prefix + hint + extra) };
  }
  if (!first) return { tag: "Allow" };
  const baseReason = first.reason.endsWith(".") ? first.reason : `${first.reason}.`;
  const contextLine =
    first.kind === "deep_import" ? "" : formatArchContextLine(first.fromFile, first.toTarget, rules);
  const contextSuffix = contextLine.length > 0 ? ` ${contextLine}` : "";
  const noticeSuffix = remediationNotice ? ` ${remediationNotice}` : "";
  const contract = first.kind === "deep_import" ? "" :
    " Preserve existing calculations and public exports. Test the public function directly, including default and injected dependencies where applicable, before checking the caller.";

  return {
    tag: "Block",
    gate: "arch",
    reason: withEditWriteBlockPrefix(
      `pre-edit arch violation (${first.ruleId}): ${first.fromFile} -> ${first.toTarget}: ${baseReason}${contextSuffix}${noticeSuffix} ${GENERAL_ARCH_REMEDIATION}${contract}`,
    ),
  };
}

// Only real edits get reuse diagnostics. Policy probes for proposed imports stay stateless.
export function evaluateWingboxEdit(
  file: string,
  before: string | null,
  after: string,
  rules: ParsedArchRules,
  context: ArchPreGateContext,
  gate: WingboxReuseGate,
  read: (path: string) => string | undefined,
  listDir?: (relDir: string) => readonly string[],
): PreToolGateDecision {
  const first = firstArchViolation(file, before, after, rules, context);
  const remediationNotice = first
    ? proposeArchRemediationNotice({
        fromFile: file,
        proposedContent: after,
        violation: first,
        fromModuleId: findModuleForPath(file, rules.modules)?.id,
        toModuleId: findModuleForPath(first.toTarget, rules.modules)?.id,
        readFile: read,
        listDir,
      })
    : null;
  if (!context.workspaceRoot || !JS_TS_SYNTAX_EXT_RE.test(file) || isTestFilePath(file)) {
    return archDecision(first, rules, undefined, remediationNotice);
  }
  const graph = WingboxMemoryGraph.loadForWorkspace(context.workspaceRoot);
  if (!graph) return archDecision(first, rules, undefined, remediationNotice);
  try {
    const hint = gate.review(file, before, after, first?.toTarget, {
      graph, read,
      resolve: (from, specifier) => resolveImportToRelPath(from, specifier, context),
      allowed: statement => evaluateArchPreGate(file, null, statement, rules, context).tag === "Allow",
    });
    return archDecision(first, rules, hint, remediationNotice);
  } catch (error) {
    // Diagnostic failure must never turn a forbidden dependency into an allowed one.
    process.stderr.write("Wingbox reuse check failed: " + String(error) + "\n");
    return archDecision(first, rules, undefined, remediationNotice);
  }
}

// ---------- Infrastructure Adapter (Impure, isolated) ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTextSafe(absPath: string): Result<PreGateError, string> {
  try {
    return Ok(readFileSync(absPath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ kind: "IoError", message: msg });
  }
}

/**
 * Read workspace-level resolution context (such as `go.mod` module path and file existence probe)
 * for polyglot arch gates.
 */
export function loadArchPreGateContext(workspaceRoot: string): ArchPreGateContext {
  let goModulePath: string | null = null;
  const goModPath = join(workspaceRoot, "go.mod");
  if (existsSync(goModPath)) {
    const goModRes = readTextSafe(goModPath);
    if (goModRes.tag === "Ok") {
      goModulePath = parseGoModModulePath(goModRes.value);
    }
  }
  return {
    ...(goModulePath !== null ? { goModulePath } : {}),
    workspaceRoot,
    fileExists: (relPath: string): boolean => existsSync(join(workspaceRoot, relPath)),
  };
}

export type PreEditBehavioralGateOption = BehavioralGateMode | "off";

export interface PreEditGateOptions {
  readonly reuseGate?: WingboxReuseGate;
  readonly enableSyntaxGate: boolean;
  readonly enableArchGate: boolean;
  readonly behavioralGate?: PreEditBehavioralGateOption;
  /** A transaction view owns both existing buffers and pending deletions. */
  readonly fsProvider?: Pick<FileSystemProvider, "readFile">;
}

const BEHAVIORAL_GATE_EXT_RE = /\.(?:ts|tsx|js|jsx|py|go)$/i;

/**
 * Resolve effective Pre-Write Behavioral Gate mode:
 * explicit option > env `AILERON_BEHAVIORAL_GATE` > automatic "advisory" when
 * `.wingbox/prod-world.json` exists in `workspaceRoot` > "off".
 */
export function resolveBehavioralGateMode(
  workspaceRoot: string,
  explicit?: PreEditBehavioralGateOption,
): PreEditBehavioralGateOption {
  if (explicit !== undefined) return explicit;
  const envRaw = process.env["AILERON_BEHAVIORAL_GATE"]?.trim().toLowerCase();
  if (envRaw === "strict" || envRaw === "advisory" || envRaw === "off") {
    return envRaw;
  }
  if (existsSync(join(workspaceRoot, ".wingbox", "prod-world.json"))) {
    return "advisory";
  }
  return "off";
}

/**
 * Evaluate PreToolUse edit/write gates purely in memory without touching disk.
 * Never blocks when `edit` cannot uniquely match `oldText` (lets tool report normal error).
 */
export function evaluatePreEditWriteInWorkspace(
  workspaceRoot: string,
  toolName: "write" | "edit",
  args: unknown,
  options: PreEditGateOptions,
): Result<PreGateError, PreToolGateDecision> {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const behavioralMode = resolveBehavioralGateMode(canonicalRoot, options.behavioralGate);
  if (!options.enableSyntaxGate && !options.enableArchGate && behavioralMode === "off") {
    return Ok({ tag: "Allow" });
  }
  if (!isRecord(args) || typeof args["path"] !== "string" || args["path"].trim().length === 0) {
    return Ok({ tag: "Allow" });
  }

  const rawPath = args["path"];

  // Hard policy write-protection before touching or reading target files
  const policyDecision = evaluatePolicyWriteProtectionPreGate(toolName, rawPath, canonicalRoot);
  if (policyDecision.tag === "Block") {
    return Ok(policyDecision);
  }

  const rawAbs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(canonicalRoot, rawPath);
  const absFile = resolveWorkspaceFile(canonicalRoot, rawAbs);
  const relPath = normalizePosixRelPath(relative(canonicalRoot, absFile));
  if (relPath.length === 0 || relPath.startsWith("..")) {
    return Ok({ tag: "Allow" });
  }

  const resolvedPolicyDecision = evaluatePolicyWriteProtectionPreGate(
    toolName,
    relPath,
    canonicalRoot,
  );
  if (resolvedPolicyDecision.tag === "Block") {
    return Ok(resolvedPolicyDecision);
  }

  const readPrevious = (): string | null => {
    if (options.fsProvider) return options.fsProvider.readFile(absFile) ?? null;
    if (!existsSync(absFile)) return null;
    const readRes = readTextSafe(absFile);
    return readRes.tag === "Ok" ? readRes.value : null;
  };
  const previousContent = readPrevious();
  let proposedContent: string;

  if (toolName === "write") {
    if (typeof args["content"] !== "string") {
      return Ok({ tag: "Allow" });
    }
    proposedContent = args["content"];
  } else {
    if (typeof args["oldText"] !== "string" || typeof args["newText"] !== "string") {
      return Ok({ tag: "Allow" });
    }
    const oldText = args["oldText"];
    const newText = args["newText"];
    if (oldText.length > 0 && oldText === newText) {
      return Ok({
        tag: "Block",
        gate: "syntax",
        reason: withEditWriteBlockPrefix(
          "No-op edit rejected: oldText and newText are identical (possible truncated tool call). Retry with the actual change or use 'write' for the full file.",
        ),
      });
    }
    if (oldText.length === 0 || previousContent === null) {
      return Ok({ tag: "Allow" });
    }
    const firstIdx = previousContent.indexOf(oldText);
    if (firstIdx < 0) {
      return Ok({ tag: "Allow" });
    }
    const secondIdx = previousContent.indexOf(oldText, firstIdx + 1);
    if (secondIdx >= 0) {
      return Ok({ tag: "Allow" });
    }
    proposedContent =
      previousContent.slice(0, firstIdx) + newText + previousContent.slice(firstIdx + oldText.length);
  }

  if (options.enableSyntaxGate) {
    const syntaxDecision = evaluateLocalSyntaxPreGate(relPath, previousContent, proposedContent);
    if (syntaxDecision.tag === "Block") {
      return Ok(syntaxDecision);
    }
  }

  if (options.enableArchGate) {
    const configPath = join(workspaceRoot, ".wingbox", "config.yaml");
    if (existsSync(configPath)) {
      const yamlRes = readTextSafe(configPath);
      if (yamlRes.tag === "Ok") {
        const rulesRes = parseArchConfigYaml(yamlRes.value);
        if (rulesRes.tag === "Ok") {
          const archContext = loadArchPreGateContext(workspaceRoot);
          const archDecision = evaluateWingboxEdit(
            relPath,
            previousContent,
            proposedContent,
            rulesRes.value,
            archContext,
            options.reuseGate ?? new WingboxReuseGate(),
            path => {
              const target = resolveWorkspaceFile(canonicalRoot, path);
              if (relative(canonicalRoot, target).startsWith("..")) return undefined;
              const text = readTextSafe(target);
              return text.tag === "Ok" ? text.value : undefined;
            },
            relDir => {
              const dirAbs = resolveWorkspaceFile(canonicalRoot, relDir);
              if (relative(canonicalRoot, dirAbs).startsWith("..") || !existsSync(dirAbs)) return [];
              try {
                return readdirSync(dirAbs);
              } catch {
                return [];
              }
            },
          );
          if (archDecision.tag === "Block") {
            return Ok(archDecision);
          }
        }
      }
    }
  }

  let fallbackWarn: PreToolGateDecision | null = null;
  if ((options.enableSyntaxGate || options.enableArchGate) && !isTestFilePath(relPath)) {
    const siblingTestContents: string[] = [];
    const parentDir = resolve(absFile, "..");
    if (existsSync(parentDir)) {
      try {
        for (const entry of readdirSync(parentDir)) {
          if (siblingTestContents.length >= 4) break;
          if (!isTestFilePath(entry)) continue;
          const testRes = readTextSafe(join(parentDir, entry));
          if (testRes.tag === "Ok" && testRes.value.length <= 32_768) {
            siblingTestContents.push(testRes.value);
          }
        }
      } catch {
        // ignore unreadable sibling dirs
      }
    }
    const fallbackFindings = detectEmptyStringFallbackWarnings({
      relPath,
      previousContent,
      proposedContent,
      siblingTestContents,
    });
    const fallbackNotice = formatEmptyStringFallbackNotice(fallbackFindings);
    if (fallbackNotice !== null) {
      fallbackWarn = { tag: "Warn", gate: "arch", reason: fallbackNotice };
    }
  }

  if (behavioralMode !== "off" && BEHAVIORAL_GATE_EXT_RE.test(relPath)) {
    try {
      const gateResult = evaluatePreWriteBehavioralGate({
        workspaceRoot: canonicalRoot,
        editedFile: relPath,
        contentBefore: previousContent ?? "",
        contentAfter: proposedContent,
        mode: behavioralMode,
      });
      if (gateResult.decision === "block") {
        const feedback = formatBehavioralGateFeedback(gateResult);
        return Ok({
          tag: "Block",
          gate: "behavioral",
          reason: withEditWriteBlockPrefix(feedback || gateResult.summary),
        });
      }
      if (gateResult.decision === "warn") {
        const feedback = formatBehavioralGateFeedback(gateResult);
        const combined = fallbackWarn?.tag === "Warn"
          ? `${fallbackWarn.reason}\n${feedback || gateResult.summary}`
          : feedback || gateResult.summary;
        return Ok({
          tag: "Warn",
          gate: "behavioral",
          reason: combined,
        });
      }
    } catch {
      // Gracefully allow if static behavioral extractor fails or times out
    }
  }

  if (fallbackWarn !== null) {
    return Ok(fallbackWarn);
  }

  return Ok({ tag: "Allow" });
}
