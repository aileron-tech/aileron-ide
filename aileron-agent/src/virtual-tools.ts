// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Virtualized Native Tool Layer (Intent Interception for `bash` and `read`).
 *
 * Instead of adding passive pull-tool schemas that RL-trained coding models ignore
 * (empirically 0% adoption across 26 runs / >650 tool calls in Step 1 ablation),
 * this module intercepts IDE intents expressed through native `bash` (`tsc --noEmit`,
 * `grep`/`rg` symbol searches, `find` file discovery) and native `read` (preemptive
 * navigation cards), routing them to in-process `TsEngine` and `WingboxMemoryGraph`.
 *
 * Gate Ordering & Safety Architecture:
 *   1. `preToolGate` (`IdeBus.beforeToolCall` in `cli.ts`) ALWAYS executes FIRST on
 *      every `bash` call (policy write protection, workspace containment, destructive
 *      git protection, `node_modules` pre-gate). Blocked calls never reach virtual tools.
 *   2. `createBashTool` invokes `virtualBash` (`createVirtualBashInterceptor`) only for
 *      commands already allowed by `preToolGate`.
 *   3. `parseVirtualBashIntent` (pure domain parser returning `Result`) enforces strict
 *      read-only invariants as defense-in-depth: never intercepts mutating redirects
 *      (`>`, `>>`, `2>file`, `&>`, `<`, `<<`), write pipes (`tee`), command substitutions
 *      (`$(...)`, backticks), background/OR operators (`&`, `||`), non-noEmit/emit/build
 *      `tsc` invocations (`--noEmit false`, `--build`, `--watch`, `--emitDeclarationOnly`),
 *      or `&&` chains containing non-typecheck commands. Benign wrappers (`bash -c`,
 *      `sh -c`, `( ... )`) are unwrapped and subjected to the exact same safety rules.
 *   4. Any rejected/passthrough command or virtual miss transparently falls through to
 *      the real shell runner (after `onBeforeHeavyShell` memory relief).
 *
 * Feature flags (when IDE modules are active; `--modules none` never wires virtual tools):
 *   - `AILERON_IDE_VIRTUAL_TSC`         (default ON; set `=0` to disable virtualized `tsc --noEmit`)
 *   - `AILERON_IDE_VIRTUAL_SEARCH`      (default ON; set `=0` to disable virtualized `grep`/`rg`/`find`)
 *   - `AILERON_IDE_PREEMPTIVE_NAV=1`    (opt-in Step 3C: preemptive navigation card on first `read`)
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import {
  resolveTypecheckBackend,
  resolveTypecheckConfig,
  type EnvRecord,
  type TypecheckBackend,
} from "../../aileron-ide/src/env.ts";
import { extractQuickDefinitionFromFile } from "../../aileron-ide/src/quick-outline.ts";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";
import type { TsEngine } from "../../aileron-ide/src/ts-engine.ts";
import {
  findTsWorkspaceSymbols,
  planTsQuickFixes,
} from "../../aileron-ide/src/ts-refactor.ts";
import { extractWorkspacePackagePrefix, type IdeBus } from "./ide-bus.ts";
import { None, Some, type Option } from "./vfs/option.ts";

// ---------- Public Types ----------

export interface GrepPipeFilter {
  readonly mode: "include" | "exclude";
  readonly needles: readonly string[];
  readonly ignoreCase: boolean;
}

export interface TscCheckSpec {
  readonly projectPath?: string;
  readonly workingDir?: string;
  readonly explicitFiles?: readonly string[];
  readonly headLines?: number;
  readonly grepIncludeNeedles?: readonly string[];
  readonly grepExcludeNeedles?: readonly string[];
  readonly grepFilters?: readonly GrepPipeFilter[];
}

export type VirtualBashParseRejection =
  | { readonly kind: "EmptyCommand" }
  | { readonly kind: "MultilineCommand" }
  | { readonly kind: "CommandSubstitution" }
  | { readonly kind: "WriteRedirection" }
  | { readonly kind: "UnsafeShellSyntax"; readonly detail: string }
  | { readonly kind: "UnsupportedPipe"; readonly segment: string }
  | { readonly kind: "MissingNoEmit" }
  | { readonly kind: "NoEmitDisabled" }
  | { readonly kind: "DisallowedTscFlag"; readonly flag: string }
  | { readonly kind: "CompoundWithNonTypecheck" }
  | { readonly kind: "WrapperDepthExceeded" }
  | { readonly kind: "UnrecognizedCommand" };

export type VirtualBashIntent =
  | {
      readonly kind: "TypecheckTsc";
      readonly projectPath?: string;
      readonly workingDir?: string;
      readonly explicitFiles?: readonly string[];
      readonly headLines?: number;
      readonly grepIncludeNeedles?: readonly string[];
      readonly grepExcludeNeedles?: readonly string[];
      readonly grepFilters?: readonly GrepPipeFilter[];
      readonly chainedChecks?: readonly TscCheckSpec[];
      readonly rawCommand: string;
    }
  | {
      readonly kind: "SearchSymbol";
      readonly symbol: string;
      readonly symbols?: readonly string[];
      readonly scopePath?: string;
      readonly headLines?: number;
      readonly rawCommand: string;
    }
  | {
      readonly kind: "FindFiles";
      readonly rootDir?: string;
      readonly namePatterns: readonly string[];
      readonly pathPatterns?: readonly string[];
      readonly pathPatternMode?: "and" | "or";
      readonly grepFilterNeedles?: readonly string[];
      readonly grepExcludeNeedles?: readonly string[];
      readonly grepFilters?: readonly GrepPipeFilter[];
      readonly headLines?: number;
      readonly rawCommand: string;
    }
  | {
      readonly kind: "Passthrough";
    };

export interface VirtualBashResult {
  readonly output: string;
  readonly intent: "typecheck_tsc" | "search_symbol" | "find_files";
  readonly durationMs: number;
  readonly filesChecked?: number;
  readonly errorCount?: number;
  readonly matchCount?: number;
  readonly detail?: string;
}

export type VirtualBashInterceptor = (command: string) => Promise<VirtualBashResult | null>;

export interface VirtualToolsContext {
  readonly workspaceRoot: string;
  readonly ideBus: IdeBus;
  readonly onVirtualEvent?: (event: VirtualToolTelemetryEvent) => void;
}

export interface VirtualToolTelemetryEvent {
  readonly tool: "bash" | "read";
  readonly intent: "typecheck_tsc" | "search_symbol" | "find_files" | "preemptive_read_nav";
  readonly durationMs: number;
  readonly filesChecked?: number;
  readonly errorCount?: number;
  readonly matchCount?: number;
  readonly detail?: string;
}

export interface PreemptiveReadNavTracker {
  readonly getHintForRead: (targetPath: string) => string | null;
}

// ---------- Feature Flags ----------

export function isVirtualTscEnabled(env: EnvRecord = process.env): boolean {
  if (env["AILERON_IDE_VIRTUAL_TSC"] === "0") {
    return false;
  }
  return resolveTypecheckBackend(env) !== "tsc";
}

export function isVirtualSearchEnabled(): boolean {
  return process.env["AILERON_IDE_VIRTUAL_SEARCH"] !== "0";
}

export function isPreemptiveNavEnabled(): boolean {
  return process.env["AILERON_IDE_PREEMPTIVE_NAV"] === "1";
}

// ---------- Pure Shell Command Intent Classifier ----------

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{2,64}$/;
const TS_FILE_EXT_RE = /\.(?:[cm]?ts|tsx)$/i;
const SOURCE_FILE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx|py|go|rs|cs)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[a-z]+$|[-_]test\.[a-z]+$/i;
const MAX_SHELL_UNWRAP_DEPTH = 4;

interface ParsedReadOnlyPipe {
  readonly body: string;
  readonly unwrappedParens: boolean;
  readonly headLines?: number;
  readonly hasGrepPipe: boolean;
  readonly grepFilters: readonly GrepPipeFilter[];
  readonly grepIncludeNeedles?: readonly string[];
  readonly grepExcludeNeedles?: readonly string[];
}

function hasDangerousCommandSubstitution(input: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`" || (ch === "$" && input[i + 1] === "(")) {
        return true;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && input[i + 1] === "(")) {
      return true;
    }
  }
  return false;
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    /\s/.test(ch) ||
    ch === "|" ||
    ch === ";" ||
    ch === "&" ||
    ch === ")"
  );
}

function stripHarmlessRedirections(input: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        out += ch + input[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      out += ch + input[i + 1]!;
      i += 1;
      continue;
    }
    const prevCh = i > 0 ? input[i - 1] : undefined;
    const atStartOrWs = prevCh === undefined || /\s/.test(prevCh);
    if (atStartOrWs && input.startsWith("2>&1", i) && isTokenBoundaryChar(input[i + 4])) {
      i += 3;
      continue;
    }
    if (atStartOrWs && input.startsWith("2>", i)) {
      let j = i + 2;
      while (j < input.length && (input[j] === " " || input[j] === "\t")) {
        j += 1;
      }
      if (input.startsWith("/dev/null", j) && isTokenBoundaryChar(input[j + 9])) {
        i = j + 8;
        continue;
      }
    }
    out += ch;
  }
  return out.trim();
}

function stripTrailingEchoMarker(input: string): string {
  // Locate the last top-level unquoted `;` (at paren depth 0)
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let lastSemi = -1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === ";" && parenDepth === 0) {
      lastSemi = i;
    }
  }
  if (lastSemi < 0) {
    return input;
  }
  const trailing = input.slice(lastSemi + 1).trim();
  if (isHarmlessEchoSegment(trailing)) {
    return input.slice(0, lastSemi).trim();
  }
  return input;
}

function checkUnsafeUnquotedMeta(
  input: string,
  options: { readonly allowAtPositiveParenDepth?: boolean },
): Result<VirtualBashParseRejection, void> {
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        return Err({ kind: "UnsafeShellSyntax", detail: "unmatched closing paren" });
      }
      parenDepth -= 1;
      continue;
    }
    if (options.allowAtPositiveParenDepth === true && parenDepth > 0) {
      continue;
    }
    if (ch === "<" || ch === ">") {
      return Err({ kind: "WriteRedirection" });
    }
    if (ch === ";") {
      return Err({ kind: "UnsafeShellSyntax", detail: "semicolon command separator" });
    }
    if (ch === "&") {
      if (input[i + 1] === "&") {
        return Err({ kind: "UnsafeShellSyntax", detail: "unsplit && chain" });
      }
      return Err({ kind: "UnsafeShellSyntax", detail: "background & operator" });
    }
    if (ch === "|" && input[i + 1] === "|") {
      return Err({ kind: "UnsafeShellSyntax", detail: "logical || operator" });
    }
  }
  if (quote !== null) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed quote" });
  }
  if (parenDepth !== 0) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed paren" });
  }
  return Ok(undefined);
}

function unwrapMatchingOuterParens(input: string): Option<string> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    return None();
  }
  // Do not treat bash arithmetic `(( ... ))` as a subshell wrapper
  if (trimmed.startsWith("((")) {
    return None();
  }
  let quote: "'" | '"' | null = null;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < trimmed.length - 1) {
        return None();
      }
    }
  }
  if (quote !== null || depth !== 0) {
    return None();
  }
  const inner = trimmed.slice(1, -1).trim();
  return inner.length > 0 ? Some(inner) : None();
}

function splitUnquotedPipes(
  input: string,
): Result<VirtualBashParseRejection, readonly string[]> {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += ch + input[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += ch + input[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (ch === "|" && parenDepth === 0) {
      if (input[i + 1] === "|") {
        return Err({ kind: "UnsafeShellSyntax", detail: "logical || operator" });
      }
      const trimmedPart = current.trim();
      if (trimmedPart.length === 0) {
        return Err({ kind: "UnsafeShellSyntax", detail: "empty pipe segment" });
      }
      parts.push(trimmedPart);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed quote" });
  }
  const finalPart = current.trim();
  if (finalPart.length === 0) {
    return Err({ kind: "UnsafeShellSyntax", detail: "trailing pipe" });
  }
  parts.push(finalPart);
  return Ok(parts);
}

function splitUnquotedAndSegments(
  input: string,
): Result<VirtualBashParseRejection, readonly string[]> {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += ch + input[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += ch + input[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        return Err({ kind: "UnsafeShellSyntax", detail: "unmatched closing paren" });
      }
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "|" && input[i + 1] === "|" && parenDepth === 0) {
      return Err({ kind: "UnsafeShellSyntax", detail: "logical || operator" });
    }
    if (ch === "&" && parenDepth === 0) {
      // Preserve fd duplication like `2>&1`, `>&1`, `>&2`
      const prevCh = i > 0 ? input[i - 1] : undefined;
      if (prevCh === ">") {
        current += ch;
        continue;
      }
      if (input[i + 1] === ">") {
        // `&>` or `&>>` write redirection
        return Err({ kind: "WriteRedirection" });
      }
      if (input[i + 1] === "&") {
        const seg = current.trim();
        if (seg.length === 0) {
          return Err({ kind: "UnsafeShellSyntax", detail: "empty && segment" });
        }
        segments.push(seg);
        current = "";
        i += 1;
        continue;
      }
      return Err({ kind: "UnsafeShellSyntax", detail: "background & operator" });
    }
    current += ch;
  }
  if (quote !== null) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed quote" });
  }
  if (parenDepth !== 0) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed paren" });
  }
  const finalSeg = current.trim();
  if (finalSeg.length === 0) {
    return Err({ kind: "UnsafeShellSyntax", detail: "trailing && operator" });
  }
  segments.push(finalSeg);
  return Ok(segments);
}

const SIMPLE_GREP_NEEDLE_RE = /^[A-Za-z0-9_./:@ -]{2,80}$/;

function extractSimpleGrepPipeFilter(seg: string): Option<GrepPipeFilter> {
  const toks = tokenizeSimpleShell(seg);
  if (toks === null || toks.length < 2) return None();
  const cmd = toks[0]!;
  if (cmd !== "grep" && cmd !== "egrep" && cmd !== "rg") return None();

  const rawPatterns: string[] = [];
  let extended = cmd === "egrep" || cmd === "rg";
  let fixedStrings = false;
  let ignoreCase = false;
  let mode: "include" | "exclude" = "include";
  let endOfOptions = false;
  let positionalPatternSeen = false;

  for (let i = 1; i < toks.length; i += 1) {
    const a = toks[i]!;
    if (!endOfOptions && a === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (a === "-e" || a === "--regexp")) {
      const next = toks[i + 1];
      if (next === undefined) return None();
      rawPatterns.push(next);
      i += 1;
      continue;
    }
    if (!endOfOptions && a.startsWith("--regexp=")) {
      rawPatterns.push(a.slice("--regexp=".length));
      continue;
    }
    if (!endOfOptions && a.startsWith("--")) {
      if (a === "--invert-match") {
        mode = "exclude";
        continue;
      }
      if (a === "--ignore-case") {
        ignoreCase = true;
        continue;
      }
      if (a === "--extended-regexp") {
        extended = true;
        continue;
      }
      if (a === "--fixed-strings") {
        fixedStrings = true;
        continue;
      }
      if (
        a === "--no-messages" ||
        a === "--no-filename" ||
        a === "--no-heading" ||
        a === "--color=never" ||
        a === "--color=auto" ||
        a === "--color=always"
      ) {
        continue;
      }
      return None();
    }
    if (!endOfOptions && a.startsWith("-") && a.length > 1) {
      const flags = a.slice(1);
      for (const ch of flags) {
        if (ch === "v") {
          mode = "exclude";
        } else if (ch === "i") {
          ignoreCase = true;
        } else if (ch === "E") {
          extended = true;
        } else if (ch === "F") {
          fixedStrings = true;
        } else if (ch === "s" || ch === "h" || ch === "H") {
          // harmless display/quiet-error flags
        } else {
          // Reject -c, -L, -l, -o, -A, -B, -C, -m, -f, -P, -w, -x, -q, etc.
          return None();
        }
      }
      continue;
    }
    if (!positionalPatternSeen && rawPatterns.length === 0) {
      rawPatterns.push(a);
      positionalPatternSeen = true;
    } else {
      // Extra file/positional arguments -> do not virtualize
      return None();
    }
  }

  if (rawPatterns.length === 0) return None();

  const clean: string[] = [];
  for (const pat of rawPatterns) {
    if (pat.length < 2) return None();
    const parts = fixedStrings
      ? [pat]
      : extended
        ? pat.split("|")
        : pat.split("\\|");
    for (const part of parts) {
      const trimmed = part.trim();
      if (fixedStrings) {
        if (trimmed.length < 2 || trimmed.length > 80) return None();
      } else if (!SIMPLE_GREP_NEEDLE_RE.test(trimmed)) {
        return None();
      }
      if (!clean.includes(trimmed)) {
        clean.push(trimmed);
      }
    }
  }

  if (clean.length === 0 || clean.length > 8) return None();
  return Some({ mode, needles: clean, ignoreCase });
}

function summarizeGrepNeedles(filters: readonly GrepPipeFilter[]): {
  readonly grepIncludeNeedles?: readonly string[];
  readonly grepExcludeNeedles?: readonly string[];
} {
  const includeNeedles: string[] = [];
  const excludeNeedles: string[] = [];
  for (const f of filters) {
    const bucket = f.mode === "include" ? includeNeedles : excludeNeedles;
    for (const needle of f.needles) {
      if (!bucket.includes(needle)) {
        bucket.push(needle);
      }
    }
  }
  return {
    ...(includeNeedles.length > 0 ? { grepIncludeNeedles: includeNeedles } : {}),
    ...(excludeNeedles.length > 0 ? { grepExcludeNeedles: excludeNeedles } : {}),
  };
}

function stripTrailingReadOnlyPipe(
  command: string,
): Result<VirtualBashParseRejection, ParsedReadOnlyPipe> {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "EmptyCommand" });
  }
  if (trimmed.includes("\n")) {
    return Err({ kind: "MultilineCommand" });
  }
  if (hasDangerousCommandSubstitution(trimmed)) {
    return Err({ kind: "CommandSubstitution" });
  }

  const withoutEcho = stripTrailingEchoMarker(trimmed);
  const partsRes = splitUnquotedPipes(withoutEcho);
  if (partsRes.tag === "Err") {
    return partsRes;
  }
  const parts = partsRes.value;
  const rawLeft = stripHarmlessRedirections(parts[0]!);
  const unwrapped = unwrapMatchingOuterParens(rawLeft);
  const body = unwrapped.tag === "Some" ? unwrapped.value : rawLeft;

  // Validate top-level safety on `rawLeft` (if parenthesized, inner commands are validated upon recursion)
  const leftSafety = checkUnsafeUnquotedMeta(rawLeft, {
    allowAtPositiveParenDepth: unwrapped.tag === "Some",
  });
  if (leftSafety.tag === "Err") {
    return leftSafety;
  }

  if (parts.length === 1) {
    return Ok({
      body,
      unwrappedParens: unwrapped.tag === "Some",
      hasGrepPipe: false,
      grepFilters: [],
    });
  }

  const segments = parts.slice(1);
  let headLines: number | undefined;
  let hasGrepPipe = false;
  const grepFilters: GrepPipeFilter[] = [];

  for (const rawSeg of segments) {
    const seg = stripHarmlessRedirections(rawSeg);
    const segSafety = checkUnsafeUnquotedMeta(seg, {});
    if (segSafety.tag === "Err") {
      return segSafety;
    }
    if (seg === "sort" || seg === "sort -u") {
      continue;
    }
    const headMatch = /^head\s+(?:-(?:n\s*)?)?(\d+)$/.exec(seg);
    if (headMatch !== null && headMatch[1] !== undefined) {
      const n = Number(headMatch[1]);
      headLines = headLines !== undefined ? Math.min(headLines, n) : n;
      continue;
    }
    const tailMatch = /^tail\s+(?:-(?:n\s*)?)?(\d+)$/.exec(seg);
    if (tailMatch !== null && tailMatch[1] !== undefined) {
      continue;
    }
    if (/^(?:grep|egrep|rg)\s+/.test(seg)) {
      hasGrepPipe = true;
      const filterOpt = extractSimpleGrepPipeFilter(seg);
      if (filterOpt.tag === "None") {
        return Err({ kind: "UnsupportedPipe", segment: seg });
      }
      grepFilters.push(filterOpt.value);
      continue;
    }
    // Reject `tee`, `wc`, `xargs`, `awk`, `sed`, or any other non-virtualizable pipe stage
    return Err({ kind: "UnsupportedPipe", segment: seg });
  }

  const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(grepFilters);

  return Ok({
    body,
    unwrappedParens: unwrapped.tag === "Some",
    ...(headLines !== undefined ? { headLines } : {}),
    hasGrepPipe,
    grepFilters,
    ...(grepIncludeNeedles !== undefined ? { grepIncludeNeedles } : {}),
    ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
  });
}

function stripLeadingEnvAndTimeout(tokens: readonly string[]): readonly string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1;
      continue;
    }
    if (tok === "env" || tok === "/usr/bin/env") {
      i += 1;
      continue;
    }
    if (tok === "timeout" && i + 1 < tokens.length && /^\d+[smhd]?$/.test(tokens[i + 1]!)) {
      i += 2;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function unwrapShellWrapperTokens(tokens: readonly string[]): Option<string> {
  if (tokens.length < 3) return None();
  const shellBin = tokens[0]!;
  if (
    shellBin !== "bash" &&
    shellBin !== "sh" &&
    shellBin !== "zsh" &&
    shellBin !== "dash" &&
    shellBin !== "/bin/bash" &&
    shellBin !== "/usr/bin/bash" &&
    shellBin !== "/bin/sh" &&
    shellBin !== "/bin/zsh" &&
    shellBin !== "/bin/dash"
  ) {
    return None();
  }

  let foundC = false;
  let scriptIdx = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "-o") {
      i += 1; // skip option name like `pipefail`
      continue;
    }
    if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
      const chars = tok.slice(1);
      if (/^[celux]*o$/.test(chars) && !chars.includes("c")) {
        i += 1; // skip option name like `pipefail` for `-euo pipefail`
        continue;
      }
      if (!/^[celux]+$/.test(chars)) {
        return None();
      }
      if (chars.includes("c")) {
        foundC = true;
        scriptIdx = i + 1;
        break;
      }
      continue;
    }
    return None();
  }

  // Only unwrap when the script string is the sole argument after `-c` (no extra positional args)
  if (!foundC || scriptIdx !== tokens.length - 1) {
    return None();
  }
  const inner = tokens[scriptIdx]!.trim();
  return inner.length > 0 ? Some(inner) : None();
}

function parseCdSegment(segment: string): Option<string> {
  const cleaned = stripHarmlessRedirections(segment);
  if (hasDangerousCommandSubstitution(cleaned)) return None();
  const safety = checkUnsafeUnquotedMeta(cleaned, {});
  if (safety.tag === "Err") return None();
  const pipesRes = splitUnquotedPipes(cleaned);
  if (pipesRes.tag === "Err" || pipesRes.value.length !== 1) return None();
  const toks = tokenizeSimpleShell(cleaned);
  if (toks === null || toks.length !== 2 || toks[0] !== "cd") {
    return None();
  }
  const dir = toks[1]!;
  if (dir.length === 0 || dir === "-") return None();
  return Some(dir);
}

function isHarmlessEchoSegment(segment: string): boolean {
  const cleaned = stripHarmlessRedirections(segment);
  if (cleaned.length === 0 || hasDangerousCommandSubstitution(cleaned)) return false;
  const safety = checkUnsafeUnquotedMeta(cleaned, {});
  if (safety.tag === "Err") return false;
  const pipesRes = splitUnquotedPipes(cleaned);
  if (pipesRes.tag === "Err" || pipesRes.value.length !== 1) return false;
  const toks = tokenizeSimpleShell(cleaned);
  if (toks === null || toks.length === 0) return false;
  return toks[0] === "echo" || toks[0] === "true";
}

function tokenizeSimpleShell(input: string): readonly string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (
        ch === "\\" &&
        quote === '"' &&
        i + 1 < input.length &&
        (input[i + 1] === '"' || input[i + 1] === "\\" || input[i + 1] === "$" || input[i + 1] === "`")
      ) {
        i += 1;
        current += input[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    return null;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

const PKG_TYPECHECK_SCRIPT_RE = /^(?:check[-_]?types?|type[-_]?check|types[-_]?check|tsc)$/i;

const DISALLOWED_TSC_FLAGS = new Set<string>([
  "-b",
  "--build",
  "-w",
  "--watch",
  "--init",
  "-v",
  "--version",
  "-h",
  "--help",
  "--emitdeclarationonly",
  "--showconfig",
]);

const TSC_VALUE_FLAGS = new Set<string>([
  "--jsx",
  "--target",
  "-t",
  "--module",
  "-m",
  "--moduleresolution",
  "--moduledetection",
  "--lib",
  "--types",
  "--typeroots",
  "--outdir",
  "--outfile",
  "--rootdir",
  "--rootdirs",
  "--baseurl",
  "--tsbuildinfofile",
  "--jsximportsource",
  "--jsxfactory",
  "--jsxfragmentfactory",
  "--declarationdir",
  "--sourceroot",
  "--maproot",
  "--newline",
  "--locale",
  "--maxnodemodulejsdepth",
  "--reactnamespace",
]);

function parseBooleanLiteral(raw: string): Option<boolean> {
  const lower = raw.toLowerCase();
  if (lower === "true") return Some(true);
  if (lower === "false") return Some(false);
  return None();
}

function isTscBinaryName(token: string): boolean {
  return (
    token === "tsc" ||
    token === "tsgo" ||
    token.endsWith("/tsc") ||
    token.endsWith("/.bin/tsc") ||
    token.endsWith("/tsgo") ||
    token.endsWith("/.bin/tsgo")
  );
}

function classifyTscTokens(
  tokens: readonly string[],
  rawCommand: string,
  pipe: ParsedReadOnlyPipe,
): Result<VirtualBashParseRejection, Extract<VirtualBashIntent, { kind: "TypecheckTsc" }>> {
  if (tokens.length === 0) {
    return Err({ kind: "EmptyCommand" });
  }

  let idx = 0;
  let implicitNoEmit = false;
  let launcherDir: string | undefined;
  const t0 = tokens[0]!;

  if (isTscBinaryName(t0)) {
    idx = 1;
  } else if (t0 === "npx" || t0 === "bunx") {
    let j = 1;
    while (
      j < tokens.length &&
      (tokens[j] === "--no-install" ||
        tokens[j] === "--no" ||
        tokens[j] === "-y" ||
        tokens[j] === "--yes")
    ) {
      j += 1;
    }
    if (tokens[j] !== undefined && isTscBinaryName(tokens[j]!)) {
      idx = j + 1;
    } else {
      return Err({ kind: "UnrecognizedCommand" });
    }
  } else if (t0 === "bun" && tokens[1] === "x" && tokens[2] !== undefined && isTscBinaryName(tokens[2]!)) {
    idx = 3;
  } else if (t0 === "yarn" || t0 === "pnpm" || t0 === "npm" || t0 === "bun") {
    let j = 1;
    if (
      (t0 === "yarn" && tokens[j] === "--cwd") ||
      (t0 === "pnpm" && (tokens[j] === "--dir" || tokens[j] === "-C")) ||
      (t0 === "npm" && tokens[j] === "--prefix")
    ) {
      if (tokens[j + 1] !== undefined) {
        launcherDir = tokens[j + 1];
        j += 2;
      }
    }
    const next = tokens[j];
    if (next === "exec" && tokens[j + 1] !== undefined && isTscBinaryName(tokens[j + 1]!)) {
      idx = j + 2;
    } else if ((t0 === "yarn" || t0 === "pnpm") && next !== undefined && isTscBinaryName(next)) {
      idx = j + 1;
    } else if (
      (t0 === "yarn" || t0 === "pnpm") &&
      next !== undefined &&
      PKG_TYPECHECK_SCRIPT_RE.test(next)
    ) {
      idx = j + 1;
      implicitNoEmit = true;
    } else if (
      next === "run" &&
      tokens[j + 1] !== undefined &&
      PKG_TYPECHECK_SCRIPT_RE.test(tokens[j + 1]!)
    ) {
      idx = j + 2;
      implicitNoEmit = true;
    } else {
      return Err({ kind: "UnrecognizedCommand" });
    }
  } else if (t0 === "node") {
    let j = 1;
    while (j < tokens.length && tokens[j]!.startsWith("-")) {
      j += 1;
    }
    const script = tokens[j] ?? "";
    if (isTscBinaryName(script)) {
      idx = j + 1;
    } else {
      return Err({ kind: "UnrecognizedCommand" });
    }
  } else {
    return Err({ kind: "UnrecognizedCommand" });
  }

  let hasNoEmit = implicitNoEmit;
  let explicitlyDisabledNoEmit = false;
  let projectPath: string | undefined = launcherDir;
  const explicitFiles: string[] = [];

  for (let i = idx; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      const flagName = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).toLowerCase();
      const inlineValue = eqIdx >= 0 ? Some(arg.slice(eqIdx + 1)) : None<string>();

      if (DISALLOWED_TSC_FLAGS.has(flagName)) {
        return Err({ kind: "DisallowedTscFlag", flag: arg });
      }

      if (flagName === "--noemit") {
        if (inlineValue.tag === "Some") {
          const parsedBool = parseBooleanLiteral(inlineValue.value);
          if (parsedBool.tag === "None") {
            return Err({ kind: "NoEmitDisabled" });
          }
          hasNoEmit = parsedBool.value;
          explicitlyDisabledNoEmit = !parsedBool.value;
        } else {
          const next = tokens[i + 1];
          const nextBool = next !== undefined ? parseBooleanLiteral(next) : None<boolean>();
          if (nextBool.tag === "Some") {
            hasNoEmit = nextBool.value;
            explicitlyDisabledNoEmit = !nextBool.value;
            i += 1;
          } else {
            hasNoEmit = true;
            explicitlyDisabledNoEmit = false;
          }
        }
        continue;
      }

      if (flagName === "-p" || flagName === "--project") {
        if (inlineValue.tag === "Some") {
          if (inlineValue.value.length > 0) {
            projectPath = inlineValue.value;
          }
        } else if (tokens[i + 1] !== undefined) {
          projectPath = tokens[i + 1]!;
          i += 1;
        }
        continue;
      }

      if (TSC_VALUE_FLAGS.has(flagName)) {
        if (
          inlineValue.tag === "None" &&
          tokens[i + 1] !== undefined &&
          !tokens[i + 1]!.startsWith("-")
        ) {
          i += 1;
        }
        continue;
      }

      // Any other harmless compiler flag (e.g. --incremental, --pretty, --skipLibCheck,
      // --composite, --diagnostics, --extendedDiagnostics, --listFiles, --noErrorTruncation):
      // consume optional boolean value (`true` / `false`) if provided as next token.
      if (inlineValue.tag === "None" && tokens[i + 1] !== undefined) {
        if (parseBooleanLiteral(tokens[i + 1]!).tag === "Some") {
          i += 1;
        }
      }
      continue;
    }

    if (TS_FILE_EXT_RE.test(arg)) {
      explicitFiles.push(arg);
    }
  }

  if (!hasNoEmit) {
    return Err(explicitlyDisabledNoEmit ? { kind: "NoEmitDisabled" } : { kind: "MissingNoEmit" });
  }

  return Ok({
    kind: "TypecheckTsc",
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(explicitFiles.length > 0 ? { explicitFiles } : {}),
    ...(pipe.headLines !== undefined ? { headLines: pipe.headLines } : {}),
    ...(pipe.grepIncludeNeedles !== undefined ? { grepIncludeNeedles: pipe.grepIncludeNeedles } : {}),
    ...(pipe.grepExcludeNeedles !== undefined ? { grepExcludeNeedles: pipe.grepExcludeNeedles } : {}),
    ...(pipe.grepFilters.length > 0 ? { grepFilters: pipe.grepFilters } : {}),
    rawCommand,
  });
}

function extractSymbolPatternList(pattern: string, extendedRegex: boolean): readonly string[] | null {
  const rawAlts = extendedRegex ? pattern.split("|") : pattern.split("\\|");
  if (rawAlts.length === 0 || rawAlts.length > 6) return null;
  const symbols: string[] = [];
  for (const raw of rawAlts) {
    let candidate = raw.trim();
    // Strip common symbol-declaration prefixes like `export.*useApi`, `interface Api`, `type Foo`
    candidate = candidate.replace(
      /^(?:export\s*(?:\.\*|const|let|var|function|class|interface|type|enum)?\s*|interface\s+|type\s+|class\s+|function\s+|def\s+|func\s+)/,
      "",
    ).trim();
    if (!IDENTIFIER_RE.test(candidate)) {
      return null;
    }
    if (!symbols.includes(candidate)) {
      symbols.push(candidate);
    }
  }
  return symbols.length > 0 ? symbols : null;
}

function classifySearchTokens(
  tokens: readonly string[],
  rawCommand: string,
  headLines?: number,
): VirtualBashIntent | null {
  if (tokens.length < 2) return null;

  let idx = 0;
  let isRecursive = false;
  let extendedRegex = false;
  if (tokens[0] === "rg") {
    idx = 1;
    isRecursive = true;
    extendedRegex = true;
  } else if (tokens[0] === "git" && tokens[1] === "grep") {
    idx = 2;
    isRecursive = true;
  } else if (tokens[0] === "grep" || tokens[0] === "egrep") {
    idx = 1;
    extendedRegex = tokens[0] === "egrep";
  } else {
    return null;
  }

  let pattern: string | undefined;
  const positionalPaths: string[] = [];

  for (let i = idx; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "-e" || arg === "--regexp") {
      if (pattern !== undefined) return null; // multiple patterns -> passthrough
      pattern = tokens[i + 1];
      i += 1;
      continue;
    }
    if (
      arg === "--include" ||
      arg === "--exclude" ||
      arg === "--exclude-dir" ||
      arg === "-g" ||
      arg === "--glob" ||
      arg === "-t" ||
      arg === "--type" ||
      arg === "-A" ||
      arg === "-B" ||
      arg === "-C" ||
      arg === "-m" ||
      arg === "--max-count"
    ) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (arg.includes("r") || arg.includes("R")) {
        isRecursive = true;
      }
      if (arg.includes("E")) {
        extendedRegex = true;
      }
      // Case-insensitive, count, files-without-match, invert -> passthrough to preserve exact semantics
      if (arg.includes("i") || arg.includes("v") || arg.includes("c") || arg.includes("L")) {
        return null;
      }
      continue;
    }
    if (pattern === undefined) {
      pattern = arg;
    } else {
      positionalPaths.push(arg);
    }
  }

  if (!isRecursive || pattern === undefined) {
    return null;
  }
  const symbols = extractSymbolPatternList(pattern, extendedRegex);
  if (symbols === null || symbols[0] === undefined) {
    return null;
  }
  if (positionalPaths.length > 1) {
    return null;
  }
  const scopePath = positionalPaths[0];
  if (scopePath !== undefined && scopePath.includes("node_modules")) {
    return null;
  }

  return {
    kind: "SearchSymbol",
    symbol: symbols[0],
    ...(symbols.length > 1 ? { symbols } : {}),
    ...(scopePath !== undefined ? { scopePath } : {}),
    ...(headLines !== undefined ? { headLines } : {}),
    rawCommand,
  };
}

function classifyFindTokens(
  tokens: readonly string[],
  rawCommand: string,
  pipe: ParsedReadOnlyPipe,
): VirtualBashIntent | null {
  if (tokens[0] !== "find") return null;

  let rootDir: string | undefined;
  const namePatterns: string[] = [];
  const pathPatterns: string[] = [];
  let hasOrOperator = false;

  for (let i = 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (
      arg === "-exec" ||
      arg === "-execdir" ||
      arg === "-delete" ||
      arg === "-ok" ||
      arg === "-mtime" ||
      arg === "-size" ||
      arg === "-newer"
    ) {
      return null;
    }
    // Allow `-not -path "*/node_modules/*"` / `! -path "*node_modules*"` (Wingbox index already excludes node_modules)
    if (
      (arg === "-not" || arg === "!") &&
      (tokens[i + 1] === "-path" || tokens[i + 1] === "-ipath") &&
      tokens[i + 2] !== undefined &&
      tokens[i + 2]!.includes("node_modules")
    ) {
      i += 2;
      continue;
    }
    if (arg === "-type") {
      const next = tokens[i + 1];
      if (next !== "f") return null;
      i += 1;
      continue;
    }
    if (arg === "-name" || arg === "-iname") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        namePatterns.push(next);
        i += 1;
      }
      continue;
    }
    if (arg === "-path" || arg === "-ipath") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (next.includes("node_modules")) return null;
        pathPatterns.push(next);
        i += 1;
      }
      continue;
    }
    if (arg === "-maxdepth") {
      return null;
    }
    if (arg === "-o" || arg === "-or") {
      hasOrOperator = true;
      continue;
    }
    if (arg === "(" || arg === ")") {
      continue;
    }
    if (arg.startsWith("-")) {
      return null;
    }
    if (rootDir === undefined) {
      if (arg.includes("node_modules")) return null;
      rootDir = arg;
    } else {
      return null;
    }
  }

  // If `-o` mixes both `-name` and `-path`, pass through to real `find` so boolean precedence stays exact.
  if (hasOrOperator && namePatterns.length > 0 && pathPatterns.length > 0) {
    return null;
  }

  const grepFilterNeedles =
    pipe.grepIncludeNeedles !== undefined
      ? pipe.grepIncludeNeedles.map((n) => n.toLowerCase())
      : undefined;

  return {
    kind: "FindFiles",
    ...(rootDir !== undefined ? { rootDir } : {}),
    namePatterns,
    ...(pathPatterns.length > 0
      ? { pathPatterns, pathPatternMode: hasOrOperator ? "or" : "and" }
      : {}),
    ...(grepFilterNeedles !== undefined ? { grepFilterNeedles } : {}),
    ...(pipe.grepExcludeNeedles !== undefined ? { grepExcludeNeedles: pipe.grepExcludeNeedles } : {}),
    ...(pipe.grepFilters.length > 0 ? { grepFilters: pipe.grepFilters } : {}),
    ...(pipe.headLines !== undefined ? { headLines: pipe.headLines } : {}),
    rawCommand,
  };
}

function minOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function applyOuterPipeToTscSpec(spec: TscCheckSpec, outerPipe: ParsedReadOnlyPipe): TscCheckSpec {
  const mergedFilters = [...(spec.grepFilters ?? []), ...outerPipe.grepFilters];
  const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(mergedFilters);
  const headLines = minOptional(spec.headLines, outerPipe.headLines);
  return {
    ...(spec.projectPath !== undefined ? { projectPath: spec.projectPath } : {}),
    ...(spec.workingDir !== undefined ? { workingDir: spec.workingDir } : {}),
    ...(spec.explicitFiles !== undefined ? { explicitFiles: spec.explicitFiles } : {}),
    ...(headLines !== undefined ? { headLines } : {}),
    ...(grepIncludeNeedles !== undefined ? { grepIncludeNeedles } : {}),
    ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
    ...(mergedFilters.length > 0 ? { grepFilters: mergedFilters } : {}),
  };
}

function mergeOuterPipeIntoIntent(
  intent: VirtualBashIntent,
  outerPipe: ParsedReadOnlyPipe,
): Result<VirtualBashParseRejection, VirtualBashIntent> {
  if (outerPipe.headLines === undefined && outerPipe.grepFilters.length === 0) {
    return Ok(intent);
  }
  if (intent.kind === "TypecheckTsc") {
    if (intent.chainedChecks !== undefined && intent.chainedChecks.length > 0) {
      const updatedChecks = intent.chainedChecks.map((check) => {
        const mergedFilters = [...(check.grepFilters ?? []), ...outerPipe.grepFilters];
        const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(mergedFilters);
        return {
          ...check,
          ...(grepIncludeNeedles !== undefined ? { grepIncludeNeedles } : {}),
          ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
          ...(mergedFilters.length > 0 ? { grepFilters: mergedFilters } : {}),
        };
      });
      const allFilters = updatedChecks.flatMap((c) => c.grepFilters ?? []);
      const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(allFilters);
      const mergedHeadLines = minOptional(intent.headLines, outerPipe.headLines);
      return Ok({
        ...intent,
        ...(mergedHeadLines !== undefined ? { headLines: mergedHeadLines } : {}),
        ...(grepIncludeNeedles !== undefined ? { grepIncludeNeedles } : {}),
        ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
        ...(allFilters.length > 0 ? { grepFilters: allFilters } : {}),
        chainedChecks: updatedChecks,
      });
    }
    const mergedSpec = applyOuterPipeToTscSpec(intent, outerPipe);
    return Ok({
      kind: "TypecheckTsc",
      ...mergedSpec,
      rawCommand: intent.rawCommand,
    });
  }
  if (intent.kind === "FindFiles") {
    const mergedFilters = [...(intent.grepFilters ?? []), ...outerPipe.grepFilters];
    const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(mergedFilters);
    const mergedHeadLines = minOptional(intent.headLines, outerPipe.headLines);
    return Ok({
      ...intent,
      ...(grepIncludeNeedles !== undefined
        ? { grepFilterNeedles: grepIncludeNeedles.map((n) => n.toLowerCase()) }
        : {}),
      ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
      ...(mergedFilters.length > 0 ? { grepFilters: mergedFilters } : {}),
      ...(mergedHeadLines !== undefined ? { headLines: mergedHeadLines } : {}),
    });
  }
  if (intent.kind === "SearchSymbol") {
    if (outerPipe.hasGrepPipe) {
      return Err({ kind: "UnsupportedPipe", segment: "grep" });
    }
    const mergedHeadLines = minOptional(intent.headLines, outerPipe.headLines);
    return Ok({
      ...intent,
      ...(mergedHeadLines !== undefined ? { headLines: mergedHeadLines } : {}),
    });
  }
  return Ok(intent);
}

function applyCdDirToTscIntent(
  intent: Extract<VirtualBashIntent, { kind: "TypecheckTsc" }>,
  cdDir: Option<string>,
): Extract<VirtualBashIntent, { kind: "TypecheckTsc" }> {
  if (cdDir.tag === "None") {
    return intent;
  }
  if (intent.chainedChecks !== undefined && intent.chainedChecks.length > 0) {
    const updatedChecks = intent.chainedChecks.map((check) => ({
      ...check,
      ...(check.projectPath === undefined ? { projectPath: cdDir.value } : {}),
      ...(check.workingDir === undefined ? { workingDir: cdDir.value } : {}),
    }));
    return {
      ...intent,
      ...(intent.projectPath === undefined ? { projectPath: cdDir.value } : {}),
      ...(intent.workingDir === undefined ? { workingDir: cdDir.value } : {}),
      chainedChecks: updatedChecks,
    };
  }
  return {
    ...intent,
    ...(intent.projectPath === undefined ? { projectPath: cdDir.value } : {}),
    ...(intent.workingDir === undefined ? { workingDir: cdDir.value } : {}),
  };
}

function toTscCheckSpecs(
  intent: Extract<VirtualBashIntent, { kind: "TypecheckTsc" }>,
): readonly TscCheckSpec[] {
  if (intent.chainedChecks !== undefined && intent.chainedChecks.length > 0) {
    return intent.chainedChecks;
  }
  return [
    {
      ...(intent.projectPath !== undefined ? { projectPath: intent.projectPath } : {}),
      ...(intent.workingDir !== undefined ? { workingDir: intent.workingDir } : {}),
      ...(intent.explicitFiles !== undefined ? { explicitFiles: intent.explicitFiles } : {}),
      ...(intent.headLines !== undefined ? { headLines: intent.headLines } : {}),
      ...(intent.grepIncludeNeedles !== undefined
        ? { grepIncludeNeedles: intent.grepIncludeNeedles }
        : {}),
      ...(intent.grepExcludeNeedles !== undefined
        ? { grepExcludeNeedles: intent.grepExcludeNeedles }
        : {}),
      ...(intent.grepFilters !== undefined ? { grepFilters: intent.grepFilters } : {}),
    },
  ];
}

function combineCdPath(current: Option<string>, next: string): string {
  if (isAbsolute(next) || current.tag === "None") {
    return next;
  }
  if (isAbsolute(current.value)) {
    return resolve(current.value, next);
  }
  return posix.normalize(
    posix.join(current.value.replaceAll("\\", "/"), next.replaceAll("\\", "/")),
  );
}

function parseSingleSegment(
  segment: string,
  rawCommand: string,
  cdDir: Option<string>,
  depth: number,
): Result<VirtualBashParseRejection, VirtualBashIntent> {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) {
    return Err({ kind: "WrapperDepthExceeded" });
  }
  const pipeRes = stripTrailingReadOnlyPipe(segment);
  if (pipeRes.tag === "Err") {
    return pipeRes;
  }
  const pipe = pipeRes.value;
  if (pipe.body.length === 0) {
    return Err({ kind: "EmptyCommand" });
  }

  // Unwrap parenthesized subshell `( ... )` and merge outer pipes
  if (pipe.unwrappedParens) {
    const innerRes = parseVirtualBashIntentInternal(pipe.body, rawCommand, cdDir, depth + 1);
    if (innerRes.tag === "Err") {
      return innerRes;
    }
    return mergeOuterPipeIntoIntent(innerRes.value, pipe);
  }

  const rawTokens = tokenizeSimpleShell(pipe.body);
  if (rawTokens === null || rawTokens.length === 0) {
    return Err({ kind: "UnsafeShellSyntax", detail: "unclosed quote" });
  }
  const tokens = stripLeadingEnvAndTimeout(rawTokens);
  if (tokens.length === 0) {
    return Err({ kind: "EmptyCommand" });
  }

  // Unwrap `bash -c "..."` / `sh -c "..."` wrappers and merge outer pipes
  const shellInner = unwrapShellWrapperTokens(tokens);
  if (shellInner.tag === "Some") {
    const innerRes = parseVirtualBashIntentInternal(shellInner.value, rawCommand, cdDir, depth + 1);
    if (innerRes.tag === "Err") {
      return innerRes;
    }
    return mergeOuterPipeIntoIntent(innerRes.value, pipe);
  }

  const tscRes = classifyTscTokens(tokens, rawCommand, pipe);
  if (tscRes.tag === "Ok") {
    return Ok(applyCdDirToTscIntent(tscRes.value, cdDir));
  }
  if (
    tscRes.error.kind === "MissingNoEmit" ||
    tscRes.error.kind === "NoEmitDisabled" ||
    tscRes.error.kind === "DisallowedTscFlag"
  ) {
    return tscRes;
  }

  if (pipe.hasGrepPipe) {
    const findWithGrep = classifyFindTokens(tokens, rawCommand, pipe);
    if (findWithGrep !== null) {
      return Ok(findWithGrep);
    }
    return Err({ kind: "UnsupportedPipe", segment: "grep" });
  }

  const searchIntent = classifySearchTokens(tokens, rawCommand, pipe.headLines);
  if (searchIntent !== null) {
    return Ok(searchIntent);
  }

  const findIntent = classifyFindTokens(tokens, rawCommand, pipe);
  if (findIntent !== null) {
    return Ok(findIntent);
  }

  return Err({ kind: "UnrecognizedCommand" });
}

function parseVirtualBashIntentInternal(
  command: string,
  rawCommand: string,
  inheritedCdDir: Option<string>,
  depth: number,
): Result<VirtualBashParseRejection, VirtualBashIntent> {
  if (depth > MAX_SHELL_UNWRAP_DEPTH) {
    return Err({ kind: "WrapperDepthExceeded" });
  }
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "EmptyCommand" });
  }
  if (trimmed.includes("\n")) {
    return Err({ kind: "MultilineCommand" });
  }
  if (hasDangerousCommandSubstitution(trimmed)) {
    return Err({ kind: "CommandSubstitution" });
  }

  const withoutEcho = stripTrailingEchoMarker(trimmed);
  const andRes = splitUnquotedAndSegments(withoutEcho);
  if (andRes.tag === "Err") {
    return andRes;
  }
  const segments = andRes.value;
  if (segments.length === 1) {
    return parseSingleSegment(segments[0]!, rawCommand, inheritedCdDir, depth);
  }

  // Compound `&&` chain: allow leading/interleaved `cd`, harmless `echo` markers, and `TypecheckTsc`
  // segments; or leading `cd` segment(s) followed by a single SearchSymbol/FindFiles command.
  let currentCdDir: Option<string> = inheritedCdDir;
  const collectedChecks: TscCheckSpec[] = [];
  let sawEchoMarker = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const cdOpt = parseCdSegment(seg);
    if (cdOpt.tag === "Some") {
      currentCdDir = Some(combineCdPath(currentCdDir, cdOpt.value));
      continue;
    }
    if (isHarmlessEchoSegment(seg)) {
      sawEchoMarker = true;
      continue;
    }

    const segRes = parseSingleSegment(seg, rawCommand, currentCdDir, depth + 1);
    if (segRes.tag === "Err") {
      if (
        segRes.error.kind === "WriteRedirection" ||
        segRes.error.kind === "CommandSubstitution" ||
        segRes.error.kind === "NoEmitDisabled" ||
        segRes.error.kind === "MissingNoEmit" ||
        segRes.error.kind === "DisallowedTscFlag"
      ) {
        return segRes;
      }
      return Err({ kind: "CompoundWithNonTypecheck" });
    }

    if (segRes.value.kind === "TypecheckTsc") {
      for (const spec of toTscCheckSpecs(segRes.value)) {
        collectedChecks.push(spec);
      }
      continue;
    }

    // Allow `cd <dir> && <SearchSymbol|FindFiles>` when it is the sole non-cd command at the end
    if (collectedChecks.length === 0 && !sawEchoMarker && i === segments.length - 1) {
      return Ok(segRes.value);
    }
    return Err({ kind: "CompoundWithNonTypecheck" });
  }

  if (collectedChecks.length === 0) {
    return Err({ kind: "UnrecognizedCommand" });
  }
  if (collectedChecks.length === 1) {
    const single = collectedChecks[0]!;
    return Ok({
      kind: "TypecheckTsc",
      ...single,
      rawCommand,
    });
  }

  const allFilters = collectedChecks.flatMap((c) => c.grepFilters ?? []);
  const { grepIncludeNeedles, grepExcludeNeedles } = summarizeGrepNeedles(allFilters);
  const firstProjectPath = collectedChecks.find((c) => c.projectPath !== undefined)?.projectPath;
  const firstWorkingDir = collectedChecks.find((c) => c.workingDir !== undefined)?.workingDir;

  return Ok({
    kind: "TypecheckTsc",
    ...(firstProjectPath !== undefined ? { projectPath: firstProjectPath } : {}),
    ...(firstWorkingDir !== undefined ? { workingDir: firstWorkingDir } : {}),
    ...(grepIncludeNeedles !== undefined ? { grepIncludeNeedles } : {}),
    ...(grepExcludeNeedles !== undefined ? { grepExcludeNeedles } : {}),
    ...(allFilters.length > 0 ? { grepFilters: allFilters } : {}),
    chainedChecks: collectedChecks,
    rawCommand,
  });
}

/**
 * Pure safety-first parser for native `bash` commands.
 * Returns `Ok(VirtualBashIntent)` only for strictly read-only, virtualizable IDE intents,
 * and `Err(VirtualBashParseRejection)` for any mutating, non-noEmit, or unrecognized shell command.
 */
export function parseVirtualBashIntent(
  command: string,
): Result<VirtualBashParseRejection, VirtualBashIntent> {
  return parseVirtualBashIntentInternal(command, command, None(), 0);
}

export function classifyBashIntent(command: string): VirtualBashIntent {
  const res = parseVirtualBashIntent(command);
  return res.tag === "Ok" ? res.value : { kind: "Passthrough" };
}

// ---------- Pure Glob & Path Utilities ----------

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${regexStr}$`, "i");
}

function canonicalizeRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

function toWorkspaceRelPath(workspaceRoot: string, candidate: string): string | undefined {
  const rawRoot = resolve(workspaceRoot);
  const canonRoot = canonicalizeRoot(rawRoot);
  const absRaw = isAbsolute(candidate) ? resolve(candidate) : resolve(canonRoot, candidate);
  const abs = existsSync(absRaw)
    ? canonicalizeRoot(absRaw)
    : absRaw === rawRoot || absRaw.startsWith(`${rawRoot}/`)
      ? resolve(canonRoot, relative(rawRoot, absRaw))
      : absRaw;
  const rel = relative(canonRoot, abs).replaceAll("\\", "/");
  if (rel.startsWith("..")) {
    return undefined;
  }
  return rel === "." ? "" : rel.replace(/^\.\//, "").replace(/\/+$/, "");
}

// ---------- Virtual `bash` Handlers ----------

function collectTargetTsFilesForVirtualTsc(
  ctx: VirtualToolsContext,
): readonly string[] {
  const edited = ctx.ideBus.getEditedFiles().filter((f) => TS_FILE_EXT_RE.test(f));
  if (edited.length === 0) {
    return [];
  }
  const targetSet = new Set<string>(edited);
  const graph = ctx.ideBus.getMemoryGraph();
  if (graph !== null) {
    for (const rel of edited) {
      const impact = graph.queryImpactAndUsages(rel);
      if (impact === null) continue;
      for (const caller of impact.directCallers.slice(0, 6)) {
        if (TS_FILE_EXT_RE.test(caller)) {
          targetSet.add(caller);
        }
      }
      if (targetSet.size >= 16) break;
    }
  }
  return [...targetSet].filter((rel) => existsSync(resolve(ctx.workspaceRoot, rel)));
}

interface RankedTscError {
  readonly blastRadius: number;
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

interface SingleTscCheckOutcome {
  readonly label: string;
  readonly checkedFiles: readonly string[];
  readonly rawErrorCount: number;
  readonly filteredErrors: readonly RankedTscError[];
  readonly visibleLines: readonly string[];
  readonly omittedByHead: number;
  readonly omittedByGrep: number;
}

function matchesGrepFilter(line: string, filter: GrepPipeFilter): boolean {
  const haystack = filter.ignoreCase ? line.toLowerCase() : line;
  const matched = filter.needles.some((needle) => {
    const target = filter.ignoreCase ? needle.toLowerCase() : needle;
    return haystack.includes(target);
  });
  return filter.mode === "include" ? matched : !matched;
}

function matchesAllGrepFilters(line: string, filters: readonly GrepPipeFilter[]): boolean {
  return filters.every((filter) => matchesGrepFilter(line, filter));
}

function resolveProjectScopeRel(
  workspaceRoot: string,
  projectPath: string | undefined,
  workingDir: string | undefined,
): Option<string> {
  if (projectPath === undefined || projectPath.length === 0) {
    return None();
  }
  let candidateAbs: string;
  if (isAbsolute(projectPath)) {
    candidateAbs = resolve(projectPath);
  } else if (workingDir !== undefined && projectPath !== workingDir) {
    const workingDirRel = toWorkspaceRelPath(workspaceRoot, workingDir);
    const workingDirAbs =
      workingDirRel !== undefined ? resolve(workspaceRoot, workingDirRel) : undefined;
    const fromWorkingDir =
      workingDirAbs !== undefined &&
      existsSync(workingDirAbs) &&
      statSync(workingDirAbs).isDirectory()
        ? resolve(workingDirAbs, projectPath)
        : undefined;
    candidateAbs =
      fromWorkingDir !== undefined && existsSync(fromWorkingDir)
        ? fromWorkingDir
        : resolve(workspaceRoot, projectPath);
  } else {
    candidateAbs = resolve(workspaceRoot, projectPath);
  }
  const projectDirAbs =
    projectPath.toLowerCase().endsWith(".json") ||
    (existsSync(candidateAbs) && statSync(candidateAbs).isFile())
      ? dirname(candidateAbs)
      : candidateAbs;
  const rel = toWorkspaceRelPath(workspaceRoot, projectDirAbs);
  if (rel === undefined || rel.length === 0) {
    return None();
  }
  return Some(rel);
}

function resolveExplicitFilesForCheck(
  workspaceRoot: string,
  check: TscCheckSpec,
): readonly string[] {
  if (check.explicitFiles === undefined || check.explicitFiles.length === 0) {
    return [];
  }
  const candidateBases: string[] = [];
  if (check.workingDir !== undefined) {
    const workRel = toWorkspaceRelPath(workspaceRoot, check.workingDir);
    if (workRel !== undefined) {
      const absWork = resolve(workspaceRoot, workRel);
      if (existsSync(absWork) && statSync(absWork).isDirectory()) {
        candidateBases.push(absWork);
      }
    }
  }
  if (check.projectPath !== undefined) {
    const absProj = resolve(workspaceRoot, check.projectPath);
    const projDir =
      check.projectPath.toLowerCase().endsWith(".json") ||
      (existsSync(absProj) && statSync(absProj).isFile())
        ? dirname(absProj)
        : absProj;
    if (existsSync(projDir) && statSync(projDir).isDirectory() && !candidateBases.includes(projDir)) {
      candidateBases.push(projDir);
    }
  }
  if (!candidateBases.includes(workspaceRoot)) {
    candidateBases.push(workspaceRoot);
  }

  const explicitTargetRels: string[] = [];
  for (const rawFile of check.explicitFiles) {
    let resolvedRel: string | undefined;
    if (isAbsolute(rawFile)) {
      resolvedRel = toWorkspaceRelPath(workspaceRoot, rawFile);
    } else {
      for (const baseDir of candidateBases) {
        const candidate = resolve(baseDir, rawFile);
        if (existsSync(candidate)) {
          resolvedRel = toWorkspaceRelPath(workspaceRoot, candidate);
          if (resolvedRel !== undefined) break;
        }
      }
      if (resolvedRel === undefined) {
        resolvedRel = toWorkspaceRelPath(workspaceRoot, rawFile);
      }
    }
    if (
      resolvedRel !== undefined &&
      resolvedRel.length > 0 &&
      existsSync(resolve(workspaceRoot, resolvedRel))
    ) {
      explicitTargetRels.push(resolvedRel);
    }
  }
  return [...new Set(explicitTargetRels)];
}

function runSingleVirtualTscCheck(
  ctx: VirtualToolsContext,
  check: TscCheckSpec,
  targetRelFiles: readonly string[],
  archRules: ReturnType<IdeBus["loadWorkspaceArchRules"]>,
): SingleTscCheckOutcome {
  const label = check.projectPath ?? "workspace";
  if (targetRelFiles.length === 0) {
    return {
      label,
      checkedFiles: [],
      rawErrorCount: 0,
      filteredErrors: [],
      visibleLines: [],
      omittedByHead: 0,
      omittedByGrep: 0,
    };
  }

  const byEngine = new Map<TsEngine, string[]>();
  const checkedRelFiles: string[] = [];
  for (const rel of targetRelFiles) {
    const abs = resolve(ctx.workspaceRoot, rel);
    const engine = ctx.ideBus.getTsEngineForFile(abs);
    if (engine === null) continue;
    const list = byEngine.get(engine) ?? [];
    list.push(abs);
    byEngine.set(engine, list);
    checkedRelFiles.push(rel);
  }
  if (byEngine.size === 0) {
    return {
      label,
      checkedFiles: [],
      rawErrorCount: 0,
      filteredErrors: [],
      visibleLines: [],
      omittedByHead: 0,
      omittedByGrep: 0,
    };
  }

  const rankedErrors: RankedTscError[] = [];
  for (const [engine, absFiles] of byEngine.entries()) {
    const relFromEngineFiles = absFiles.map((absFile) =>
      relative(engine.workspaceRoot, absFile).replaceAll("\\", "/"),
    );
    // Single batched diagnostics query per engine (avoids N redundant syncProjectFiles walks)
    const diagRes = engine.getDiagnostics({
      files: relFromEngineFiles,
      includeWarnings: false,
      includeHints: false,
      maxDiagnostics: 50,
    });
    if (diagRes.tag === "Err") continue;
    const errors = diagRes.value.diagnostics.filter((d) => d.severity === "error");
    if (errors.length === 0) continue;

    // Group errors by file to fetch QuickFixes cleanly without redundant scans
    const errorsByFile = new Map<string, typeof errors>();
    for (const err of errors) {
      const key = err.relativeFile;
      const list = errorsByFile.get(key) ?? [];
      list.push(err);
      errorsByFile.set(key, list);
    }

    for (const [relFromEngine, fileErrors] of errorsByFile.entries()) {
      const quickFixByCode = new Map<number, string>();
      const codes = [...new Set(fileErrors.map((e) => e.code))].slice(0, 4);
      const qfRes = planTsQuickFixes(engine, relFromEngine, {
        codes,
        ...(archRules !== undefined ? { archRules } : {}),
      });
      if (qfRes.tag === "Ok") {
        for (const plan of qfRes.value) {
          if (plan.diagnosticCode !== undefined && !quickFixByCode.has(plan.diagnosticCode)) {
            quickFixByCode.set(plan.diagnosticCode, plan.description);
          }
        }
      }

      for (const d of fileErrors) {
        const absErrFile = isAbsolute(d.file) ? d.file : resolve(engine.workspaceRoot, d.relativeFile);
        const relFromWs = relative(ctx.workspaceRoot, absErrFile).replaceAll("\\", "/");
        const blastRadius = ctx.ideBus.getFileBlastRadius(relFromWs);
        const blastTag = blastRadius > 0 ? ` [blast=${blastRadius}]` : "";
        const qf = quickFixByCode.get(d.code);
        const suffix = qf !== undefined ? `  [QuickFix: ${qf}]` : "";
        rankedErrors.push({
          blastRadius,
          file: relFromWs,
          line: d.line,
          text: `${relFromWs}(${d.line},${d.column}): error TS${d.code}${blastTag}: ${d.message}${suffix}`,
        });
      }
    }
  }

  // Sort diagnostics by descending blast radius so root-cause core errors appear first
  rankedErrors.sort((a, b) => {
    if (b.blastRadius !== a.blastRadius) return b.blastRadius - a.blastRadius;
    const fDiff = a.file.localeCompare(b.file);
    if (fDiff !== 0) return fDiff;
    return a.line - b.line;
  });

  const filters = check.grepFilters ?? [];
  const filteredErrors =
    filters.length > 0
      ? rankedErrors.filter((e) => matchesAllGrepFilters(e.text, filters))
      : rankedErrors;
  const omittedByGrep = rankedErrors.length - filteredErrors.length;
  const maxLines = check.headLines !== undefined ? Math.min(check.headLines, 60) : 40;
  const visibleLines = filteredErrors.slice(0, maxLines).map((e) => e.text);
  const omittedByHead = filteredErrors.length - visibleLines.length;

  return {
    label,
    checkedFiles: checkedRelFiles,
    rawErrorCount: rankedErrors.length,
    filteredErrors,
    visibleLines,
    omittedByHead,
    omittedByGrep,
  };
}

function executeVirtualTsc(
  ctx: VirtualToolsContext,
  intent: Extract<VirtualBashIntent, { kind: "TypecheckTsc" }>,
): VirtualBashResult | null {
  const t0 = Date.now();
  const checks = toTscCheckSpecs(intent);
  const workspaceTargetRelFiles = collectTargetTsFilesForVirtualTsc(ctx);
  const isChained = checks.length > 1;

  // Determine per-check target file lists cleanly (honoring explicit files and per-project scopes)
  const resolvedTargetsPerCheck: Array<readonly string[]> = [];
  let anyExplicitOrScopedMatch = false;
  for (const check of checks) {
    const explicitRels = resolveExplicitFilesForCheck(ctx.workspaceRoot, check);
    if (explicitRels.length > 0) {
      resolvedTargetsPerCheck.push(explicitRels);
      anyExplicitOrScopedMatch = true;
      continue;
    }
    const scopeOpt = resolveProjectScopeRel(ctx.workspaceRoot, check.projectPath, check.workingDir);
    if (scopeOpt.tag === "Some") {
      const scope = scopeOpt.value;
      const scoped = workspaceTargetRelFiles.filter(
        (rel) => rel === scope || rel.startsWith(`${scope}/`),
      );
      if (scoped.length > 0) {
        resolvedTargetsPerCheck.push(scoped);
        anyExplicitOrScopedMatch = true;
        continue;
      }
      if (!isChained) {
        resolvedTargetsPerCheck.push(workspaceTargetRelFiles);
        continue;
      }
      resolvedTargetsPerCheck.push([]);
      continue;
    }
    resolvedTargetsPerCheck.push(workspaceTargetRelFiles);
    if (workspaceTargetRelFiles.length > 0) {
      anyExplicitOrScopedMatch = true;
    }
  }

  // If chained checks all pointed at subdirectories with no direct edits, still check edited files once
  if (isChained && !anyExplicitOrScopedMatch && workspaceTargetRelFiles.length > 0) {
    resolvedTargetsPerCheck[0] = workspaceTargetRelFiles;
  }

  const hasAnyTargets = resolvedTargetsPerCheck.some((list) => list.length > 0);
  if (!hasAnyTargets) {
    // No edited/explicit TS files yet -> fall back to real tsc so we never return a misleading 0-error check.
    return null;
  }

  const archRules = ctx.ideBus.loadWorkspaceArchRules();
  const outcomes: SingleTscCheckOutcome[] = [];
  for (let i = 0; i < checks.length; i += 1) {
    outcomes.push(
      runSingleVirtualTscCheck(ctx, checks[i]!, resolvedTargetsPerCheck[i]!, archRules),
    );
  }

  const uniqueCheckedFiles = new Set<string>();
  for (const outcome of outcomes) {
    for (const rel of outcome.checkedFiles) {
      uniqueCheckedFiles.add(rel);
    }
  }
  const checkedCount = uniqueCheckedFiles.size;
  if (checkedCount === 0) {
    return null;
  }

  const durationMs = Math.max(1, Date.now() - t0);

  if (outcomes.length === 1) {
    const single = outcomes[0]!;
    const grepNote =
      single.omittedByGrep > 0 ? ` (${single.omittedByGrep} filtered by grep)` : "";
    const truncatedNote =
      single.omittedByHead > 0 ? `\n... (${single.omittedByHead} more errors omitted)` : "";
    const header = `[virtual-tsc via in-process TsEngine: ${checkedCount} modified+affected file(s), ${single.filteredErrors.length} error(s)${grepNote} in ${durationMs}ms]`;
    const output =
      single.filteredErrors.length === 0
        ? single.rawErrorCount === 0
          ? `${header}\nFound 0 errors in checked files. Aileron IDE already verifies types on every edit/write in VFS.`
          : `${header}\nFound 0 matching errors after grep filter (${single.rawErrorCount} other error(s) filtered out).`
        : `${header}\n${single.visibleLines.join("\n")}${truncatedNote}`;

    return {
      output,
      intent: "typecheck_tsc",
      durationMs,
      filesChecked: checkedCount,
      errorCount: single.filteredErrors.length,
      detail: `checked=${checkedCount}, errors=${single.filteredErrors.length}`,
    };
  }

  const totalRawErrors = outcomes.reduce((sum, o) => sum + o.rawErrorCount, 0);
  const totalFilteredErrors = outcomes.reduce((sum, o) => sum + o.filteredErrors.length, 0);
  const totalOmittedByGrep = outcomes.reduce((sum, o) => sum + o.omittedByGrep, 0);
  const grepNote = totalOmittedByGrep > 0 ? ` (${totalOmittedByGrep} filtered by grep)` : "";
  const header = `[virtual-tsc via in-process TsEngine: ${checkedCount} modified+affected file(s) across ${outcomes.length} checks, ${totalFilteredErrors} error(s)${grepNote} in ${durationMs}ms]`;

  if (totalFilteredErrors === 0) {
    const body =
      totalRawErrors === 0
        ? "Found 0 errors in checked files. Aileron IDE already verifies types on every edit/write in VFS."
        : `Found 0 matching errors after grep filter (${totalRawErrors} other error(s) filtered out).`;
    return {
      output: `${header}\n${body}`,
      intent: "typecheck_tsc",
      durationMs,
      filesChecked: checkedCount,
      errorCount: 0,
      detail: `checked=${checkedCount}, checks=${outcomes.length}, errors=0`,
    };
  }

  let remainingOuterLines =
    intent.headLines !== undefined ? Math.min(intent.headLines, 60) : Number.POSITIVE_INFINITY;
  const sections: string[] = [header];
  for (const outcome of outcomes) {
    const secHeader = `--- ${outcome.label} (${outcome.checkedFiles.length} file(s), ${outcome.filteredErrors.length} error(s)) ---`;
    if (outcome.filteredErrors.length === 0) {
      sections.push(`${secHeader}\nFound 0 errors.`);
      continue;
    }
    const cappedLines =
      Number.isFinite(remainingOuterLines)
        ? outcome.visibleLines.slice(0, Math.max(0, remainingOuterLines))
        : outcome.visibleLines;
    if (Number.isFinite(remainingOuterLines)) {
      remainingOuterLines = Math.max(0, remainingOuterLines - cappedLines.length);
    }
    const omittedTotal = outcome.filteredErrors.length - cappedLines.length;
    const trunc = omittedTotal > 0 ? `\n... (${omittedTotal} more errors omitted)` : "";
    sections.push(
      cappedLines.length > 0
        ? `${secHeader}\n${cappedLines.join("\n")}${trunc}`
        : `${secHeader}${trunc}`,
    );
  }

  return {
    output: sections.join("\n"),
    intent: "typecheck_tsc",
    durationMs,
    filesChecked: checkedCount,
    errorCount: totalFilteredErrors,
    detail: `checked=${checkedCount}, checks=${outcomes.length}, errors=${totalFilteredErrors}`,
  };
}

function executeVirtualSymbolSearch(
  ctx: VirtualToolsContext,
  intent: Extract<VirtualBashIntent, { kind: "SearchSymbol" }>,
): VirtualBashResult | null {
  const t0 = Date.now();
  const scopeRel =
    intent.scopePath !== undefined ? toWorkspaceRelPath(ctx.workspaceRoot, intent.scopePath) : undefined;
  if (intent.scopePath !== undefined && scopeRel === undefined) {
    return null;
  }

  // If scopePath points to a single existing file, let real grep handle line-level file search.
  if (intent.scopePath !== undefined) {
    const absScope = isAbsolute(intent.scopePath)
      ? resolve(intent.scopePath)
      : resolve(ctx.workspaceRoot, intent.scopePath);
    if (existsSync(absScope)) {
      try {
        if (statSync(absScope).isFile()) {
          return null;
        }
      } catch {
        return null;
      }
    }
  }

  const defLines: string[] = [];
  const seenDefs = new Set<string>();
  const quickDefTargets: Array<{ readonly file: string; readonly symbol: string }> = [];
  const usageLines: string[] = [];
  const seenUsages = new Set<string>();
  const testFiles = new Set<string>();

  const matchesScope = (relPath: string): boolean => {
    if (scopeRel === undefined || scopeRel.length === 0) return true;
    return relPath === scopeRel || relPath.startsWith(`${scopeRel}/`);
  };

  const targetSymbols = intent.symbols ?? [intent.symbol];

  // 1. Fast in-memory Wingbox graph lookup (<1ms)
  const graph = ctx.ideBus.getMemoryGraph();
  if (graph !== null) {
    for (const sym of targetSymbols) {
      const wb = graph.querySymbolUsagesByName(sym, scopeRel, 25);
      for (const defFile of wb.defFiles) {
        const label = targetSymbols.length > 1 ? `${defFile} (${sym})` : defFile;
        if (!seenDefs.has(label)) {
          seenDefs.add(label);
          defLines.push(`  ${label}`);
          if (quickDefTargets.length < 3) {
            quickDefTargets.push({ file: defFile, symbol: sym });
          }
        }
      }
      for (const u of wb.usages) {
        const key = `${u.file}:${u.line}:${u.symbol}`;
        if (!seenUsages.has(key)) {
          seenUsages.add(key);
          usageLines.push(
            targetSymbols.length > 1 ? `  ${u.file}:${u.line} (${u.symbol})` : `  ${u.file}:${u.line}`,
          );
        }
      }
      for (const t of wb.relatedTests) {
        testFiles.add(t);
      }
    }
  }

  // 2. Live loaded TsEngine workspace symbols ONLY when Wingbox graph found 0 definitions
  //    (avoids 3-6s getNavigateToItems scans across node_modules/@types when graph already answered in <10ms)
  if (defLines.length === 0) {
    const engines = ctx.ideBus.getLoadedTsEngines();
    for (const engine of engines) {
      for (const sym of targetSymbols) {
        const symRes = findTsWorkspaceSymbols(engine, sym, 15);
        if (symRes.tag !== "Ok") continue;
        for (const hit of symRes.value) {
          if (hit.name !== sym) continue;
          const absHit = resolve(engine.workspaceRoot, hit.relPath);
          const relWs = toWorkspaceRelPath(ctx.workspaceRoot, absHit);
          if (relWs === undefined || !matchesScope(relWs)) continue;
          const key = `${relWs}:${hit.line}:${hit.name}`;
          if (!seenDefs.has(key)) {
            seenDefs.add(key);
            const container = hit.containerName.length > 0 ? ` in ${hit.containerName}` : "";
            const sig = hit.signature !== undefined ? ` — ${hit.signature}` : "";
            const symLabel = targetSymbols.length > 1 ? `${hit.name} ` : "";
            defLines.push(`  ${relWs}:${hit.line} (${symLabel}${hit.kind}${container})${sig}`);
            if (quickDefTargets.length < 3) {
              quickDefTargets.push({ file: relWs, symbol: hit.name });
            }
          }
        }
      }
    }
  }

  const totalMatches = defLines.length + usageLines.length;
  if (totalMatches === 0) {
    // Zero semantic hits -> transparent fallback to real grep/rg!
    return null;
  }

  const quickDefBlocks: string[] = [];
  for (const target of quickDefTargets) {
    const absTarget = resolve(ctx.workspaceRoot, target.file);
    const qd = extractQuickDefinitionFromFile(absTarget, target.file, target.symbol, 12);
    if (qd !== null) {
      const expTag = qd.exported ? "exported " : "";
      const span = qd.endLine > qd.startLine ? `L${qd.startLine}-L${qd.endLine}` : `L${qd.startLine}`;
      quickDefBlocks.push(
        `  ${qd.file}:${span} (${expTag}${qd.kind} ${qd.symbol}):\n${qd.snippet}`,
      );
    }
  }

  const durationMs = Math.max(1, Date.now() - t0);
  const maxLines = intent.headLines !== undefined ? Math.min(intent.headLines, 40) : 30;
  const symHeader =
    targetSymbols.length > 1 ? `symbols [${targetSymbols.join(", ")}]` : `symbol "${intent.symbol}"`;
  const sections: string[] = [
    `[virtual-search via Aileron IDE graph (${durationMs}ms): ${symHeader}${scopeRel ? ` in ${scopeRel}` : ""}]`,
  ];
  if (quickDefBlocks.length > 0) {
    sections.push(
      `Quick definitions (${quickDefBlocks.length}, IDE-verified from AST — use directly without re-reading file):\n${quickDefBlocks.join("\n")}`,
    );
  }
  if (defLines.length > 0) {
    sections.push(`Definitions (${defLines.length}):\n${defLines.slice(0, 10).join("\n")}`);
  }
  if (usageLines.length > 0) {
    sections.push(`Semantic usages (${usageLines.length}):\n${usageLines.slice(0, maxLines).join("\n")}`);
  }
  if (testFiles.size > 0) {
    sections.push(`Related tests:\n${[...testFiles].slice(0, 6).map((t) => `  ${t}`).join("\n")}`);
  }

  return {
    output: sections.join("\n"),
    intent: "search_symbol",
    durationMs,
    matchCount: totalMatches,
    detail: `symbol=${intent.symbol}, defs=${defLines.length}, usages=${usageLines.length}`,
  };
}

function executeVirtualFind(
  ctx: VirtualToolsContext,
  intent: Extract<VirtualBashIntent, { kind: "FindFiles" }>,
): VirtualBashResult | null {
  const t0 = Date.now();
  const graph = ctx.ideBus.getMemoryGraph();
  if (graph === null) {
    return null;
  }

  const rootRel =
    intent.rootDir !== undefined ? toWorkspaceRelPath(ctx.workspaceRoot, intent.rootDir) : "";
  if (rootRel === undefined) {
    return null;
  }

  const nameRegexes = intent.namePatterns.map(globToRegExp);
  const pathRegexes = (intent.pathPatterns ?? []).map(globToRegExp);
  const pathMode = intent.pathPatternMode ?? "or";
  const indexed = graph.getIndexedPaths();
  const matched: string[] = [];

  for (const relPath of indexed) {
    if (rootRel.length > 0 && relPath !== rootRel && !relPath.startsWith(`${rootRel}/`)) {
      continue;
    }
    if (nameRegexes.length > 0) {
      const base = relPath.slice(relPath.lastIndexOf("/") + 1);
      if (!nameRegexes.some((re) => re.test(base))) {
        continue;
      }
    }
    if (pathRegexes.length > 0) {
      const fullLike = `/${relPath}`;
      const matchesOne = (re: RegExp): boolean => re.test(relPath) || re.test(fullLike);
      const pathOk = pathMode === "and" ? pathRegexes.every(matchesOne) : pathRegexes.some(matchesOne);
      if (!pathOk) {
        continue;
      }
    }
    if (intent.grepFilters !== undefined && intent.grepFilters.length > 0) {
      if (!matchesAllGrepFilters(relPath, intent.grepFilters)) {
        continue;
      }
    } else if (intent.grepFilterNeedles !== undefined && intent.grepFilterNeedles.length > 0) {
      const lowerRel = relPath.toLowerCase();
      if (!intent.grepFilterNeedles.some((needle) => lowerRel.includes(needle))) {
        continue;
      }
    }
    matched.push(relPath);
  }

  if (matched.length === 0) {
    // Fallback to real find so non-indexed files (json, yaml, scripts) are never hidden.
    return null;
  }

  const durationMs = Math.max(1, Date.now() - t0);
  const maxLines = intent.headLines !== undefined ? Math.min(intent.headLines, 80) : 60;
  const visible = matched.slice(0, maxLines);
  const moreNote =
    matched.length > visible.length
      ? `\n... (${matched.length - visible.length} more indexed files omitted)`
      : "";
  const output = `[virtual-find via Wingbox index (${durationMs}ms): ${matched.length} file(s)]\n${visible.join("\n")}${moreNote}`;

  return {
    output,
    intent: "find_files",
    durationMs,
    matchCount: matched.length,
    detail: `root=${rootRel || "."}, matches=${matched.length}`,
  };
}

export function createVirtualBashInterceptor(
  ctx: VirtualToolsContext,
): VirtualBashInterceptor {
  return async (command: string): Promise<VirtualBashResult | null> => {
    const virtualTsc = isVirtualTscEnabled();
    const virtualSearch = isVirtualSearchEnabled();
    if (!virtualTsc && !virtualSearch) {
      return null;
    }

    const parsed = parseVirtualBashIntent(command);
    if (parsed.tag === "Err") {
      return null;
    }
    const intent = parsed.value;
    let result: VirtualBashResult | null = null;

    if (intent.kind === "TypecheckTsc" && virtualTsc) {
      const tcCfg = resolveTypecheckConfig(ctx.workspaceRoot);
      // When backend === "tsgo" and a native tsgo binary is available, defer to the
      // bash tsgo wrapper in createBashTool (after VFS materialization) so native tsgo runs.
      if (tcCfg.backend === "tsgo" && tcCfg.tsgoBin !== null) {
        return null;
      }
      result = executeVirtualTsc(ctx, intent);
    } else if (intent.kind === "SearchSymbol" && virtualSearch) {
      result = executeVirtualSymbolSearch(ctx, intent);
    } else if (intent.kind === "FindFiles" && virtualSearch) {
      result = executeVirtualFind(ctx, intent);
    }

    if (result !== null && ctx.onVirtualEvent !== undefined) {
      ctx.onVirtualEvent({
        tool: "bash",
        intent: result.intent,
        durationMs: result.durationMs,
        ...(result.filesChecked !== undefined ? { filesChecked: result.filesChecked } : {}),
        ...(result.errorCount !== undefined ? { errorCount: result.errorCount } : {}),
        ...(result.matchCount !== undefined ? { matchCount: result.matchCount } : {}),
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });
    }
    return result;
  };
}

// ---------- Preemptive Navigation on Native `read` (Step 3C) ----------

const PREEMPTIVE_NAV_BARREL_RE = /(?:^|\/)(?:index\.[cm]?[jt]sx?|__init__\.py|mod\.rs)$/i;
const MAX_PREEMPTIVE_NAV_HINTS = 8;

export function createPreemptiveReadNavTracker(
  ctx: VirtualToolsContext,
): PreemptiveReadNavTracker {
  const seenFiles = new Set<string>();
  let emittedCount = 0;

  return {
    getHintForRead(targetPath: string): string | null {
      if (!isPreemptiveNavEnabled()) {
        return null;
      }
      if (emittedCount >= MAX_PREEMPTIVE_NAV_HINTS) {
        return null;
      }
      const relPath = toWorkspaceRelPath(ctx.workspaceRoot, targetPath);
      if (relPath === undefined || relPath.length === 0) {
        return null;
      }
      if (
        !SOURCE_FILE_EXT_RE.test(relPath) ||
        TEST_FILE_RE.test(relPath) ||
        PREEMPTIVE_NAV_BARREL_RE.test(relPath)
      ) {
        return null;
      }
      if (seenFiles.has(relPath)) {
        return null;
      }
      seenFiles.add(relPath);

      const t0 = Date.now();
      const graph = ctx.ideBus.getMemoryGraph();
      if (graph === null) {
        return null;
      }
      const impact = graph.queryImpactAndUsages(relPath);
      if (impact === null) {
        return null;
      }

      // Strictly scope callers and tests to the same monorepo package when applicable
      const pkgPrefix = extractWorkspacePackagePrefix(relPath);
      const inSamePackage = (candidate: string): boolean =>
        pkgPrefix === null || candidate.startsWith(`${pkgPrefix}/`);
      const scopedCallers = impact.directCallers.filter(inSamePackage);
      const scopedTests = impact.relatedTests.filter(inSamePackage);

      const parts: string[] = [];
      if (scopedCallers.length > 0) {
        const shown = scopedCallers.slice(0, 4).join(", ");
        const extra = scopedCallers.length > 4 ? ` (+${scopedCallers.length - 4})` : "";
        parts.push(`callers(${scopedCallers.length}): ${shown}${extra}`);
      }
      if (scopedTests.length > 0) {
        parts.push(`tests: ${scopedTests.slice(0, 3).join(", ")}`);
      }
      if (impact.usages !== undefined && impact.usages.length > 0) {
        const syms = [...new Set(impact.usages.map((u) => u.symbol))].slice(0, 6);
        if (syms.length > 0) {
          parts.push(`used_symbols: ${syms.join(", ")}`);
        }
      }
      if (parts.length === 0) {
        return null;
      }

      emittedCount += 1;
      const durationMs = Math.max(1, Date.now() - t0);
      if (ctx.onVirtualEvent !== undefined) {
        ctx.onVirtualEvent({
          tool: "read",
          intent: "preemptive_read_nav",
          durationMs,
          matchCount: scopedCallers.length + scopedTests.length,
          detail: relPath,
        });
      }
      return `[ide-nav ${relPath}] ${parts.join(" | ")}`;
    },
  };
}

// ---------- Compound / Passthrough Shell Wrapper (`tsc --noEmit` -> `tsgo`) ----------

export interface RewriteBashTsgoOptions {
  readonly workspaceRoot?: string;
  readonly backend?: TypecheckBackend;
  readonly tsgoBin?: string | null;
  readonly env?: EnvRecord;
}

export interface TsgoRewriteResult {
  readonly command: string;
  readonly rewritten: boolean;
  readonly rewrittenSegments: number;
  readonly tsgoBin: string | null;
}

interface ShellSpanToken {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface ShellSegment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const TSGO_SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9_./:@+-]+$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TSGO_INCOMPATIBLE_FLAGS: ReadonlySet<string> = new Set([
  "--watch",
  "-w",
  "--build",
  "-b",
  "--generatetrace",
  "--emitdeclarationonly",
  "--listemittedfiles",
  "--showconfig",
]);

function quoteShellPath(binPath: string): string {
  if (TSGO_SAFE_UNQUOTED_PATH_RE.test(binPath)) {
    return binPath;
  }
  return `'${binPath.replace(/'/g, "'\\''")}'`;
}

function splitTopLevelShellSegments(command: string): readonly ShellSegment[] {
  const segments: ShellSegment[] = [];
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let segStart = 0;

  const pushSeg = (end: number): void => {
    if (end > segStart) {
      segments.push({ start: segStart, end, text: command.slice(segStart, end) });
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth !== 0) {
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      pushSeg(i);
      i += 1;
      segStart = i + 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      pushSeg(i);
      segStart = i + 1;
    }
  }
  pushSeg(command.length);
  return segments;
}

function tokenizeSegmentSpans(segment: string): readonly ShellSpanToken[] {
  const tokens: ShellSpanToken[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i]!)) {
      i += 1;
    }
    if (i >= segment.length) break;
    const start = i;
    let quote: "'" | '"' | null = null;
    while (i < segment.length) {
      const ch = segment[i]!;
      if (quote !== null) {
        if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        i += 1;
        continue;
      }
      if (ch === "\\" && i + 1 < segment.length) {
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        break;
      }
      i += 1;
    }
    tokens.push({ text: segment.slice(start, i), start, end: i });
  }
  return tokens;
}

function isTscBinToken(tok: string): boolean {
  const unquoted = tok.replace(/^['"]|['"]$/g, "");
  return unquoted === "tsc" || /(?:^|\/)node_modules\/\.bin\/tsc$/.test(unquoted);
}

function findTscInvocationRange(
  tokens: readonly ShellSpanToken[],
): { readonly cmdStart: number; readonly cmdEnd: number; readonly argStartIdx: number } | null {
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!.text)) {
    idx += 1;
  }
  if (idx >= tokens.length) return null;

  const first = tokens[idx]!;
  if (isTscBinToken(first.text)) {
    return { cmdStart: first.start, cmdEnd: first.end, argStartIdx: idx + 1 };
  }

  // npx [--no-install|-y|--yes|--] tsc
  if (first.text === "npx" || first.text === "bunx") {
    let j = idx + 1;
    while (
      j < tokens.length &&
      (tokens[j]!.text === "--no-install" ||
        tokens[j]!.text === "-y" ||
        tokens[j]!.text === "--yes" ||
        tokens[j]!.text === "--")
    ) {
      j += 1;
    }
    if (j < tokens.length && isTscBinToken(tokens[j]!.text)) {
      return { cmdStart: first.start, cmdEnd: tokens[j]!.end, argStartIdx: j + 1 };
    }
    return null;
  }

  // yarn [exec] tsc / pnpm [exec] tsc
  if (first.text === "yarn" || first.text === "pnpm") {
    let j = idx + 1;
    if (j < tokens.length && tokens[j]!.text === "exec") {
      j += 1;
    }
    if (j < tokens.length && isTscBinToken(tokens[j]!.text)) {
      return { cmdStart: first.start, cmdEnd: tokens[j]!.end, argStartIdx: j + 1 };
    }
  }
  return null;
}

function segmentArgsCompatibleWithTsgo(tokens: readonly ShellSpanToken[], argStartIdx: number): boolean {
  let hasNoEmit = false;
  for (let i = argStartIdx; i < tokens.length; i += 1) {
    const raw = tokens[i]!.text;
    // Skip shell redirections (e.g. 2>&1, >/dev/null)
    if (/^(?:\d*>>?|\d*<&|\d*>&)/.test(raw)) {
      continue;
    }
    const low = raw.toLowerCase();
    if (low === "--noemit" || low === "--noemit=true") {
      const next = tokens[i + 1]?.text.toLowerCase();
      if (low === "--noemit" && next === "false") {
        return false;
      }
      hasNoEmit = true;
      continue;
    }
    if (low === "--noemit=false") {
      return false;
    }
    const flagKey = low.includes("=") ? low.slice(0, low.indexOf("=")) : low;
    if (TSGO_INCOMPATIBLE_FLAGS.has(flagKey)) {
      return false;
    }
  }
  return hasNoEmit;
}

/**
 * Pure wrapper that rewrites safe `tsc --noEmit` segments (standalone or inside compound
 * chains like `cd /app && npx tsc --noEmit 2>&1 | tail -5 && npx jest ...`) to invoke native
 * `tsgo` when enabled by `AILERON_IDE_TYPECHECK_BACKEND` (`auto` or `tsgo`) and a `tsgo` binary
 * is available. Never modifies quoted strings, `echo` arguments, emit/watch/build invocations,
 * or non-`tsc` segments.
 */
export function rewriteBashCommandWithTsgo(
  command: string,
  options: RewriteBashTsgoOptions = {},
): TsgoRewriteResult {
  const env = options.env ?? process.env;
  const resolved =
    options.backend !== undefined || options.tsgoBin !== undefined
      ? {
          backend: options.backend ?? resolveTypecheckBackend(env),
          tsgoBin:
            options.tsgoBin !== undefined
              ? options.tsgoBin
              : resolveTypecheckConfig(options.workspaceRoot, env).tsgoBin,
        }
      : resolveTypecheckConfig(options.workspaceRoot, env);

  if (
    (resolved.backend !== "auto" && resolved.backend !== "tsgo") ||
    resolved.tsgoBin === null ||
    resolved.tsgoBin.length === 0
  ) {
    return { command, rewritten: false, rewrittenSegments: 0, tsgoBin: null };
  }

  const segments = splitTopLevelShellSegments(command);
  const replacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  const quotedBin = quoteShellPath(resolved.tsgoBin);

  for (const seg of segments) {
    const tokens = tokenizeSegmentSpans(seg.text);
    const inv = findTscInvocationRange(tokens);
    if (inv === null) continue;
    if (!segmentArgsCompatibleWithTsgo(tokens, inv.argStartIdx)) continue;
    replacements.push({
      start: seg.start + inv.cmdStart,
      end: seg.start + inv.cmdEnd,
      text: quotedBin,
    });
  }

  if (replacements.length === 0) {
    return { command, rewritten: false, rewrittenSegments: 0, tsgoBin: resolved.tsgoBin };
  }

  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    out += command.slice(cursor, rep.start) + rep.text;
    cursor = rep.end;
  }
  out += command.slice(cursor);

  return {
    command: out,
    rewritten: true,
    rewrittenSegments: replacements.length,
    tsgoBin: resolved.tsgoBin,
  };
}
