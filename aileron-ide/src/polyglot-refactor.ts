// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, join, relative } from "node:path";
import { resolveWingboxBin } from "./env.ts";
import {
  detectLspLanguageForFile,
  type LspBackendManager,
  type LspLanguageId,
} from "./lsp-backend.ts";
import type { ParsedArchRules } from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { TsEngine } from "./ts-engine.ts";
import {
  applyFileTextEdits,
  isProtectedOrExternalRelPath,
  planTsImplementInterface,
  type FileTextEdit,
  type RefactorError,
  type RefactorPlan,
  type SmartCompletionItem,
  type SymbolUsageItem,
  type TextSpanEdit,
  type WorkspaceSymbolItem,
} from "./ts-refactor.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

// ---------- Constants ----------

const POLYGLOT_RESERVED_KEYWORDS: ReadonlySet<string> = new Set([
  "class",
  "def",
  "fn",
  "func",
  "struct",
  "enum",
  "trait",
  "impl",
  "interface",
  "return",
  "if",
  "else",
  "for",
  "while",
  "match",
  "switch",
  "case",
  "import",
  "from",
  "package",
  "pub",
  "public",
  "private",
  "protected",
  "static",
  "const",
  "let",
  "var",
  "type",
  "async",
  "await",
  "true",
  "false",
  "null",
  "None",
  "True",
  "False",
  "self",
  "Self",
  "this",
]);

const SKIP_WALK_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".wingbox",
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  "bin",
  "obj",
]);

const WINGBOX_QUERY_TIMEOUT_MS = 5000;

// ---------- Helpers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPolyglotIdentifier(name: string): boolean {
  if (name.length === 0 || name.trim() !== name) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  return !POLYGLOT_RESERVED_KEYWORDS.has(name);
}

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function extractShortSymbolName(symbol: string): string {
  const afterDoubleColon = symbol.includes("::") ? symbol.split("::").at(-1) ?? symbol : symbol;
  const afterDot = afterDoubleColon.includes(".")
    ? afterDoubleColon.split(".").at(-1) ?? afterDoubleColon
    : afterDoubleColon;
  return afterDot.trim();
}

function normalizeSymbolKind(raw: string): string {
  switch (raw) {
    case "cls":
      return "class";
    case "ifc":
      return "interface";
    case "typ":
      return "type";
    case "enm":
      return "enum";
    case "mod":
      return "module";
    case "fn":
      return "function";
    default:
      return raw || "symbol";
  }
}

function splitQualifiedName(qualified: string): {
  readonly name: string;
  readonly containerName: string;
} {
  const colonIdx = qualified.lastIndexOf("::");
  const rhs = colonIdx >= 0 ? qualified.slice(colonIdx + 2) : qualified;
  const modPrefix = colonIdx >= 0 ? qualified.slice(0, colonIdx) : "";
  const dotIdx = rhs.lastIndexOf(".");
  if (dotIdx >= 0) {
    const cls = rhs.slice(0, dotIdx);
    return {
      name: rhs.slice(dotIdx + 1),
      containerName: modPrefix.length > 0 ? `${modPrefix}::${cls}` : cls,
    };
  }
  return { name: rhs, containerName: modPrefix };
}

function runWingboxCli(
  workspaceRoot: string,
  args: readonly string[],
  wingboxBin?: string,
): Result<RefactorError, string> {
  const bin = resolveWingboxBin({ override: wingboxBin });
  if (bin === null) {
    return Err({
      kind: "ExternalToolError",
      message: "wingbox binary not found on PATH or via AILERON_IDE_WINGBOX_BIN.",
    });
  }

  const indexPath = join(workspaceRoot, ".wingbox", "index.sexp");
  if (!existsSync(indexPath)) {
    return Err({
      kind: "ExternalToolError",
      message: "Wingbox index not found (.wingbox/index.sexp); run 'wingbox build' first.",
    });
  }

  try {
    const stdout = execFileSync(bin, [...args], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: WINGBOX_QUERY_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return Ok(stdout);
  } catch (err) {
    if (isRecord(err)) {
      const stdout = err["stdout"];
      if (typeof stdout === "string" && stdout.trim().length > 0) {
        return Ok(stdout);
      }
      if (Buffer.isBuffer(stdout)) {
        const text = stdout.toString("utf8");
        if (text.trim().length > 0) return Ok(text);
      }
      const stderr = err["stderr"];
      const stderrText =
        typeof stderr === "string"
          ? stderr.trim()
          : Buffer.isBuffer(stderr)
            ? stderr.toString("utf8").trim()
            : "";
      return Err({
        kind: "ExternalToolError",
        message: stderrText || `wingbox ${args[0] ?? ""} failed.`,
      });
    }
    return Err({
      kind: "ExternalToolError",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function readWorkspaceFileSafe(workspaceRoot: string, relPath: string): string | undefined {
  const norm = normalizePosixRelPath(relPath);
  if (norm.length === 0 || norm.startsWith("..")) return undefined;
  const abs = join(workspaceRoot, norm);
  try {
    if (!existsSync(abs)) return undefined;
    return readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

function computeLineOffsets(text: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function getLineSlice(text: string, lineNumber: number): {
  readonly lineStart: number;
  readonly lineText: string;
} | undefined {
  const starts = computeLineOffsets(text);
  if (lineNumber < 1 || lineNumber > starts.length) return undefined;
  const lineStart = starts[lineNumber - 1]!;
  const nextStart = starts[lineNumber] ?? text.length;
  const lineText = text.slice(lineStart, nextStart).replace(/\r?\n$/, "");
  return { lineStart, lineText };
}

function findWholeIdentifierColumnsOnLine(lineText: string, ident: string): readonly number[] {
  if (ident.length === 0) return [];
  const cols: number[] = [];
  let idx = 0;
  while (idx <= lineText.length - ident.length) {
    const found = lineText.indexOf(ident, idx);
    if (found < 0) break;
    const before = found > 0 ? lineText[found - 1] : undefined;
    const after = found + ident.length < lineText.length ? lineText[found + ident.length] : undefined;
    if (!isIdentifierChar(before) && !isIdentifierChar(after)) {
      cols.push(found + 1);
    }
    idx = found + 1;
  }
  return cols;
}

// ---------- 1. Polyglot Workspace Symbols ----------

function parseStringArrayField(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function formatSymbolSignatureFromMetadata(
  record: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof record["signature"] === "string" && record["signature"].trim().length > 0) {
    return record["signature"].trim();
  }
  const parts: string[] = [];
  const bases = parseStringArrayField(record["bases"]);
  if (bases.length > 0) {
    parts.push(`extends ${bases.join(", ")}`);
  }
  const methods = parseStringArrayField(record["methods"]);
  if (methods.length > 0) {
    parts.push(`methods: ${methods.slice(0, 8).join(", ")}`);
  }
  const members = record["members"];
  if (Array.isArray(members) && members.length > 0 && methods.length === 0) {
    const names = members
      .map((m) =>
        typeof m === "string"
          ? m
          : isRecord(m) && typeof m["signature"] === "string"
            ? m["signature"]
            : isRecord(m) && typeof m["name"] === "string"
              ? m["name"]
              : "",
      )
      .filter((s) => s.length > 0);
    if (names.length > 0) {
      parts.push(`members: ${names.slice(0, 8).join(", ")}`);
    }
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function normalizeWingboxReportedFile(rawFile: string, workspaceRoot?: string): string {
  const trimmed = rawFile.trim();
  if (trimmed.length === 0) return "";
  if (isAbsolute(trimmed) && workspaceRoot !== undefined) {
    const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
    let canonicalTarget = trimmed;
    try {
      canonicalTarget = realpathSync(trimmed);
    } catch {
      // keep raw absolute path
    }
    return normalizePosixRelPath(relative(canonicalRoot, canonicalTarget));
  }
  return normalizePosixRelPath(trimmed);
}

function parseSexpSymbolLine(line: string, workspaceRoot?: string): WorkspaceSymbolItem | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return null;

  const fnMatch =
    /^\(fn-def\s+"([^"]+)"\s+:line\s+(\d+)\s+:lang\s+\S+\s+:file\s+"([^"]+)"(?:\s+:kind\s+(\S+))?/.exec(
      trimmed,
    );
  if (fnMatch !== null) {
    const { name, containerName } = splitQualifiedName(fnMatch[1]!);
    const relPath = normalizeWingboxReportedFile(fnMatch[3]!, workspaceRoot);
    if (isProtectedOrExternalRelPath(relPath)) return null;
    return {
      name,
      kind: normalizeSymbolKind(fnMatch[4] ?? "function"),
      relPath,
      line: Number(fnMatch[2]!),
      column: 1,
      containerName,
    };
  }

  const typeMatch =
    /^\(type-def\s+(\S+)\s+"([^"]+)"\s+:line\s+(\d+)\s+:lang\s+\S+\s+:file\s+"([^"]+)"/.exec(
      trimmed,
    );
  if (typeMatch !== null) {
    const { name, containerName } = splitQualifiedName(typeMatch[2]!);
    const relPath = normalizeWingboxReportedFile(typeMatch[4]!, workspaceRoot);
    if (isProtectedOrExternalRelPath(relPath)) return null;
    const methodsMatch = /\(:methods\s+([^)]+)\)/.exec(trimmed);
    const signature =
      methodsMatch?.[1] !== undefined
        ? `methods: ${methodsMatch[1].trim().split(/\s+/).slice(0, 8).join(", ")}`
        : undefined;
    return {
      name,
      kind: normalizeSymbolKind(typeMatch[1]!),
      relPath,
      line: Number(typeMatch[3]!),
      column: 1,
      containerName,
      ...(signature !== undefined ? { signature } : {}),
    };
  }

  return null;
}

/**
 * Pure parser for `wingbox find_type` and `wingbox find_function` outputs
 * (supporting both `--json` and `--sexp` formats).
 */
export function parseWingboxSymbolsOutput(
  output: string,
  workspaceRoot?: string,
): readonly WorkspaceSymbolItem[] {
  const trimmed = output.trim();
  if (trimmed.length === 0) return [];

  const items: WorkspaceSymbolItem[] = [];

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const records: Readonly<Record<string, unknown>>[] = [];

      if (Array.isArray(parsed)) {
        for (const el of parsed) {
          if (isRecord(el)) records.push(el);
        }
      } else if (isRecord(parsed)) {
        for (const key of ["facts", "symbols", "types", "functions", "results"]) {
          const arr = parsed[key];
          if (Array.isArray(arr)) {
            for (const el of arr) {
              if (isRecord(el)) records.push(el);
            }
          }
        }
      }

      for (const rec of records) {
        const fact = typeof rec["fact"] === "string" ? rec["fact"] : "";
        if (fact === "error" || fact === "no-match") continue;

        const args = Array.isArray(rec["args"]) ? rec["args"] : [];
        let rawQualified = "";
        let rawKind = "";

        if (fact === "type-def") {
          rawKind = typeof args[0] === "string" ? args[0] : typeof rec["kind"] === "string" ? rec["kind"] : "type";
          rawQualified = typeof args[1] === "string" ? args[1] : typeof rec["name"] === "string" ? rec["name"] : "";
        } else if (fact === "fn-def") {
          rawKind = typeof rec["kind"] === "string" ? rec["kind"] : "function";
          rawQualified = typeof args[0] === "string" ? args[0] : typeof rec["name"] === "string" ? rec["name"] : "";
        } else if (typeof rec["name"] === "string") {
          rawQualified = rec["name"];
          rawKind = typeof rec["kind"] === "string" ? rec["kind"] : "symbol";
        }

        const file =
          typeof rec["file"] === "string"
            ? normalizeWingboxReportedFile(rec["file"], workspaceRoot)
            : "";
        const line = typeof rec["line"] === "number" && rec["line"] >= 1 ? rec["line"] : 1;
        const column = typeof rec["column"] === "number" && rec["column"] >= 1 ? rec["column"] : 1;

        if (rawQualified.length === 0 || file.length === 0 || isProtectedOrExternalRelPath(file)) {
          continue;
        }

        const { name, containerName } = splitQualifiedName(rawQualified);
        const signature = formatSymbolSignatureFromMetadata(rec);
        items.push({
          name,
          kind: normalizeSymbolKind(rawKind),
          relPath: file,
          line,
          column,
          containerName:
            typeof rec["containerName"] === "string" ? rec["containerName"] : containerName,
          ...(signature !== undefined ? { signature } : {}),
        });
      }

      return items;
    } catch {
      // Fall through to sexp parser below
    }
  }

  for (const line of trimmed.split("\n")) {
    const item = parseSexpSymbolLine(line, workspaceRoot);
    if (item !== null) {
      items.push(item);
    }
  }
  return items;
}

export function findPolyglotSymbols(
  workspaceRoot: string,
  query: string,
  wingboxBin?: string,
): Result<RefactorError, readonly WorkspaceSymbolItem[]> {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return Ok([]);
  }

  const collected: WorkspaceSymbolItem[] = [];
  let firstError: RefactorError | null = null;
  let anySucceeded = false;

  for (const cmd of ["find_type", "find_function"] as const) {
    const jsonRes = runWingboxCli(workspaceRoot, [cmd, trimmed, "--json"], wingboxBin);
    if (jsonRes.tag === "Ok") {
      anySucceeded = true;
      const parsed = parseWingboxSymbolsOutput(jsonRes.value, workspaceRoot);
      if (parsed.length > 0) {
        collected.push(...parsed);
      } else if (!jsonRes.value.trim().startsWith("{")) {
        // Explicit sexp fallback if wingbox didn't output JSON
        const sexpRes = runWingboxCli(workspaceRoot, [cmd, trimmed, "--sexp"], wingboxBin);
        if (sexpRes.tag === "Ok") {
          collected.push(...parseWingboxSymbolsOutput(sexpRes.value, workspaceRoot));
        }
      }
    } else if (firstError === null) {
      firstError = jsonRes.error;
    }
  }

  if (!anySucceeded && firstError !== null) {
    return Err(firstError);
  }

  const dedup = new Map<string, WorkspaceSymbolItem>();
  for (const item of collected) {
    const key = `${item.relPath}:${item.line}:${item.name}:${item.kind}`;
    if (!dedup.has(key)) {
      dedup.set(key, item);
    }
  }

  const sorted = [...dedup.values()].sort((a, b) => {
    const fDiff = a.relPath.localeCompare(b.relPath);
    if (fDiff !== 0) return fDiff;
    return a.line !== b.line ? a.line - b.line : a.name.localeCompare(b.name);
  });

  return Ok(sorted);
}

// ---------- 2. Polyglot Symbol Usages ----------

/**
 * Pure parser for `wingbox usages <symbol> --json` (and `--sexp` fallback).
 */
export function parseWingboxUsagesOutput(
  output: string,
  symbol: string,
  readFileText?: (relPath: string) => string | undefined,
  workspaceRoot?: string,
): Result<RefactorError, readonly SymbolUsageItem[]> {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return Ok([]);
  }

  const shortName = extractShortSymbolName(symbol);

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return Err({
        kind: "ExternalToolError",
        message: `Failed parsing wingbox usages JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    if (!isRecord(parsed)) {
      return Err({ kind: "ExternalToolError", message: "Unexpected wingbox usages JSON shape." });
    }

    const usagesObj = isRecord(parsed["usages"]) ? parsed["usages"] : parsed;
    const errCode = typeof usagesObj["error"] === "string" ? usagesObj["error"] : undefined;

    if (errCode === "no-match") {
      return Err({
        kind: "SymbolNotFound",
        message: `Symbol '${symbol}' not found in Wingbox graph.`,
      });
    }
    if (errCode === "ambiguous") {
      const rawCandidates = Array.isArray(usagesObj["candidates"]) ? usagesObj["candidates"] : [];
      const candidates: string[] = [];
      for (const c of rawCandidates) {
        if (isRecord(c) && typeof c["target"] === "string") {
          candidates.push(c["target"]);
        } else if (isRecord(c) && typeof c["file"] === "string") {
          candidates.push(`${c["file"]}::${shortName}`);
        }
      }
      return Err({
        kind: "AmbiguousSymbol",
        message: `Symbol '${symbol}' is ambiguous across ${candidates.length} definitions: ${candidates.join(", ")}.`,
        candidates,
      });
    }

    const defFile =
      typeof usagesObj["file"] === "string"
        ? normalizeWingboxReportedFile(usagesObj["file"], workspaceRoot)
        : "";
    const defLine =
      typeof usagesObj["line"] === "number" && usagesObj["line"] >= 1 ? usagesObj["line"] : 0;
    const defCol =
      typeof usagesObj["column"] === "number" && usagesObj["column"] >= 1
        ? usagesObj["column"]
        : undefined;
    const resolvedShort =
      typeof usagesObj["symbol"] === "string" && usagesObj["symbol"].trim().length > 0
        ? extractShortSymbolName(usagesObj["symbol"])
        : shortName;

    const rawRows = Array.isArray(usagesObj["rows"]) ? usagesObj["rows"] : [];
    const results: SymbolUsageItem[] = [];
    const seen = new Set<string>();
    let hasDefRow = false;

    for (const row of rawRows) {
      if (!isRecord(row)) continue;
      const relPath =
        typeof row["file"] === "string"
          ? normalizeWingboxReportedFile(row["file"], workspaceRoot)
          : "";
      const line = typeof row["line"] === "number" && row["line"] >= 1 ? row["line"] : 0;
      const column = typeof row["column"] === "number" && row["column"] >= 1 ? row["column"] : 0;
      const kind = typeof row["kind"] === "string" ? row["kind"] : "";
      if (relPath.length === 0 || line === 0 || column === 0 || isProtectedOrExternalRelPath(relPath)) {
        continue;
      }

      const rawEndCol =
        typeof row["end_col"] === "number"
          ? row["end_col"]
          : typeof row["endColumn"] === "number"
            ? row["endColumn"]
            : undefined;
      const endColumn =
        rawEndCol !== undefined && rawEndCol > column ? rawEndCol : column + resolvedShort.length;

      const isDef = kind === "definition" || kind === "def" || (relPath === defFile && line === defLine);
      if (isDef && relPath === defFile && line === defLine) {
        hasDefRow = true;
      }

      const text = readFileText?.(relPath);
      const lineText = text !== undefined ? getLineSlice(text, line)?.lineText ?? "" : "";
      const key = `${relPath}:${line}:${column}`;
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({
        relPath,
        line,
        column,
        endColumn,
        isDefinition: isDef,
        lineText,
      });
    }

    // Include definition site from header if Wingbox rows only listed call/use sites
    if (
      !hasDefRow &&
      defFile.length > 0 &&
      defLine >= 1 &&
      !isProtectedOrExternalRelPath(defFile)
    ) {
      const text = readFileText?.(defFile);
      const slice = text !== undefined ? getLineSlice(text, defLine) : undefined;
      let col = defCol;
      if (col === undefined && slice !== undefined) {
        const cols = findWholeIdentifierColumnsOnLine(slice.lineText, resolvedShort);
        if (cols.length === 1) {
          col = cols[0];
        }
      }
      if (col !== undefined) {
        const key = `${defFile}:${defLine}:${col}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            relPath: defFile,
            line: defLine,
            column: col,
            endColumn: col + resolvedShort.length,
            isDefinition: true,
            lineText: slice?.lineText ?? "",
          });
        }
      }
    }

    results.sort((a, b) => {
      const fDiff = a.relPath.localeCompare(b.relPath);
      if (fDiff !== 0) return fDiff;
      return a.line !== b.line ? a.line - b.line : a.column - b.column;
    });

    return Ok(results);
  }

  // S-expression fallback: (use "file" :line N :col M :kind ...)
  const results: SymbolUsageItem[] = [];
  const seen = new Set<string>();
  const useRe = /\(use\s+"([^"]+)"\s+:line\s+(\d+)\s+:col(?:umn)?\s+(\d+)(?:\s+:end-col\s+(\d+))?(?:\s+:kind\s+(\S+))?/g;
  let m: RegExpExecArray | null;
  while ((m = useRe.exec(trimmed)) !== null) {
    const relPath = normalizePosixRelPath(m[1]!);
    const line = Number(m[2]!);
    const column = Number(m[3]!);
    const endCol = m[4] !== undefined ? Number(m[4]) : column + shortName.length;
    const kind = m[5] ?? "";
    if (isProtectedOrExternalRelPath(relPath)) continue;
    const key = `${relPath}:${line}:${column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = readFileText?.(relPath);
    const lineText = text !== undefined ? getLineSlice(text, line)?.lineText ?? "" : "";
    results.push({
      relPath,
      line,
      column,
      endColumn: endCol,
      isDefinition: kind === "definition" || kind === "def",
      lineText,
    });
  }
  return Ok(results);
}

export function findPolyglotUsages(
  workspaceRoot: string,
  symbol: string,
  wingboxBin?: string,
): Result<RefactorError, readonly SymbolUsageItem[]> {
  const trimmed = symbol.trim();
  if (trimmed.length === 0) {
    return Err({ kind: "SymbolNotFound", message: "Symbol name cannot be empty." });
  }

  const cliRes = runWingboxCli(workspaceRoot, ["usages", trimmed, "--json", "--all"], wingboxBin);
  if (cliRes.tag === "Err") return cliRes;

  const fileCache = new Map<string, string | undefined>();
  const readCached = (relPath: string): string | undefined => {
    if (!fileCache.has(relPath)) {
      fileCache.set(relPath, readWorkspaceFileSafe(workspaceRoot, relPath));
    }
    return fileCache.get(relPath);
  };

  return parseWingboxUsagesOutput(cliRes.value, trimmed, readCached, workspaceRoot);
}

// ---------- 3. Polyglot Safe Multi-File Rename ----------

/**
 * Pure multi-file rename planner backed by exact usage positions + whole-identifier verification.
 * Rejects any ambiguous, out-of-bounds, or non-matching span rather than corrupting source files.
 */
export function planPolyglotRenameFromUsages(
  symbol: string,
  newName: string,
  usages: readonly SymbolUsageItem[],
  readFile: (relPath: string) => string | undefined,
): Result<RefactorError, RefactorPlan> {
  if (!isValidPolyglotIdentifier(newName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: newName,
      message: `'${newName}' is not a valid identifier.`,
    });
  }

  const oldName = extractShortSymbolName(symbol);
  if (!isValidPolyglotIdentifier(oldName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: oldName,
      message: `'${oldName}' is not a valid renameable identifier.`,
    });
  }
  if (oldName === newName) {
    return Err({
      kind: "NoApplicableFix",
      message: `Symbol is already named '${newName}'.`,
    });
  }
  if (usages.length === 0) {
    return Err({
      kind: "SymbolNotFound",
      message: `No usage locations found for '${symbol}'.`,
    });
  }

  const byFile = new Map<string, TextSpanEdit[]>();
  const fileTexts = new Map<string, string>();
  const seenOffsets = new Set<string>();

  for (const usage of usages) {
    const relPath = normalizePosixRelPath(usage.relPath);
    if (isProtectedOrExternalRelPath(relPath)) {
      return Err({
        kind: "ProtectedPath",
        relPath,
        message: `Refusing to rename inside protected/external path '${relPath}'.`,
      });
    }

    let text = fileTexts.get(relPath);
    if (text === undefined) {
      const loaded = readFile(relPath);
      if (loaded === undefined) {
        return Err({
          kind: "FileNotFound",
          relPath,
          message: `Cannot read '${relPath}' to verify rename span.`,
        });
      }
      text = loaded;
      fileTexts.set(relPath, text);
    }

    const slice = getLineSlice(text, usage.line);
    if (slice === undefined) {
      return Err({
        kind: "InvalidSpan",
        message: `Line ${usage.line} out of bounds in '${relPath}'.`,
      });
    }

    if (usage.endColumn > usage.column && usage.endColumn - usage.column !== oldName.length) {
      return Err({
        kind: "InvalidSpan",
        message: `Span length mismatch at ${relPath}:${usage.line}:${usage.column}-${usage.endColumn} for '${oldName}'.`,
      });
    }

    const zeroCol = usage.column - 1;
    const offset = slice.lineStart + zeroCol;
    const actual = text.slice(offset, offset + oldName.length);
    const charBefore = offset > 0 ? text[offset - 1] : undefined;
    const charAfter =
      offset + oldName.length < text.length ? text[offset + oldName.length] : undefined;

    if (actual !== oldName || isIdentifierChar(charBefore) || isIdentifierChar(charAfter)) {
      return Err({
        kind: "InvalidSpan",
        message: `Exact whole-identifier verification failed at ${relPath}:${usage.line}:${usage.column}: expected '${oldName}', found '${actual}'.`,
      });
    }

    const offsetKey = `${relPath}:${offset}`;
    if (seenOffsets.has(offsetKey)) continue;
    seenOffsets.add(offsetKey);

    const edits = byFile.get(relPath) ?? [];
    edits.push({
      start: offset,
      length: oldName.length,
      newText: newName,
    });
    byFile.set(relPath, edits);
  }

  const files: FileTextEdit[] = [];
  let totalEdits = 0;

  for (const [relPath, edits] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const text = fileTexts.get(relPath)!;
    const validated = applyFileTextEdits(text, edits);
    if (validated.tag === "Err") return validated;
    files.push({ relPath, edits });
    totalEdits += edits.length;
  }

  return Ok({
    action: "rename",
    description: `Rename '${oldName}' to '${newName}'`,
    files,
    summary: `Rename '${oldName}' -> '${newName}' (${totalEdits} verified occurrence${totalEdits === 1 ? "" : "s"} across ${files.length} file${files.length === 1 ? "" : "s"})`,
  });
}

export function planPolyglotRename(
  workspaceRoot: string,
  symbol: string,
  newName: string,
  wingboxBin?: string,
): Result<RefactorError, RefactorPlan> {
  const usagesRes = findPolyglotUsages(workspaceRoot, symbol, wingboxBin);
  if (usagesRes.tag === "Err") return usagesRes;

  const cache = new Map<string, string | undefined>();
  const readCached = (relPath: string): string | undefined => {
    if (!cache.has(relPath)) {
      cache.set(relPath, readWorkspaceFileSafe(workspaceRoot, relPath));
    }
    return cache.get(relPath);
  };

  return planPolyglotRenameFromUsages(symbol, newName, usagesRes.value, readCached);
}

// ---------- 4. Polyglot Interface / Trait / Protocol Stub Implementation ----------

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchingBrace(text: string, openBraceIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      continue;
    }
    if (ch === "'") {
      // Avoid confusing Rust lifetimes `'a` with char literals
      if (next !== undefined && text[i + 2] === "'") {
        inSingle = true;
      }
      continue;
    }

    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// --- 4a. Python Protocol / ABC ---

interface PythonMethodSig {
  readonly isAsync: boolean;
  readonly name: string;
  readonly header: string;
}

function extractPythonClassBlock(
  source: string,
  className: string,
): {
  readonly headerLineIndex: number;
  readonly startOffset: number;
  readonly bodyStartOffset: number;
  readonly endOffset: number;
  readonly baseIndent: number;
  readonly isProtocol: boolean;
  readonly bases: string;
} | null {
  const lines = source.split("\n");
  const starts = computeLineOffsets(source);
  const classRe = new RegExp(`^([ \\t]*)class\\s+${escapeRegex(className)}\\b(?:\\(([^)]*)\\))?\\s*:`);

  for (let i = 0; i < lines.length; i += 1) {
    const m = classRe.exec(lines[i]!);
    if (m === null) continue;
    const baseIndent = m[1]!.length;
    const bases = m[2] ?? "";
    const isProtocol = /\bProtocol\b/.test(bases);
    const startOffset = starts[i]!;
    const bodyStartOffset = starts[i + 1] ?? source.length;

    let endLine = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]!;
      if (line.trim().length === 0 || line.trim().startsWith("#")) continue;
      const indent = /^([ \t]*)/.exec(line)?.[1]?.length ?? 0;
      if (indent <= baseIndent) {
        endLine = j;
        break;
      }
    }
    const endOffset = endLine < starts.length ? starts[endLine]! : source.length;
    return {
      headerLineIndex: i,
      startOffset,
      bodyStartOffset,
      endOffset,
      baseIndent,
      isProtocol,
      bases,
    };
  }
  return null;
}

function parsePythonInterfaceMethods(
  interfaceSource: string,
  interfaceName: string,
): readonly PythonMethodSig[] | null {
  const block = extractPythonClassBlock(interfaceSource, interfaceName);
  if (block === null) return null;

  const bodyText = interfaceSource.slice(block.bodyStartOffset, block.endOffset);
  const lines = bodyText.split("\n");
  const methods: PythonMethodSig[] = [];
  let sawAbstractDecorator = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("@")) {
      if (trimmed.includes("abstractmethod")) {
        sawAbstractDecorator = true;
      }
      continue;
    }

    const defMatch = /^(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (defMatch !== null) {
      const isAsync = defMatch[1] !== undefined;
      const name = defMatch[2]!;
      let sigLines = trimmed;
      let j = i;
      while (!/:\s*(?:#.*)?$/.test(sigLines) && !/:\s*(?:\.\.\.|pass)\s*$/.test(sigLines) && j + 1 < lines.length) {
        j += 1;
        sigLines = `${sigLines} ${lines[j]!.trim()}`;
      }
      i = j;

      // Strip inline `...` or `pass` after colon
      const cleanHeader = sigLines
        .replace(/:\s*(?:\.\.\.|pass)\s*(?:#.*)?$/, ":")
        .replace(/\s+#.*$/, "")
        .replace(/\s+/g, " ")
        .trim();

      // Check if body is abstract (`...` or `pass` or `raise NotImplementedError`)
      const nextNonEmpty = lines
        .slice(i + 1)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("#"));
      const hasAbstractBody =
        /:\s*(?:\.\.\.|pass)\s*$/.test(sigLines) ||
        nextNonEmpty === "..." ||
        nextNonEmpty === "pass" ||
        (nextNonEmpty !== undefined && nextNonEmpty.startsWith("raise NotImplementedError"));

      const includeMethod =
        block.isProtocol || sawAbstractDecorator || hasAbstractBody;
      if (includeMethod && !(name === "__init__" && !sawAbstractDecorator)) {
        methods.push({ isAsync, name, header: cleanHeader });
      }
      sawAbstractDecorator = false;
    } else {
      sawAbstractDecorator = false;
    }
  }

  return methods;
}

function planPythonImplement(
  targetRelPath: string,
  targetText: string,
  interfaceName: string,
  interfaceSource: string,
): Result<RefactorError, RefactorPlan> {
  const ifaceMethods = parsePythonInterfaceMethods(interfaceSource, interfaceName);
  if (ifaceMethods === null) {
    return Err({
      kind: "SymbolNotFound",
      message: `Python Protocol/ABC '${interfaceName}' not found.`,
    });
  }
  if (ifaceMethods.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `No abstract/protocol methods found on '${interfaceName}'.`,
    });
  }

  // Locate target class inheriting interfaceName, or fallback to last non-interface class
  const classMatches = [...targetText.matchAll(/^([ \t]*)class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?\s*:/gm)];
  let targetClassName: string | undefined;
  for (const m of classMatches) {
    const clsName = m[2]!;
    const bases = m[3] ?? "";
    if (clsName !== interfaceName && new RegExp(`\\b${escapeRegex(interfaceName)}\\b`).test(bases)) {
      targetClassName = clsName;
      break;
    }
  }
  if (targetClassName === undefined) {
    const fallback = classMatches.find((m) => m[2] !== interfaceName);
    targetClassName = fallback?.[2];
  }
  if (targetClassName === undefined) {
    return Err({
      kind: "SymbolNotFound",
      message: `No implementing Python class found in '${targetRelPath}'.`,
    });
  }

  const block = extractPythonClassBlock(targetText, targetClassName);
  if (block === null) {
    return Err({ kind: "SymbolNotFound", message: `Class '${targetClassName}' block not found.` });
  }

  const bodyText = targetText.slice(block.bodyStartOffset, block.endOffset);
  const existingNames = new Set<string>();
  for (const m of bodyText.matchAll(/^[ \t]*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)) {
    existingNames.add(m[1]!);
  }

  const missing = ifaceMethods.filter((m) => !existingNames.has(m.name));
  if (missing.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `Class '${targetClassName}' already implements all methods of '${interfaceName}'.`,
    });
  }

  const indentUnit = " ".repeat(block.baseIndent + 4);
  const bodyIndent = " ".repeat(block.baseIndent + 8);
  const stubs = missing
    .map(
      (m) =>
        `${indentUnit}${m.header}\n${bodyIndent}raise NotImplementedError("TODO: implement ${m.name}")\n`,
    )
    .join("\n");

  const edits: TextSpanEdit[] = [];
  const passOnlyMatch = /^([ \t]*(?:pass|\.\.\.)[ \t]*\r?\n?)$/.exec(bodyText.trimStart());
  if (passOnlyMatch !== null && bodyText.trim() === passOnlyMatch[1]!.trim()) {
    const passIdx = bodyText.indexOf(passOnlyMatch[1]!.trim());
    edits.push({
      start: block.bodyStartOffset + passIdx,
      length: passOnlyMatch[1]!.trim().length,
      newText: stubs.trimStart().trimEnd(),
    });
  } else {
    const trimmedBodyEnd = bodyText.trimEnd().length;
    const insertAt = block.bodyStartOffset + trimmedBodyEnd;
    const prefix = trimmedBodyEnd > 0 ? "\n\n" : "\n";
    edits.push({
      start: insertAt,
      length: 0,
      newText: `${prefix}${stubs.trimEnd()}\n`,
    });
  }

  const check = applyFileTextEdits(targetText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "implement",
    description: `Implement Python '${interfaceName}' methods on '${targetClassName}'`,
    files: [{ relPath: targetRelPath, edits }],
    summary: `Implement ${missing.length} method${missing.length === 1 ? "" : "s"} of '${interfaceName}' on '${targetClassName}' in ${targetRelPath}`,
  });
}

// --- 4b. Go interface ---

interface GoMethodSig {
  readonly name: string;
  readonly signature: string;
}

function parseGoInterfaceMethods(
  interfaceSource: string,
  interfaceName: string,
): readonly GoMethodSig[] | null {
  const re = new RegExp(`\\btype\\s+${escapeRegex(interfaceName)}\\s+interface\\s*\\{`);
  const m = re.exec(interfaceSource);
  if (m === null) return null;

  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingBrace(interfaceSource, openIdx);
  if (closeIdx < 0) return null;

  const body = interfaceSource.slice(openIdx + 1, closeIdx);
  const methods: GoMethodSig[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (line.length === 0) continue;
    const sigMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(\([\s\S]*)$/.exec(line);
    if (sigMatch !== null) {
      methods.push({
        name: sigMatch[1]!,
        signature: `${sigMatch[1]!}${sigMatch[2]!}`,
      });
    }
  }
  return methods;
}

function planGoImplement(
  targetRelPath: string,
  targetText: string,
  interfaceName: string,
  interfaceSource: string,
): Result<RefactorError, RefactorPlan> {
  const methods = parseGoInterfaceMethods(interfaceSource, interfaceName);
  if (methods === null) {
    return Err({ kind: "SymbolNotFound", message: `Go interface '${interfaceName}' not found.` });
  }
  if (methods.length === 0) {
    return Err({ kind: "NoApplicableFix", message: `Go interface '${interfaceName}' has no methods.` });
  }

  const structMatch = /\btype\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\s*\{/.exec(targetText);
  if (structMatch === null) {
    return Err({
      kind: "SymbolNotFound",
      message: `No Go struct found in '${targetRelPath}' to implement '${interfaceName}'.`,
    });
  }
  const structName = structMatch[1]!;

  const existingRe = new RegExp(
    `\\bfunc\\s*\\(\\s*[A-Za-z_][A-Za-z0-9_]*\\s+\\*?${escapeRegex(structName)}\\s*\\)\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\(`,
    "g",
  );
  const existing = new Set<string>();
  let em: RegExpExecArray | null;
  while ((em = existingRe.exec(targetText)) !== null) {
    existing.add(em[1]!);
  }

  const missing = methods.filter((m) => !existing.has(m.name));
  if (missing.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `Struct '${structName}' already implements all methods of '${interfaceName}'.`,
    });
  }

  const stubs = missing
    .map(
      (m) =>
        `func (r *${structName}) ${m.signature} {\n\tpanic("TODO: implement ${m.name}")\n}`,
    )
    .join("\n\n");

  const prefix = targetText.endsWith("\n\n") ? "" : targetText.endsWith("\n") ? "\n" : "\n\n";
  const edits: TextSpanEdit[] = [
    {
      start: targetText.length,
      length: 0,
      newText: `${prefix}${stubs}\n`,
    },
  ];

  const check = applyFileTextEdits(targetText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "implement",
    description: `Implement Go interface '${interfaceName}' on '*${structName}'`,
    files: [{ relPath: targetRelPath, edits }],
    summary: `Implement ${missing.length} method${missing.length === 1 ? "" : "s"} of '${interfaceName}' on '*${structName}' in ${targetRelPath}`,
  });
}

// --- 4c. C# interface ---

interface CSharpMemberSig {
  readonly kind: "method" | "property";
  readonly name: string;
  readonly signature: string;
}

function parseCSharpInterfaceMembers(
  interfaceSource: string,
  interfaceName: string,
): readonly CSharpMemberSig[] | null {
  const re = new RegExp(`\\binterface\\s+${escapeRegex(interfaceName)}\\b[^{]*\\{`);
  const m = re.exec(interfaceSource);
  if (m === null) return null;

  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingBrace(interfaceSource, openIdx);
  if (closeIdx < 0) return null;

  const body = interfaceSource.slice(openIdx + 1, closeIdx);
  const members: CSharpMemberSig[] = [];

  for (const rawLine of body.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (line.length === 0 || line.startsWith("[")) continue;

    const methodMatch = /^(?:public\s+)?([\w<>?,\s.\[\]]+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))\s*;$/.exec(
      line,
    );
    if (methodMatch !== null) {
      members.push({
        kind: "method",
        name: methodMatch[2]!,
        signature: `${methodMatch[1]!.trim()} ${methodMatch[2]!}${methodMatch[3]!}`,
      });
      continue;
    }

    const propMatch = /^(?:public\s+)?([\w<>?,\s.\[\]]+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\{[^}]+\})$/.exec(
      line,
    );
    if (propMatch !== null) {
      members.push({
        kind: "property",
        name: propMatch[2]!,
        signature: `${propMatch[1]!.trim()} ${propMatch[2]!} ${propMatch[3]!}`,
      });
    }
  }
  return members;
}

function planCSharpImplement(
  targetRelPath: string,
  targetText: string,
  interfaceName: string,
  interfaceSource: string,
): Result<RefactorError, RefactorPlan> {
  const members = parseCSharpInterfaceMembers(interfaceSource, interfaceName);
  if (members === null) {
    return Err({ kind: "SymbolNotFound", message: `C# interface '${interfaceName}' not found.` });
  }
  if (members.length === 0) {
    return Err({ kind: "NoApplicableFix", message: `C# interface '${interfaceName}' has no members.` });
  }

  const implClassRe = new RegExp(
    `\\bclass\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*:[^{]*\\b${escapeRegex(interfaceName)}\\b[^{]*\\{`,
  );
  const classMatch = implClassRe.exec(targetText) ?? /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/.exec(targetText);
  if (classMatch === null) {
    return Err({
      kind: "SymbolNotFound",
      message: `No C# class found in '${targetRelPath}' to implement '${interfaceName}'.`,
    });
  }
  const className = classMatch[1]!;
  const openIdx = classMatch.index + classMatch[0].length - 1;
  const closeIdx = findMatchingBrace(targetText, openIdx);
  if (closeIdx < 0) {
    return Err({ kind: "InvalidSpan", message: `Unclosed class brace for '${className}'.` });
  }

  const classBody = targetText.slice(openIdx + 1, closeIdx);
  const missing = members.filter(
    (mem) => !new RegExp(`\\b${escapeRegex(mem.name)}\\b\\s*[({]`).test(classBody),
  );
  if (missing.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `Class '${className}' already implements all members of '${interfaceName}'.`,
    });
  }

  const lineStartIdx = targetText.lastIndexOf("\n", closeIdx) + 1;
  const classIndent = /^([ \t]*)/.exec(targetText.slice(lineStartIdx, closeIdx))?.[1] ?? "";
  const memberIndent = `${classIndent}    `;
  const innerIndent = `${memberIndent}    `;

  const stubs = missing
    .map((mem) =>
      mem.kind === "property"
        ? `${memberIndent}public ${mem.signature}`
        : `${memberIndent}public ${mem.signature}\n${memberIndent}{\n${innerIndent}throw new NotImplementedException("TODO: implement ${mem.name}");\n${memberIndent}}`,
    )
    .join("\n\n");

  const prefix = classBody.trim().length > 0 ? "\n" : "\n";
  const edits: TextSpanEdit[] = [
    {
      start: closeIdx,
      length: 0,
      newText: `${prefix}${stubs}\n${classIndent}`,
    },
  ];

  const check = applyFileTextEdits(targetText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "implement",
    description: `Implement C# interface '${interfaceName}' on '${className}'`,
    files: [{ relPath: targetRelPath, edits }],
    summary: `Implement ${missing.length} member${missing.length === 1 ? "" : "s"} of '${interfaceName}' on '${className}' in ${targetRelPath}`,
  });
}

// --- 4d. Rust trait ---

interface RustFnSig {
  readonly name: string;
  readonly signature: string;
}

function parseRustTraitMethods(
  traitSource: string,
  traitName: string,
): readonly RustFnSig[] | null {
  const re = new RegExp(`\\btrait\\s+${escapeRegex(traitName)}\\b[^{]*\\{`);
  const m = re.exec(traitSource);
  if (m === null) return null;

  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findMatchingBrace(traitSource, openIdx);
  if (closeIdx < 0) return null;

  const body = traitSource.slice(openIdx + 1, closeIdx);
  const methods: RustFnSig[] = [];

  // Match required trait functions ending with `;` (skip default `{ ... }` methods)
  const fnRe = /((?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\([^)]*\)(?:\s*->\s*[^;{]+)?)\s*([;{])/g;
  let fm: RegExpExecArray | null;
  while ((fm = fnRe.exec(body)) !== null) {
    if (fm[3] === ";") {
      methods.push({
        name: fm[2]!,
        signature: fm[1]!.replace(/\s+/g, " ").trim(),
      });
    }
  }
  return methods;
}

function planRustImplement(
  targetRelPath: string,
  targetText: string,
  traitName: string,
  traitSource: string,
): Result<RefactorError, RefactorPlan> {
  const methods = parseRustTraitMethods(traitSource, traitName);
  if (methods === null) {
    return Err({ kind: "SymbolNotFound", message: `Rust trait '${traitName}' not found.` });
  }
  if (methods.length === 0) {
    return Err({ kind: "NoApplicableFix", message: `Rust trait '${traitName}' has no required methods.` });
  }

  // Case 1: existing `impl <Trait> for <Type> { ... }`
  const implRe = new RegExp(
    `\\bimpl(?:<[^>]*>)?\\s+${escapeRegex(traitName)}(?:<[^>]*>)?\\s+for\\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\\{`,
  );
  const implMatch = implRe.exec(targetText);
  if (implMatch !== null) {
    const typeName = implMatch[1]!;
    const openIdx = implMatch.index + implMatch[0].length - 1;
    const closeIdx = findMatchingBrace(targetText, openIdx);
    if (closeIdx < 0) {
      return Err({ kind: "InvalidSpan", message: `Unclosed impl block for '${typeName}'.` });
    }
    const implBody = targetText.slice(openIdx + 1, closeIdx);
    const missing = methods.filter(
      (fn) => !new RegExp(`\\bfn\\s+${escapeRegex(fn.name)}\\b`).test(implBody),
    );
    if (missing.length === 0) {
      return Err({
        kind: "NoApplicableFix",
        message: `'impl ${traitName} for ${typeName}' already implements all required methods.`,
      });
    }

    const stubs = missing
      .map(
        (fn) => `    ${fn.signature} {\n        todo!("TODO: implement ${fn.name}")\n    }`,
      )
      .join("\n\n");
    const prefix = implBody.trim().length > 0 ? "\n" : "\n";
    const edits: TextSpanEdit[] = [
      {
        start: closeIdx,
        length: 0,
        newText: `${prefix}${stubs}\n`,
      },
    ];
    const check = applyFileTextEdits(targetText, edits);
    if (check.tag === "Err") return check;

    return Ok({
      action: "implement",
      description: `Implement Rust trait '${traitName}' for '${typeName}'`,
      files: [{ relPath: targetRelPath, edits }],
      summary: `Implement ${missing.length} method${missing.length === 1 ? "" : "s"} of trait '${traitName}' for '${typeName}' in ${targetRelPath}`,
    });
  }

  // Case 2: append new `impl <Trait> for <Struct/Enum>` block
  const typeMatch = /\b(?:struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(targetText);
  if (typeMatch === null) {
    return Err({
      kind: "SymbolNotFound",
      message: `No Rust struct, enum, or impl block found in '${targetRelPath}' for trait '${traitName}'.`,
    });
  }
  const typeName = typeMatch[1]!;
  const stubs = methods
    .map(
      (fn) => `    ${fn.signature} {\n        todo!("TODO: implement ${fn.name}")\n    }`,
    )
    .join("\n\n");
  const blockText = `impl ${traitName} for ${typeName} {\n${stubs}\n}\n`;
  const prefix = targetText.endsWith("\n\n") ? "" : targetText.endsWith("\n") ? "\n" : "\n\n";

  const edits: TextSpanEdit[] = [
    {
      start: targetText.length,
      length: 0,
      newText: `${prefix}${blockText}`,
    },
  ];
  const check = applyFileTextEdits(targetText, edits);
  if (check.tag === "Err") return check;

  return Ok({
    action: "implement",
    description: `Implement Rust trait '${traitName}' for '${typeName}'`,
    files: [{ relPath: targetRelPath, edits }],
    summary: `Add 'impl ${traitName} for ${typeName}' (${methods.length} method${methods.length === 1 ? "" : "s"}) in ${targetRelPath}`,
  });
}

// --- Pure & Workspace Dispatchers ---

/**
 * Pure polyglot interface/trait/Protocol implementation planner given target & interface source texts.
 */
export function planPolyglotImplementInterfaceFromSources(
  targetRelPath: string,
  targetText: string,
  interfaceName: string,
  interfaceSource: string,
): Result<RefactorError, RefactorPlan> {
  const normTarget = normalizePosixRelPath(targetRelPath);
  if (isProtectedOrExternalRelPath(normTarget)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normTarget,
      message: `Refusing to modify protected path '${normTarget}'.`,
    });
  }

  const ext = extname(normTarget).toLowerCase();
  switch (ext) {
    case ".py":
      return planPythonImplement(normTarget, targetText, interfaceName, interfaceSource);
    case ".go":
      return planGoImplement(normTarget, targetText, interfaceName, interfaceSource);
    case ".cs":
      return planCSharpImplement(normTarget, targetText, interfaceName, interfaceSource);
    case ".rs":
      return planRustImplement(normTarget, targetText, interfaceName, interfaceSource);
    default:
      return Err({
        kind: "UnsupportedLanguage",
        relPath: normTarget,
        message: `Polyglot implement-interface does not support '${ext || normTarget}'.`,
      });
  }
}

function locateInterfaceSourceInWorkspace(
  workspaceRoot: string,
  ext: string,
  interfaceName: string,
  targetAbs: string,
  interfaceFile?: string,
): string | undefined {
  if (interfaceFile !== undefined && interfaceFile.trim().length > 0) {
    const abs = isAbsolute(interfaceFile) ? interfaceFile : join(workspaceRoot, interfaceFile);
    if (existsSync(abs)) {
      return readFileSync(abs, "utf8");
    }
    return undefined;
  }

  const declPattern =
    ext === ".py"
      ? new RegExp(`^\\s*class\\s+${escapeRegex(interfaceName)}\\b`, "m")
      : ext === ".go"
        ? new RegExp(`\\btype\\s+${escapeRegex(interfaceName)}\\s+interface\\b`)
        : ext === ".cs"
          ? new RegExp(`\\binterface\\s+${escapeRegex(interfaceName)}\\b`)
          : new RegExp(`\\btrait\\s+${escapeRegex(interfaceName)}\\b`);

  if (existsSync(targetAbs)) {
    const selfText = readFileSync(targetAbs, "utf8");
    if (declPattern.test(selfText)) {
      return selfText;
    }
  }

  // Bounded workspace scan for matching extension
  const queue: string[] = [workspaceRoot];
  let visitedFiles = 0;
  const maxFiles = 500;

  while (queue.length > 0 && visitedFiles < maxFiles) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_WALK_DIRS.has(entry.name)) {
          queue.push(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== ext) continue;
      visitedFiles += 1;
      const fullPath = join(dir, entry.name);
      if (fullPath === targetAbs) continue;
      try {
        const text = readFileSync(fullPath, "utf8");
        if (declPattern.test(text)) {
          return text;
        }
      } catch {
        continue;
      }
    }
  }

  return undefined;
}

export function planPolyglotImplementInterface(
  workspaceRoot: string,
  targetRelPath: string,
  interfaceName: string,
  interfaceFile?: string,
  tsEngine?: TsEngine,
): Result<RefactorError, RefactorPlan> {
  const normTarget = normalizePosixRelPath(
    isAbsolute(targetRelPath) ? relative(workspaceRoot, targetRelPath) : targetRelPath,
  );
  if (isProtectedOrExternalRelPath(normTarget)) {
    return Err({
      kind: "ProtectedPath",
      relPath: normTarget,
      message: `Refusing to implement interface in protected path '${normTarget}'.`,
    });
  }

  const ext = extname(normTarget).toLowerCase();
  if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
    if (tsEngine !== undefined) {
      return planTsImplementInterface(tsEngine, normTarget, interfaceName);
    }
    const created = TsEngine.create(workspaceRoot);
    if (created.tag === "Err") {
      return Err({ kind: "ExternalToolError", message: created.error.message });
    }
    try {
      return planTsImplementInterface(created.value, normTarget, interfaceName);
    } finally {
      created.value.dispose();
    }
  }

  const targetAbs = join(workspaceRoot, normTarget);
  if (!existsSync(targetAbs)) {
    return Err({
      kind: "FileNotFound",
      relPath: normTarget,
      message: `Target file not found: ${normTarget}`,
    });
  }

  let targetText: string;
  try {
    targetText = readFileSync(targetAbs, "utf8");
  } catch (err) {
    return Err({
      kind: "IoError",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const interfaceSource = locateInterfaceSourceInWorkspace(
    workspaceRoot,
    ext,
    interfaceName,
    targetAbs,
    interfaceFile,
  );
  if (interfaceSource === undefined) {
    return Err({
      kind: "SymbolNotFound",
      message: `Interface/trait '${interfaceName}' definition not found in workspace.`,
    });
  }

  return planPolyglotImplementInterfaceFromSources(
    normTarget,
    targetText,
    interfaceName,
    interfaceSource,
  );
}

// ---------- 5. Unified LSP-First -> Wingbox/AST Fallback Routing ----------

export interface PolyglotLspRoutingOptions {
  readonly lspManager?: LspBackendManager;
  readonly wingboxBin?: string;
  readonly archRules?: ParsedArchRules;
  readonly maxResults?: number;
  readonly line?: number;
  readonly column?: number;
  readonly interfaceFile?: string;
  readonly tsEngine?: TsEngine;
}

export interface PolyglotSymbolTarget {
  readonly relPath?: string;
  readonly symbol?: string;
  readonly line?: number;
  readonly column?: number;
}

function isLspLanguageId(value: string): value is LspLanguageId {
  return (
    value === "go" ||
    value === "python" ||
    value === "rust" ||
    value === "csharp" ||
    value === "cpp"
  );
}

/**
 * Pure helper locating a whole-identifier occurrence of `symbol` inside `text`,
 * returning 1-based `{ line, column }`. Prefers `preferredLine` when specified.
 */
export function resolvePolyglotSymbolPositionInText(
  text: string,
  symbol: string,
  preferredLine?: number,
): { readonly line: number; readonly column: number } | null {
  const shortName = extractShortSymbolName(symbol);
  if (shortName.length === 0) return null;

  if (preferredLine !== undefined && preferredLine >= 1) {
    const slice = getLineSlice(text, preferredLine);
    if (slice !== undefined) {
      const cols = findWholeIdentifierColumnsOnLine(slice.lineText, shortName);
      if (cols.length > 0 && cols[0] !== undefined) {
        return { line: preferredLine, column: cols[0] };
      }
    }
  }

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const cols = findWholeIdentifierColumnsOnLine(lines[i]!, shortName);
    if (cols.length > 0 && cols[0] !== undefined) {
      return { line: i + 1, column: cols[0] };
    }
  }
  return null;
}

function resolveLspTargetPosition(
  workspaceRoot: string,
  target: PolyglotSymbolTarget,
): { readonly relPath: string; readonly line: number; readonly column: number } | null {
  if (target.relPath === undefined || target.relPath.trim().length === 0) {
    return null;
  }
  const normRel = normalizePosixRelPath(
    isAbsolute(target.relPath) ? relative(workspaceRoot, target.relPath) : target.relPath,
  );
  if (isProtectedOrExternalRelPath(normRel)) return null;

  if (
    target.line !== undefined &&
    target.column !== undefined &&
    target.line >= 1 &&
    target.column >= 1
  ) {
    return { relPath: normRel, line: target.line, column: target.column };
  }

  if (target.symbol !== undefined && target.symbol.trim().length > 0) {
    const text = readWorkspaceFileSafe(workspaceRoot, normRel);
    if (text !== undefined) {
      const pos = resolvePolyglotSymbolPositionInText(text, target.symbol, target.line);
      if (pos !== null) {
        return { relPath: normRel, line: pos.line, column: pos.column };
      }
    }
  }
  return null;
}

/**
 * Unified polyglot workspace symbols:
 * try `LspBackendManager` first when enabled and server binary is installed,
 * seamlessly falling back to Wingbox (`find_type` + `find_function`).
 */
export async function findPolyglotSymbolsWithLsp(
  workspaceRoot: string,
  query: string,
  scopePathOrLang?: string,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, readonly WorkspaceSymbolItem[]>> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return Ok([]);

  if (options?.lspManager !== undefined && options.lspManager.isEnabled()) {
    const lang: LspLanguageId | null =
      scopePathOrLang === undefined
        ? null
        : isLspLanguageId(scopePathOrLang)
          ? scopePathOrLang
          : detectLspLanguageForFile(scopePathOrLang);
    if (lang !== null) {
      const lspRes = await options.lspManager.workspaceSymbols(
        lang,
        trimmed,
        options.maxResults ?? 20,
      );
      if (lspRes.tag === "Ok" && lspRes.value.length > 0) {
        return lspRes;
      }
    }
  }

  return findPolyglotSymbols(workspaceRoot, trimmed, options?.wingboxBin);
}

/**
 * Unified polyglot symbol usages:
 * try `LspBackendManager` (`textDocument/references`) first when enabled and available,
 * seamlessly falling back to Wingbox (`usages --json`).
 */
export async function findPolyglotUsagesWithLsp(
  workspaceRoot: string,
  target: PolyglotSymbolTarget,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, readonly SymbolUsageItem[]>> {
  let lspError: RefactorError | null = null;

  if (options?.lspManager !== undefined && options.lspManager.isEnabled()) {
    const resolved = resolveLspTargetPosition(workspaceRoot, target);
    if (resolved !== null && detectLspLanguageForFile(resolved.relPath) !== null) {
      const lspRes = await options.lspManager.references(
        resolved.relPath,
        resolved.line,
        resolved.column,
      );
      if (lspRes.tag === "Ok" && lspRes.value.length > 0) {
        return lspRes;
      }
      if (lspRes.tag === "Err") {
        lspError = lspRes.error;
      }
    }
  }

  const symbol = target.symbol?.trim() ?? "";
  if (symbol.length > 0) {
    return findPolyglotUsages(workspaceRoot, symbol, options?.wingboxBin);
  }

  if (lspError !== null) {
    return Err(lspError);
  }
  return Err({
    kind: "SymbolNotFound",
    message: "No usages found (provide 'symbol' for Wingbox fallback or enable LSP).",
  });
}

/**
 * Unified polyglot smart completions via `LspBackendManager` with `.wingbox/config.yaml` arch filtering.
 */
export async function getPolyglotCompletionsWithLsp(
  workspaceRoot: string,
  relPath: string,
  line: number,
  column: number,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, readonly SmartCompletionItem[]>> {
  const normRel = normalizePosixRelPath(
    isAbsolute(relPath) ? relative(workspaceRoot, relPath) : relPath,
  );
  const lang = detectLspLanguageForFile(normRel);
  if (lang === null) {
    return Err({
      kind: "UnsupportedLanguage",
      relPath: normRel,
      message: `No LSP backend registered for '${normRel}'.`,
    });
  }
  if (options?.lspManager === undefined) {
    return Err({
      kind: "LspUnavailable",
      language: lang,
      message: `No LSP backend manager configured for '${normRel}'.`,
    });
  }
  return options.lspManager.completions(
    normRel,
    line,
    column,
    options.archRules,
    options.maxResults ?? 20,
  );
}

/**
 * Unified polyglot rename:
 * try `LspBackendManager` (`textDocument/rename` -> `RefactorPlan`) first when enabled and available,
 * seamlessly falling back to Wingbox (`usages --json` + verified whole-identifier spans).
 */
export async function planPolyglotRenameWithLsp(
  workspaceRoot: string,
  target: PolyglotSymbolTarget,
  newName: string,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, RefactorPlan>> {
  if (!isValidPolyglotIdentifier(newName)) {
    return Err({
      kind: "InvalidIdentifier",
      name: newName,
      message: `'${newName}' is not a valid identifier.`,
    });
  }

  let lspError: RefactorError | null = null;

  if (options?.lspManager !== undefined && options.lspManager.isEnabled()) {
    const resolved = resolveLspTargetPosition(workspaceRoot, target);
    if (resolved !== null && detectLspLanguageForFile(resolved.relPath) !== null) {
      const lspRes = await options.lspManager.rename(
        resolved.relPath,
        resolved.line,
        resolved.column,
        newName,
      );
      if (lspRes.tag === "Ok") {
        return lspRes;
      }
      if (lspRes.error.kind === "ProtectedPath") {
        return lspRes;
      }
      lspError = lspRes.error;
    }
  }

  const symbol = target.symbol?.trim() ?? "";
  if (symbol.length > 0) {
    return planPolyglotRename(workspaceRoot, symbol, newName, options?.wingboxBin);
  }

  if (lspError !== null) {
    return Err(lspError);
  }
  return Err({
    kind: "NotRenameable",
    message: "Rename requires 'symbol' for Wingbox fallback or an enabled LSP server.",
  });
}

/**
 * Unified polyglot code actions / quick fixes via `LspBackendManager` filtered through arch rules.
 */
export async function planPolyglotQuickFixesWithLsp(
  workspaceRoot: string,
  relPath: string,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, readonly RefactorPlan[]>> {
  const normRel = normalizePosixRelPath(
    isAbsolute(relPath) ? relative(workspaceRoot, relPath) : relPath,
  );
  const lang = detectLspLanguageForFile(normRel);
  if (lang === null) {
    return Err({
      kind: "UnsupportedLanguage",
      relPath: normRel,
      message: `No LSP backend registered for '${normRel}'.`,
    });
  }
  if (options?.lspManager === undefined) {
    return Err({
      kind: "LspUnavailable",
      language: lang,
      message: `No LSP backend manager configured for '${normRel}'.`,
    });
  }
  return options.lspManager.codeActions(
    normRel,
    options.line ?? 1,
    options.column ?? 1,
    options.archRules,
  );
}

/**
 * Unified polyglot implement-interface:
 * try LSP `codeAction` (implement interface/trait) first when enabled and available,
 * seamlessly falling back to AST stub synthesis (`planPolyglotImplementInterface`).
 */
export async function planPolyglotImplementInterfaceWithLsp(
  workspaceRoot: string,
  targetRelPath: string,
  interfaceName: string,
  options?: PolyglotLspRoutingOptions,
): Promise<Result<RefactorError, RefactorPlan>> {
  const normTarget = normalizePosixRelPath(
    isAbsolute(targetRelPath) ? relative(workspaceRoot, targetRelPath) : targetRelPath,
  );

  if (
    options?.lspManager !== undefined &&
    options.lspManager.isEnabled() &&
    detectLspLanguageForFile(normTarget) !== null
  ) {
    const actionsRes = await options.lspManager.codeActions(
      normTarget,
      options.line ?? 1,
      options.column ?? 1,
      options.archRules,
    );
    if (actionsRes.tag === "Ok") {
      const lowerIface = interfaceName.toLowerCase();
      const matched = actionsRes.value.find((plan) => {
        const desc = plan.description.toLowerCase();
        return (
          (desc.includes("implement") || desc.includes("missing member")) &&
          (desc.includes(lowerIface) || desc.includes("missing"))
        );
      });
      if (matched !== undefined) {
        return Ok({
          ...matched,
          action: "implement",
        });
      }
    }
  }

  return planPolyglotImplementInterface(
    workspaceRoot,
    normTarget,
    interfaceName,
    options?.interfaceFile,
    options?.tsEngine,
  );
}
