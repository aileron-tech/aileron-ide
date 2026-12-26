// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isImportTargetAllowedByArch, loadWorkspaceArchRules } from "./enrich.ts";
import type { EnvRecord } from "./env.ts";
import {
  evaluateArchPreGate,
  loadArchPreGateContext,
  type ArchPreGateContext,
  type ParsedArchRules,
} from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  applyFileTextEdits,
  isProtectedOrExternalRelPath,
  type FileTextEdit,
  type RefactorAction,
  type RefactorError,
  type RefactorPlan,
  type SmartCompletionItem,
  type SymbolUsageItem,
  type TextSpanEdit,
  type WorkspaceSymbolItem,
} from "./ts-refactor.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

// ---------- Public ADTs & Interfaces ----------

export type LspLanguageId = "go" | "python" | "rust" | "csharp" | "cpp";

export interface LspServerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface LspBackendOptions {
  /** Explicit activation override. Defaults to `AILERON_IDE_LSP=1` (OFF by default). */
  readonly enabled?: boolean;
  readonly env?: EnvRecord;
  /** Per-language server command overrides (use `null` to explicitly disable a language). */
  readonly overrides?: Readonly<Partial<Record<LspLanguageId, LspServerCommand | null>>>;
  /** Per-request JSON-RPC timeout in milliseconds (default: 5000). */
  readonly requestTimeoutMs?: number;
  /** Initialize handshake timeout in milliseconds (default: 5000). */
  readonly initializeTimeoutMs?: number;
  readonly archRules?: ParsedArchRules;
  readonly readFile?: (relPath: string) => string | undefined;
  readonly whichFn?: (bin: string) => string | null;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

export interface LspFrameParseResult {
  readonly messages: readonly JsonRpcMessage[];
  readonly remainder: Buffer;
}

export interface LspPosition {
  readonly line: number;
  readonly character: number;
}

export interface LspRange {
  readonly start: LspPosition;
  readonly end: LspPosition;
}

export interface LspLocation {
  readonly uri: string;
  readonly range: LspRange;
}

export interface LspTextEdit {
  readonly range: LspRange;
  readonly newText: string;
}

export interface LspTextDocumentEdit {
  readonly textDocument: {
    readonly uri: string;
    readonly version?: number | null;
  };
  readonly edits: readonly LspTextEdit[];
}

export interface LspWorkspaceEdit {
  readonly changes?: Readonly<Record<string, readonly LspTextEdit[]>>;
  readonly documentChanges?: readonly (LspTextDocumentEdit | Readonly<Record<string, unknown>>)[];
}

export interface LspCompletionItem {
  readonly label: string;
  readonly kind?: number;
  readonly detail?: string;
  readonly sortText?: string;
  readonly insertText?: string;
  readonly labelDetails?: {
    readonly detail?: string;
    readonly description?: string;
  };
  readonly additionalTextEdits?: readonly LspTextEdit[];
  readonly data?: unknown;
}

export interface LspCodeAction {
  readonly title: string;
  readonly kind?: string;
  readonly edit?: LspWorkspaceEdit;
  readonly isPreferred?: boolean;
}

export interface LspSemanticBackend {
  workspaceSymbols(
    language: LspLanguageId,
    query: string,
    maxResults?: number,
  ): Promise<Result<RefactorError, readonly WorkspaceSymbolItem[]>>;
  references(
    relPath: string,
    line: number,
    column: number,
    includeDeclaration?: boolean,
  ): Promise<Result<RefactorError, readonly SymbolUsageItem[]>>;
  completions(
    relPath: string,
    line: number,
    column: number,
    archRules?: ParsedArchRules,
    maxResults?: number,
  ): Promise<Result<RefactorError, readonly SmartCompletionItem[]>>;
  rename(
    relPath: string,
    line: number,
    column: number,
    newName: string,
  ): Promise<Result<RefactorError, RefactorPlan>>;
  codeActions(
    relPath: string,
    line: number,
    column?: number,
    archRules?: ParsedArchRules,
  ): Promise<Result<RefactorError, readonly RefactorPlan[]>>;
  syncFile(relPath: string, content?: string): Promise<void>;
  disposeAll(): Promise<void>;
}

// ---------- Constants & Language Registry ----------

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const SHUTDOWN_TIMEOUT_MS = 400;
const KILL_GRACE_MS = 200;
const HEADER_SEPARATOR = Buffer.from("\r\n\r\n", "ascii");

export const LSP_LANGUAGE_SERVERS: Readonly<Record<LspLanguageId, readonly LspServerCommand[]>> = {
  go: [{ command: "gopls", args: ["serve"] }],
  python: [
    { command: "basedpyright-langserver", args: ["--stdio"] },
    { command: "pyright-langserver", args: ["--stdio"] },
  ],
  rust: [{ command: "rust-analyzer", args: [] }],
  csharp: [{ command: "csharp-ls", args: [] }],
  cpp: [{ command: "clangd", args: [] }],
};

const ALL_LSP_LANGUAGES: readonly LspLanguageId[] = ["go", "python", "rust", "csharp", "cpp"];

const LSP_SYMBOL_KIND_NAMES: Readonly<Record<number, string>> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  22: "enumMember",
  23: "struct",
  25: "operator",
  26: "typeParameter",
};

const LSP_COMPLETION_KIND_NAMES: Readonly<Record<number, string>> = {
  1: "text",
  2: "method",
  3: "function",
  4: "constructor",
  5: "field",
  6: "variable",
  7: "class",
  8: "interface",
  9: "module",
  10: "property",
  11: "unit",
  12: "value",
  13: "enum",
  14: "keyword",
  15: "snippet",
  20: "enumMember",
  21: "constant",
  22: "struct",
  25: "typeParameter",
};

// ---------- Pure Registry & Gating Helpers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultWhich(bin: string, env: EnvRecord = process.env): string | null {
  if (bin.includes("/") || bin.includes("\\")) {
    return isExecutableFile(bin) ? bin : null;
  }
  const rawPath = env["PATH"] ?? "";
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    const candidate = join(trimmed, bin);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Explicit ablation-hygiene gate: LSP activation is strictly OFF by default unless
 * `AILERON_IDE_LSP=1` (or `options.enabled === true`) is set.
 */
export function isLspBackendEnabled(options?: LspBackendOptions): boolean {
  if (options?.enabled !== undefined) {
    return options.enabled;
  }
  const env = options?.env ?? process.env;
  return env["AILERON_IDE_LSP"] === "1";
}

export function detectLspLanguageForFile(filePath: string): LspLanguageId | null {
  switch (extname(filePath).toLowerCase()) {
    case ".go":
      return "go";
    case ".py":
    case ".pyi":
      return "python";
    case ".rs":
      return "rust";
    case ".cs":
      return "csharp";
    case ".c":
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".h":
    case ".hh":
    case ".hpp":
    case ".hxx":
      return "cpp";
    default:
      return null;
  }
}

export function resolveLspServerCommand(
  language: LspLanguageId,
  options?: LspBackendOptions,
): LspServerCommand | null {
  const env = options?.env ?? process.env;
  const which = options?.whichFn ?? ((bin: string): string | null => defaultWhich(bin, env));

  if (options?.overrides !== undefined && Object.prototype.hasOwnProperty.call(options.overrides, language)) {
    const override = options.overrides[language];
    if (override === null || override === undefined) {
      return null;
    }
    const resolved = which(override.command);
    return resolved !== null ? { command: resolved, args: override.args } : null;
  }

  for (const candidate of LSP_LANGUAGE_SERVERS[language]) {
    const resolved = which(candidate.command);
    if (resolved !== null) {
      return { command: resolved, args: candidate.args };
    }
  }
  return null;
}

export function detectInstalledLspServers(
  options?: LspBackendOptions,
): Readonly<Record<LspLanguageId, LspServerCommand | null>> {
  return {
    go: resolveLspServerCommand("go", options),
    python: resolveLspServerCommand("python", options),
    rust: resolveLspServerCommand("rust", options),
    csharp: resolveLspServerCommand("csharp", options),
    cpp: resolveLspServerCommand("cpp", options),
  };
}

// ---------- Pure JSON-RPC 2.0 Content-Length Framing ----------

export function encodeLspMessage(payload: Readonly<Record<string, unknown>>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

export function parseLspFrames(buffer: Buffer): LspFrameParseResult {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.byteLength) {
    const headerEnd = buffer.indexOf(HEADER_SEPARATOR, offset);
    if (headerEnd < 0) break;

    const headerText = buffer.subarray(offset, headerEnd).toString("ascii");
    const lengthMatch = /Content-Length\s*:\s*(\d+)/i.exec(headerText);
    const bodyStart = headerEnd + HEADER_SEPARATOR.byteLength;

    if (lengthMatch === null) {
      offset = bodyStart;
      continue;
    }

    const contentLength = Number(lengthMatch[1]);
    if (!Number.isInteger(contentLength) || contentLength < 0) {
      offset = bodyStart;
      continue;
    }

    const bodyEnd = bodyStart + contentLength;
    if (bodyEnd > buffer.byteLength) {
      break;
    }

    const bodyText = buffer.subarray(bodyStart, bodyEnd).toString("utf8");
    offset = bodyEnd;

    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isRecord(parsed) && parsed["jsonrpc"] === "2.0") {
        messages.push(parsed as unknown as JsonRpcMessage);
      }
    } catch {
      // Skip malformed frame body while preserving stream framing alignment
    }
  }

  return {
    messages,
    remainder: offset === 0 ? buffer : Buffer.from(buffer.subarray(offset)),
  };
}

// ---------- Pure UTF-16 LSP Position / Range & URI Helpers ----------

function computeLineStarts(text: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function getLineTextAt(text: string, oneBasedLine: number): string {
  const starts = computeLineStarts(text);
  if (oneBasedLine < 1 || oneBasedLine > starts.length) return "";
  const start = starts[oneBasedLine - 1] ?? 0;
  const next = starts[oneBasedLine] ?? text.length;
  return text.slice(start, next).replace(/\r?\n$/, "");
}

/**
 * Convert an LSP 0-based UTF-16 `{ line, character }` position into a UTF-16 JS string offset.
 * Returns `-1` when line or character is negative or line exceeds EOF.
 */
export function lspPositionToOffset(text: string, pos: LspPosition): number {
  if (
    !Number.isInteger(pos.line) ||
    !Number.isInteger(pos.character) ||
    pos.line < 0 ||
    pos.character < 0
  ) {
    return -1;
  }

  const starts = computeLineStarts(text);
  if (pos.line === starts.length && pos.character === 0) {
    return text.length;
  }
  if (pos.line >= starts.length) {
    return -1;
  }

  const lineStart = starts[pos.line]!;
  const rawNextStart = starts[pos.line + 1] ?? text.length;
  let lineEnd = rawNextStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) {
    lineEnd -= 1;
  }
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) {
    lineEnd -= 1;
  }

  // Per LSP 3.17 Section 3.17: if character exceeds line length, clamp to line end.
  return Math.min(lineStart + pos.character, lineEnd);
}

export function lspRangeToTextSpan(
  text: string,
  range: LspRange,
): Result<RefactorError, { readonly start: number; readonly length: number }> {
  const start = lspPositionToOffset(text, range.start);
  const end = lspPositionToOffset(text, range.end);
  if (start < 0 || end < 0 || end < start) {
    return Err({
      kind: "InvalidSpan",
      message: `Invalid LSP range (${range.start.line}:${range.start.character}..${range.end.line}:${range.end.character}).`,
    });
  }
  return Ok({ start, length: end - start });
}

function canonicalizeTargetPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    try {
      const parent = realpathSync(dirname(absPath));
      return join(parent, basename(absPath));
    } catch {
      return resolve(absPath);
    }
  }
}

export function lspUriToWorkspaceRelPath(
  workspaceRoot: string,
  uri: string,
): Result<RefactorError, string> {
  if (!uri.startsWith("file://")) {
    return Err({
      kind: "ProtectedPath",
      relPath: uri,
      message: `Refusing non-file URI in LSP response: '${uri}'.`,
    });
  }

  let rawAbs: string;
  try {
    rawAbs = fileURLToPath(uri);
  } catch {
    return Err({
      kind: "ProtectedPath",
      relPath: uri,
      message: `Invalid file URI in LSP response: '${uri}'.`,
    });
  }

  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const canonicalTarget = canonicalizeTargetPath(rawAbs);
  const relRaw = relative(canonicalRoot, canonicalTarget);
  const relPath = normalizePosixRelPath(relRaw);

  if (
    relRaw.startsWith("..") ||
    isAbsolute(relRaw) ||
    isProtectedOrExternalRelPath(relPath)
  ) {
    return Err({
      kind: "ProtectedPath",
      relPath: relPath || rawAbs,
      message: `Refusing LSP edit targeting protected or out-of-workspace path '${relPath || rawAbs}'.`,
    });
  }

  return Ok(relPath);
}

// ---------- Pure WorkspaceEdit -> RefactorPlan Converter ----------

function isLspPosition(value: unknown): value is LspPosition {
  return (
    isRecord(value) &&
    typeof value["line"] === "number" &&
    typeof value["character"] === "number"
  );
}

function isLspRange(value: unknown): value is LspRange {
  return isRecord(value) && isLspPosition(value["start"]) && isLspPosition(value["end"]);
}

function isLspTextEdit(value: unknown): value is LspTextEdit {
  return isRecord(value) && isLspRange(value["range"]) && typeof value["newText"] === "string";
}

function isLspTextDocumentEdit(value: unknown): value is LspTextDocumentEdit {
  return (
    isRecord(value) &&
    isRecord(value["textDocument"]) &&
    typeof value["textDocument"]["uri"] === "string" &&
    Array.isArray(value["edits"])
  );
}

function defaultReadWorkspaceFile(workspaceRoot: string, relPath: string): string | undefined {
  const abs = join(canonicalizeWorkspaceRoot(workspaceRoot), relPath);
  try {
    return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pure converter from an LSP 3.17 `WorkspaceEdit` (`documentChanges` or `changes`)
 * into a validated `RefactorPlan`, rejecting `.wingbox/` and out-of-workspace paths.
 */
export function lspWorkspaceEditToRefactorPlan(
  workspaceRoot: string,
  workspaceEdit: LspWorkspaceEdit,
  action: RefactorAction,
  description: string,
  readFile?: (relPath: string) => string | undefined,
): Result<RefactorError, RefactorPlan> {
  const loadText =
    readFile ?? ((relPath: string): string | undefined => defaultReadWorkspaceFile(workspaceRoot, relPath));

  const rawByUri = new Map<string, LspTextEdit[]>();

  if (Array.isArray(workspaceEdit.documentChanges) && workspaceEdit.documentChanges.length > 0) {
    for (const change of workspaceEdit.documentChanges) {
      if (isLspTextDocumentEdit(change)) {
        const uri = change.textDocument.uri;
        const list = rawByUri.get(uri) ?? [];
        for (const edit of change.edits) {
          if (isLspTextEdit(edit)) {
            list.push(edit);
          }
        }
        rawByUri.set(uri, list);
      } else if (isRecord(change) && typeof change["kind"] === "string") {
        // Validate any CreateFile/RenameFile/DeleteFile URIs against workspace/protected policy
        for (const key of ["uri", "oldUri", "newUri"] as const) {
          const uriVal = change[key];
          if (typeof uriVal === "string") {
            const check = lspUriToWorkspaceRelPath(workspaceRoot, uriVal);
            if (check.tag === "Err") return check;
          }
        }
      }
    }
  } else if (isRecord(workspaceEdit.changes)) {
    for (const [uri, edits] of Object.entries(workspaceEdit.changes)) {
      if (!Array.isArray(edits)) continue;
      const list = rawByUri.get(uri) ?? [];
      for (const edit of edits) {
        if (isLspTextEdit(edit)) {
          list.push(edit);
        }
      }
      rawByUri.set(uri, list);
    }
  }

  if (rawByUri.size === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `LSP WorkspaceEdit for '${description}' contained no text edits.`,
    });
  }

  const editsByRelPath = new Map<string, TextSpanEdit[]>();
  const textByRelPath = new Map<string, string>();

  for (const [uri, lspEdits] of rawByUri.entries()) {
    const relRes = lspUriToWorkspaceRelPath(workspaceRoot, uri);
    if (relRes.tag === "Err") return relRes;
    const relPath = relRes.value;

    let text = textByRelPath.get(relPath);
    if (text === undefined) {
      const loaded = loadText(relPath);
      if (loaded === undefined) {
        return Err({
          kind: "FileNotFound",
          relPath,
          message: `Cannot read '${relPath}' while converting LSP WorkspaceEdit.`,
        });
      }
      text = loaded;
      textByRelPath.set(relPath, text);
    }

    const spans = editsByRelPath.get(relPath) ?? [];
    for (const edit of lspEdits) {
      const spanRes = lspRangeToTextSpan(text, edit.range);
      if (spanRes.tag === "Err") return spanRes;
      spans.push({
        start: spanRes.value.start,
        length: spanRes.value.length,
        newText: edit.newText,
      });
    }
    editsByRelPath.set(relPath, spans);
  }

  const files: FileTextEdit[] = [];
  let totalEdits = 0;

  for (const [relPath, edits] of [...editsByRelPath.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (edits.length === 0) continue;
    const text = textByRelPath.get(relPath)!;
    const validated = applyFileTextEdits(text, edits);
    if (validated.tag === "Err") return validated;
    files.push({ relPath, edits });
    totalEdits += edits.length;
  }

  if (files.length === 0) {
    return Err({
      kind: "NoApplicableFix",
      message: `LSP WorkspaceEdit for '${description}' contained zero effective edits.`,
    });
  }

  return Ok({
    action,
    description,
    files,
    summary: `${description} (${totalEdits} edit${totalEdits === 1 ? "" : "s"} across ${files.length} file${files.length === 1 ? "" : "s"})`,
  });
}

// ---------- Pure Arch-Rule Filtering for LSP Completions & Code Actions ----------

function extractCompletionImportSource(item: LspCompletionItem): string | undefined {
  const desc = item.labelDetails?.description?.trim();
  if (desc !== undefined && desc.length > 0) {
    return desc;
  }
  const detail = item.detail?.trim();
  if (detail !== undefined && detail.length > 0) {
    const autoImport = /^Auto-import(?:\s+from)?\s+["']?([^\s"']+)["']?/i.exec(detail);
    if (autoImport?.[1] !== undefined) return autoImport[1];
    const fromMatch = /\bfrom\s+["']?([A-Za-z0-9_./:-]+)["']?/.exec(detail);
    if (fromMatch?.[1] !== undefined) return fromMatch[1];
    if (/^[A-Za-z0-9_./:-]+(?:\/|::|\.)[A-Za-z0-9_./:-]+$/.test(detail) && !detail.includes("(")) {
      return detail;
    }
  }
  if (isRecord(item.data)) {
    for (const key of ["importPath", "module", "moduleName", "source", "package"] as const) {
      const val = item.data[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return undefined;
}

function buildSyntheticLanguageImport(fromRelPath: string, rawSource: string): string {
  const clean = rawSource.trim().replace(/^["']|["']$/g, "");
  const lang = detectLspLanguageForFile(fromRelPath);
  if (lang === "python") {
    const dotted = clean.replaceAll("/", ".").replace(/\.py$/i, "");
    return `from ${dotted} import _arch_probe\n`;
  }
  if (lang === "go") {
    return `package probe\nimport "${clean}"\n`;
  }
  if (lang === "rust") {
    const rustPath = clean.includes("::") ? clean : `crate::${clean.replaceAll("/", "::")}`;
    return `use ${rustPath};\n`;
  }
  return `import { _arch_probe } from "${clean}";\n`;
}

function isLspCompletionSourceAllowedByArch(
  workspaceRoot: string,
  fromRelPath: string,
  rawSource: string,
  archRules: ParsedArchRules,
  archContext: ArchPreGateContext,
): boolean {
  const synthetic = buildSyntheticLanguageImport(fromRelPath, rawSource);
  const decision = evaluateArchPreGate(fromRelPath, "", synthetic, archRules, archContext);
  if (decision.tag === "Block") {
    return false;
  }
  const normalizedPathLike = rawSource
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^crate::/, "")
    .replace(/\.(?:pyi?|go|rs|cs|tsx?|jsx?|cpp|hpp|h)$/i, "")
    .replaceAll("::", "/")
    .replaceAll(".", "/");
  return isImportTargetAllowedByArch(
    workspaceRoot,
    fromRelPath,
    normalizedPathLike,
    archRules,
    false,
    archContext,
  );
}

/**
 * Pure filter converting raw LSP `CompletionItem[]` into `SmartCompletionItem[]`,
 * strictly excluding any completion whose auto-import edits or module source violate `archRules`.
 */
export function filterLspCompletionsByArch(
  workspaceRoot: string,
  fromRelPath: string,
  fromText: string,
  items: readonly LspCompletionItem[],
  archRules?: ParsedArchRules,
  maxResults = 20,
): readonly SmartCompletionItem[] {
  const normFrom = normalizePosixRelPath(fromRelPath);
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const archContext = archRules !== undefined ? loadArchPreGateContext(canonicalRoot) : undefined;
  const results: SmartCompletionItem[] = [];
  const limit = Math.max(1, maxResults);

  for (const item of items) {
    if (results.length >= limit) break;
    const name = item.label.trim();
    if (name.length === 0) continue;

    const source = extractCompletionImportSource(item);

    if (archRules !== undefined && archContext !== undefined) {
      let allowed = true;
      if (Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length > 0) {
        const spans: TextSpanEdit[] = [];
        for (const edit of item.additionalTextEdits) {
          if (!isLspTextEdit(edit)) continue;
          const spanRes = lspRangeToTextSpan(fromText, edit.range);
          if (spanRes.tag === "Ok") {
            spans.push({
              start: spanRes.value.start,
              length: spanRes.value.length,
              newText: edit.newText,
            });
          }
        }
        if (spans.length > 0) {
          const applied = applyFileTextEdits(fromText, spans);
          if (applied.tag === "Ok") {
            const decision = evaluateArchPreGate(
              normFrom,
              fromText,
              applied.value,
              archRules,
              archContext,
            );
            if (decision.tag === "Block") {
              allowed = false;
            }
          }
        }
      }
      if (allowed && source !== undefined) {
        allowed = isLspCompletionSourceAllowedByArch(
          canonicalRoot,
          normFrom,
          source,
          archRules,
          archContext,
        );
      }
      if (!allowed) continue;
    }

    const kind =
      item.kind !== undefined ? (LSP_COMPLETION_KIND_NAMES[item.kind] ?? "symbol") : "symbol";
    const typeText = item.detail?.trim() ?? item.labelDetails?.detail?.trim() ?? "";

    results.push({
      name,
      kind,
      typeText,
      ...(source !== undefined ? { source } : {}),
      isTypeMatch: false,
      archAllowed: true,
    });
  }

  return results;
}

/**
 * Pure converter/filter turning LSP `CodeAction[]` into arch-compliant `RefactorPlan[]`.
 * Drops actions without `edit`, actions touching protected paths, and actions introducing
 * forbidden cross-layer/deep imports under `archRules`.
 */
export function filterLspCodeActionsByArch(
  workspaceRoot: string,
  actions: readonly LspCodeAction[],
  archRules?: ParsedArchRules,
  readFile?: (relPath: string) => string | undefined,
): readonly RefactorPlan[] {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const loadText =
    readFile ?? ((relPath: string): string | undefined => defaultReadWorkspaceFile(canonicalRoot, relPath));
  const archContext = archRules !== undefined ? loadArchPreGateContext(canonicalRoot) : undefined;
  const plans: RefactorPlan[] = [];

  for (const action of actions) {
    if (action.edit === undefined) continue;
    const planRes = lspWorkspaceEditToRefactorPlan(
      canonicalRoot,
      action.edit,
      "quick_fix",
      action.title,
      loadText,
    );
    if (planRes.tag === "Err") continue;

    if (archRules !== undefined && archContext !== undefined) {
      let archBlocked = false;
      for (const fileEdit of planRes.value.files) {
        const before = loadText(fileEdit.relPath) ?? "";
        const afterRes = applyFileTextEdits(before, fileEdit.edits);
        if (afterRes.tag === "Err") {
          archBlocked = true;
          break;
        }
        const decision = evaluateArchPreGate(
          fileEdit.relPath,
          before,
          afterRes.value,
          archRules,
          archContext,
        );
        if (decision.tag === "Block") {
          archBlocked = true;
          break;
        }
      }
      if (archBlocked) continue;
    }

    plans.push({
      ...planRes.value,
      ...(action.kind !== undefined ? { fixName: action.kind } : {}),
    });
  }

  return plans;
}

// ---------- Stdio LSP 3.17 Client ----------

interface PendingRequest {
  readonly resolve: (res: Result<RefactorError, unknown>) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface SyncedDocState {
  readonly version: number;
  readonly text: string;
}

export class LspClient {
  private readonly workspaceRoot: string;
  private readonly language: LspLanguageId;
  private readonly child: ChildProcess;
  private readonly requestTimeoutMs: number;
  private readonly initializeTimeoutMs: number;
  private readonly defaultArchRules: ParsedArchRules | undefined;
  private readonly readFileOverride: ((relPath: string) => string | undefined) | undefined;

  private nextId = 1;
  private readBuffer: Buffer = Buffer.alloc(0);
  private stderrTail = "";
  private readonly pending = new Map<number, PendingRequest>();
  private readonly openedDocs = new Map<string, SyncedDocState>();
  private initialized = false;
  private disposed = false;
  private exited = false;
  private readonly exitPromise: Promise<void>;

  constructor(
    workspaceRoot: string,
    language: LspLanguageId,
    serverCmd: LspServerCommand,
    options?: LspBackendOptions,
  ) {
    this.workspaceRoot = canonicalizeWorkspaceRoot(workspaceRoot);
    this.language = language;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.initializeTimeoutMs = options?.initializeTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.defaultArchRules = options?.archRules;
    this.readFileOverride = options?.readFile;

    this.child = spawn(serverCmd.command, [...serverCmd.args], {
      cwd: this.workspaceRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.exitPromise = new Promise<void>((resolveExit) => {
      const finish = (reason: string): void => {
        if (this.exited) return;
        this.exited = true;
        this.rejectAllPending(reason);
        resolveExit();
      };
      this.child.once("exit", (code, signal) => {
        finish(`LSP server '${serverCmd.command}' exited (code=${String(code)}, signal=${String(signal)}).`);
      });
      this.child.once("error", (err) => {
        finish(`LSP server '${serverCmd.command}' spawn/process error: ${err.message}`);
      });
    });

    this.child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits concurrently with a write/shutdown frame
    });
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.onStdoutChunk(chunk);
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const next = this.stderrTail + chunk.toString("utf8");
      this.stderrTail = next.length > 2048 ? next.slice(next.length - 2048) : next;
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isDisposed(): boolean {
    return this.disposed || this.exited;
  }

  private rejectAllPending(reason: string): void {
    const suffix = this.stderrTail.trim().length > 0 ? ` (${this.stderrTail.trim()})` : "";
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(Err({ kind: "ExternalToolError", message: `${reason}${suffix}` }));
    }
  }

  private onStdoutChunk(chunk: Buffer): void {
    this.readBuffer =
      this.readBuffer.byteLength === 0 ? chunk : Buffer.concat([this.readBuffer, chunk]);
    const parsed = parseLspFrames(this.readBuffer);
    this.readBuffer = parsed.remainder;

    for (const msg of parsed.messages) {
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Server-to-client request: reply promptly so servers (pyright/gopls/rust-analyzer) never stall
    if (msg.id !== undefined && msg.method !== undefined) {
      if (msg.method === "workspace/configuration") {
        const items =
          isRecord(msg.params) && Array.isArray(msg.params["items"]) ? msg.params["items"] : [];
        this.writeFrame({ jsonrpc: "2.0", id: msg.id, result: items.map(() => ({})) });
      } else {
        this.writeFrame({ jsonrpc: "2.0", id: msg.id, result: null });
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);

      if (msg.error !== undefined) {
        pending.resolve(
          Err({
            kind: "ExternalToolError",
            message: `LSP error (${msg.error.code}): ${msg.error.message}`,
          }),
        );
      } else {
        pending.resolve(Ok(msg.result));
      }
    }
  }

  private writeFrame(payload: Readonly<Record<string, unknown>>): boolean {
    if (this.exited || this.child.stdin === null || !this.child.stdin.writable) {
      return false;
    }
    try {
      this.child.stdin.write(encodeLspMessage(payload));
      return true;
    } catch {
      return false;
    }
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private sendRequest(
    method: string,
    params: unknown,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Result<RefactorError, unknown>> {
    if (this.disposed || this.exited) {
      return Promise.resolve(
        Err({ kind: "ExternalToolError", message: `LSP client (${this.language}) is closed.` }),
      );
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<Result<RefactorError, unknown>>((resolveReq) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolveReq(
            Err({
              kind: "ExternalToolError",
              message: `LSP request '${method}' timed out after ${timeoutMs}ms.`,
            }),
          );
        }
      }, timeoutMs);

      this.pending.set(id, { resolve: resolveReq, timer });
      const written = this.writeFrame({ jsonrpc: "2.0", id, method, params });
      if (!written) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolveReq(
          Err({
            kind: "ExternalToolError",
            message: `Failed writing LSP request '${method}' to stdin.`,
          }),
        );
      }
    });
  }

  private readWorkspaceText(relPath: string): string | undefined {
    if (this.readFileOverride !== undefined) {
      return this.readFileOverride(relPath);
    }
    return defaultReadWorkspaceFile(this.workspaceRoot, relPath);
  }

  private toFileUri(relPath: string): string {
    const abs = join(this.workspaceRoot, normalizePosixRelPath(relPath));
    return pathToFileURL(abs).href;
  }

  async initialize(): Promise<Result<RefactorError, void>> {
    if (this.initialized) return Ok(undefined);
    const rootUri = pathToFileURL(this.workspaceRoot).href;
    const res = await this.sendRequest(
      "initialize",
      {
        processId: process.pid,
        rootPath: this.workspaceRoot,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: basename(this.workspaceRoot) }],
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          workspace: {
            symbol: {},
            workspaceEdit: { documentChanges: true },
          },
          textDocument: {
            synchronization: { didSave: true },
            references: {},
            completion: {
              completionItem: {
                snippetSupport: false,
                labelDetailsSupport: true,
              },
            },
            rename: { prepareSupport: false },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: { valueSet: ["quickfix", "refactor", "source"] },
              },
            },
          },
        },
      },
      this.initializeTimeoutMs,
    );
    if (res.tag === "Err") return res;
    this.sendNotification("initialized", {});
    this.initialized = true;
    return Ok(undefined);
  }

  syncDocument(relPath: string, explicitText?: string): Result<RefactorError, { readonly uri: string; readonly text: string }> {
    const normRel = normalizePosixRelPath(relPath);
    if (isProtectedOrExternalRelPath(normRel)) {
      return Err({
        kind: "ProtectedPath",
        relPath: normRel,
        message: `Refusing LSP access to protected path '${normRel}'.`,
      });
    }

    const text = explicitText ?? this.readWorkspaceText(normRel);
    if (text === undefined) {
      return Err({
        kind: "FileNotFound",
        relPath: normRel,
        message: `File not found for LSP sync: '${normRel}'.`,
      });
    }

    const uri = this.toFileUri(normRel);
    const prev = this.openedDocs.get(uri);
    if (prev === undefined) {
      this.sendNotification("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: this.language,
          version: 1,
          text,
        },
      });
      this.openedDocs.set(uri, { version: 1, text });
    } else if (prev.text !== text) {
      const nextVersion = prev.version + 1;
      this.sendNotification("textDocument/didChange", {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text }],
      });
      this.sendNotification("textDocument/didSave", {
        textDocument: { uri },
        text,
      });
      this.openedDocs.set(uri, { version: nextVersion, text });
    }
    return Ok({ uri, text });
  }

  async workspaceSymbols(
    query: string,
    maxResults = 20,
  ): Promise<Result<RefactorError, readonly WorkspaceSymbolItem[]>> {
    const res = await this.sendRequest("workspace/symbol", { query });
    if (res.tag === "Err") return res;
    if (!Array.isArray(res.value)) return Ok([]);

    const items: WorkspaceSymbolItem[] = [];
    const limit = Math.max(1, maxResults);

    for (const raw of res.value) {
      if (items.length >= limit) break;
      if (!isRecord(raw) || typeof raw["name"] !== "string") continue;
      const loc = raw["location"];
      if (!isRecord(loc) || typeof loc["uri"] !== "string") continue;

      const relRes = lspUriToWorkspaceRelPath(this.workspaceRoot, loc["uri"]);
      if (relRes.tag === "Err") continue;

      const range = isLspRange(loc["range"]) ? loc["range"] : undefined;
      const kindNum = typeof raw["kind"] === "number" ? raw["kind"] : 0;
      const containerName = typeof raw["containerName"] === "string" ? raw["containerName"] : "";

      items.push({
        name: raw["name"],
        kind: LSP_SYMBOL_KIND_NAMES[kindNum] ?? "symbol",
        relPath: relRes.value,
        line: (range?.start.line ?? 0) + 1,
        column: (range?.start.character ?? 0) + 1,
        containerName,
      });
    }

    return Ok(items);
  }

  async references(
    relPath: string,
    line: number,
    column: number,
    includeDeclaration = true,
  ): Promise<Result<RefactorError, readonly SymbolUsageItem[]>> {
    const synced = this.syncDocument(relPath);
    if (synced.tag === "Err") return synced;

    const res = await this.sendRequest("textDocument/references", {
      textDocument: { uri: synced.value.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
      context: { includeDeclaration },
    });
    if (res.tag === "Err") return res;
    if (!Array.isArray(res.value)) return Ok([]);

    const fileCache = new Map<string, string | undefined>();
    const results: SymbolUsageItem[] = [];
    const seen = new Set<string>();
    const normReq = normalizePosixRelPath(relPath);

    for (const raw of res.value) {
      if (!isRecord(raw) || typeof raw["uri"] !== "string" || !isLspRange(raw["range"])) continue;
      const relRes = lspUriToWorkspaceRelPath(this.workspaceRoot, raw["uri"]);
      if (relRes.tag === "Err") continue;

      const itemRel = relRes.value;
      const itemLine = raw["range"].start.line + 1;
      const itemCol = raw["range"].start.character + 1;
      const endCol =
        raw["range"].end.line === raw["range"].start.line
          ? Math.max(itemCol, raw["range"].end.character + 1)
          : itemCol;

      const key = `${itemRel}:${itemLine}:${itemCol}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (!fileCache.has(itemRel)) {
        fileCache.set(itemRel, this.readWorkspaceText(itemRel));
      }
      const text = fileCache.get(itemRel);
      const lineText = text !== undefined ? getLineTextAt(text, itemLine) : "";

      results.push({
        relPath: itemRel,
        line: itemLine,
        column: itemCol,
        endColumn: endCol,
        isDefinition: itemRel === normReq && itemLine === line && itemCol === column,
        lineText,
      });
    }

    return Ok(results);
  }

  async completions(
    relPath: string,
    line: number,
    column: number,
    archRules?: ParsedArchRules,
    maxResults = 20,
  ): Promise<Result<RefactorError, readonly SmartCompletionItem[]>> {
    const synced = this.syncDocument(relPath);
    if (synced.tag === "Err") return synced;

    const res = await this.sendRequest("textDocument/completion", {
      textDocument: { uri: synced.value.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
    });
    if (res.tag === "Err") return res;

    let rawItems: readonly unknown[] = [];
    if (Array.isArray(res.value)) {
      rawItems = res.value;
    } else if (isRecord(res.value) && Array.isArray(res.value["items"])) {
      rawItems = res.value["items"];
    }

    const parsedItems: LspCompletionItem[] = [];
    for (const raw of rawItems) {
      if (isRecord(raw) && typeof raw["label"] === "string") {
        parsedItems.push(raw as unknown as LspCompletionItem);
      }
    }

    const effectiveArchRules =
      archRules ?? this.defaultArchRules ?? loadWorkspaceArchRules(this.workspaceRoot);

    return Ok(
      filterLspCompletionsByArch(
        this.workspaceRoot,
        relPath,
        synced.value.text,
        parsedItems,
        effectiveArchRules,
        maxResults,
      ),
    );
  }

  async rename(
    relPath: string,
    line: number,
    column: number,
    newName: string,
  ): Promise<Result<RefactorError, RefactorPlan>> {
    const synced = this.syncDocument(relPath);
    if (synced.tag === "Err") return synced;

    const res = await this.sendRequest("textDocument/rename", {
      textDocument: { uri: synced.value.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
      newName,
    });
    if (res.tag === "Err") return res;
    if (!isRecord(res.value)) {
      return Err({
        kind: "NotRenameable",
        message: `LSP rename returned no WorkspaceEdit at ${relPath}:${line}:${column}.`,
      });
    }

    return lspWorkspaceEditToRefactorPlan(
      this.workspaceRoot,
      res.value as LspWorkspaceEdit,
      "rename",
      `LSP rename to '${newName}'`,
      (p) => this.readWorkspaceText(p),
    );
  }

  async codeActions(
    relPath: string,
    line: number,
    column = 1,
    archRules?: ParsedArchRules,
  ): Promise<Result<RefactorError, readonly RefactorPlan[]>> {
    const synced = this.syncDocument(relPath);
    if (synced.tag === "Err") return synced;

    const zeroLine = Math.max(0, line - 1);
    const zeroCol = Math.max(0, column - 1);
    const res = await this.sendRequest("textDocument/codeAction", {
      textDocument: { uri: synced.value.uri },
      range: {
        start: { line: zeroLine, character: zeroCol },
        end: { line: zeroLine, character: zeroCol },
      },
      context: { diagnostics: [] },
    });
    if (res.tag === "Err") return res;
    if (!Array.isArray(res.value)) return Ok([]);

    const actions: LspCodeAction[] = [];
    for (const raw of res.value) {
      if (isRecord(raw) && typeof raw["title"] === "string" && isRecord(raw["edit"])) {
        actions.push(raw as unknown as LspCodeAction);
      }
    }

    const effectiveArchRules =
      archRules ?? this.defaultArchRules ?? loadWorkspaceArchRules(this.workspaceRoot);

    return Ok(
      filterLspCodeActionsByArch(
        this.workspaceRoot,
        actions,
        effectiveArchRules,
        (p) => this.readWorkspaceText(p),
      ),
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.exitPromise;
      return;
    }

    if (!this.exited && this.initialized) {
      await this.sendRequest("shutdown", null, SHUTDOWN_TIMEOUT_MS);
      this.sendNotification("exit", null);
    }

    this.disposed = true;
    this.rejectAllPending("LSP client disposed.");

    try {
      this.child.stdin?.end();
    } catch {
      // ignore stdin close errors
    }

    if (!this.exited) {
      await new Promise<void>((resolveWait) => {
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(termTimer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          resolveWait();
        };

        void this.exitPromise.then(done);

        const termTimer = setTimeout(() => {
          if (!this.exited) {
            try {
              this.child.kill("SIGTERM");
            } catch {
              // ignore
            }
            killTimer = setTimeout(() => {
              if (!this.exited) {
                try {
                  this.child.kill("SIGKILL");
                } catch {
                  // ignore
                }
              }
              done();
            }, KILL_GRACE_MS);
          }
        }, KILL_GRACE_MS);
      });
    }
  }
}

// ---------- Lazy Per-Language Manager ----------

export class LspBackendManager implements LspSemanticBackend {
  readonly workspaceRoot: string;
  private readonly options: LspBackendOptions | undefined;
  private readonly clientPromises = new Map<LspLanguageId, Promise<Result<RefactorError, LspClient>>>();
  private readonly activeClients = new Map<LspLanguageId, LspClient>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(workspaceRoot: string, options?: LspBackendOptions) {
    this.workspaceRoot = canonicalizeWorkspaceRoot(workspaceRoot);
    this.options = options;
  }

  isEnabled(): boolean {
    return isLspBackendEnabled(this.options);
  }

  detectAvailableServers(): Readonly<Record<LspLanguageId, LspServerCommand | null>> {
    return detectInstalledLspServers(this.options);
  }

  getActiveClientPids(): readonly number[] {
    const pids: number[] = [];
    for (const client of this.activeClients.values()) {
      if (!client.isDisposed && client.pid !== undefined) {
        pids.push(client.pid);
      }
    }
    return pids;
  }

  async getClient(language: LspLanguageId): Promise<Result<RefactorError, LspClient>> {
    if (this.disposed) {
      return Err({
        kind: "LspUnavailable",
        language,
        message: `LspBackendManager is disposed (${language}).`,
      });
    }

    if (!this.isEnabled()) {
      return Err({
        kind: "LspUnavailable",
        language,
        message: `LSP backend disabled for '${language}' (set AILERON_IDE_LSP=1 or LspBackendOptions.enabled = true).`,
      });
    }

    const existing = this.activeClients.get(language);
    if (existing !== undefined) {
      if (!existing.isDisposed) {
        return Ok(existing);
      }
      this.activeClients.delete(language);
    }

    const inflight = this.clientPromises.get(language);
    if (inflight !== undefined) {
      return inflight;
    }

    const serverCmd = resolveLspServerCommand(language, this.options);
    if (serverCmd === null) {
      return Err({
        kind: "LspUnavailable",
        language,
        message: `No LSP server binary found on PATH for '${language}'.`,
      });
    }

    const launchPromise = (async (): Promise<Result<RefactorError, LspClient>> => {
      const client = new LspClient(this.workspaceRoot, language, serverCmd, this.options);
      try {
        const initRes = await client.initialize();
        if (initRes.tag === "Err" || this.disposed) {
          await client.dispose();
          return initRes.tag === "Err"
            ? initRes
            : Err({
                kind: "LspUnavailable",
                language,
                message: "LspBackendManager was disposed during init.",
              });
        }
        this.activeClients.set(language, client);
        return Ok(client);
      } finally {
        this.clientPromises.delete(language);
      }
    })();

    this.clientPromises.set(language, launchPromise);
    return launchPromise;
  }

  async workspaceSymbols(
    language: LspLanguageId,
    query: string,
    maxResults = 20,
  ): Promise<Result<RefactorError, readonly WorkspaceSymbolItem[]>> {
    const clientRes = await this.getClient(language);
    if (clientRes.tag === "Err") return clientRes;
    return clientRes.value.workspaceSymbols(query, maxResults);
  }

  async references(
    relPath: string,
    line: number,
    column: number,
    includeDeclaration = true,
  ): Promise<Result<RefactorError, readonly SymbolUsageItem[]>> {
    const lang = detectLspLanguageForFile(relPath);
    if (lang === null) {
      return Err({
        kind: "LspUnavailable",
        language: extname(relPath) || "unknown",
        message: `No LSP language mapping for '${relPath}'.`,
      });
    }
    const clientRes = await this.getClient(lang);
    if (clientRes.tag === "Err") return clientRes;
    return clientRes.value.references(relPath, line, column, includeDeclaration);
  }

  async completions(
    relPath: string,
    line: number,
    column: number,
    archRules?: ParsedArchRules,
    maxResults = 20,
  ): Promise<Result<RefactorError, readonly SmartCompletionItem[]>> {
    const lang = detectLspLanguageForFile(relPath);
    if (lang === null) {
      return Err({
        kind: "LspUnavailable",
        language: extname(relPath) || "unknown",
        message: `No LSP language mapping for '${relPath}'.`,
      });
    }
    const clientRes = await this.getClient(lang);
    if (clientRes.tag === "Err") return clientRes;
    return clientRes.value.completions(relPath, line, column, archRules, maxResults);
  }

  async rename(
    relPath: string,
    line: number,
    column: number,
    newName: string,
  ): Promise<Result<RefactorError, RefactorPlan>> {
    const lang = detectLspLanguageForFile(relPath);
    if (lang === null) {
      return Err({
        kind: "LspUnavailable",
        language: extname(relPath) || "unknown",
        message: `No LSP language mapping for '${relPath}'.`,
      });
    }
    const clientRes = await this.getClient(lang);
    if (clientRes.tag === "Err") return clientRes;
    return clientRes.value.rename(relPath, line, column, newName);
  }

  async codeActions(
    relPath: string,
    line: number,
    column = 1,
    archRules?: ParsedArchRules,
  ): Promise<Result<RefactorError, readonly RefactorPlan[]>> {
    const lang = detectLspLanguageForFile(relPath);
    if (lang === null) {
      return Err({
        kind: "LspUnavailable",
        language: extname(relPath) || "unknown",
        message: `No LSP language mapping for '${relPath}'.`,
      });
    }
    const clientRes = await this.getClient(lang);
    if (clientRes.tag === "Err") return clientRes;
    return clientRes.value.codeActions(relPath, line, column, archRules);
  }

  async syncFile(relPath: string, content?: string): Promise<void> {
    const lang = detectLspLanguageForFile(relPath);
    if (lang === null) return;
    const active = this.activeClients.get(lang);
    if (active === undefined || active.isDisposed) return;
    active.syncDocument(relPath, content);
  }

  async disposeAll(): Promise<void> {
    if (this.disposePromise !== null) {
      return this.disposePromise;
    }

    this.disposed = true;
    this.disposePromise = (async (): Promise<void> => {
      const clientsToDispose = new Set<LspClient>(this.activeClients.values());

      for (const lang of ALL_LSP_LANGUAGES) {
        const pending = this.clientPromises.get(lang);
        if (pending !== undefined) {
          const res = await pending;
          if (res.tag === "Ok") {
            clientsToDispose.add(res.value);
          }
        }
      }

      this.clientPromises.clear();
      this.activeClients.clear();

      await Promise.all([...clientsToDispose].map((client) => client.dispose()));
    })();

    return this.disposePromise;
  }
}
