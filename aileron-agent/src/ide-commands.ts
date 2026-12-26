// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { Type, type Static } from "@mariozechner/pi-ai";
import {
  applyFileTextEdits,
  buildUnifiedEditPreview,
  detectLspLanguageForFile,
  findPolyglotSymbols,
  findPolyglotSymbolsWithLsp,
  findPolyglotUsages,
  findPolyglotUsagesWithLsp,
  findTsSymbolUsages,
  findTsWorkspaceSymbols,
  getPolyglotCompletionsWithLsp,
  planBarrelReexport,
  planPolyglotImplementInterface,
  planPolyglotImplementInterfaceWithLsp,
  planPolyglotQuickFixesWithLsp,
  planPolyglotRename,
  planPolyglotRenameWithLsp,
  planTsImplementInterface,
  planTsQuickFixes,
  planTsRename,
  type LspBackendManager,
  type RefactorAction,
  type RefactorPlan,
  type SmartCompletionItem,
  type SymbolOrLine,
  type SymbolOrPosition,
  type SymbolUsageItem,
  type WorkspaceSymbolItem,
} from "../../aileron-ide/src/index.ts";
import { getInMemorySmartCompletions } from "../../aileron-ide/src/mcp-server.ts";
import {
  evaluatePreEditWriteInWorkspace,
  isProtectedWingboxPolicyPath,
} from "../../aileron-ide/src/pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot } from "../../aileron-ide/src/protocol.ts";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";
import { resolveWorkspaceFile, type TsEngine } from "../../aileron-ide/src/ts-engine.ts";
import { normalizePosixRelPath } from "../../aileron-ide/src/wingbox-inspect.ts";
import type { IdeBus, IdeHintResult } from "./ide-bus.ts";
import type { MultiFileChange, TransactionError, TransactionVfs } from "./vfs/index.ts";

// ---------- Schemas & Public ADTs ----------

export const ideNavigateSchema = Type.Object({
  action: Type.Union(
    [
      Type.Literal("find_symbols"),
      Type.Literal("find_usages"),
      Type.Literal("smart_complete"),
    ],
    {
      description:
        "Read-only semantic IDE query: 'find_symbols' (workspace symbols), 'find_usages' (all references), or 'smart_complete' (type-guided, arch-filtered completions at line:column).",
    },
  ),
  query: Type.Optional(
    Type.String({ description: "Symbol name or substring query (for find_symbols)." }),
  ),
  path: Type.Optional(
    Type.String({
      description:
        "File path relative to workspace (required for smart_complete; optional scope for find_usages/find_symbols).",
    }),
  ),
  symbol: Type.Optional(
    Type.String({ description: "Symbol name (for find_usages or find_symbols)." }),
  ),
  line: Type.Optional(
    Type.Number({ description: "1-based line number (for smart_complete or find_usages)." }),
  ),
  column: Type.Optional(
    Type.Number({ description: "1-based column number (for smart_complete or find_usages)." }),
  ),
  content: Type.Optional(
    Type.String({
      description:
        "Optional unsaved in-memory file content overlay (for smart_complete without modifying disk).",
    }),
  ),
  maxResults: Type.Optional(
    Type.Number({ description: "Maximum number of results to return (default: 20)." }),
  ),
});

export const ideRefactorSchema = Type.Object({
  action: Type.Union(
    [
      Type.Literal("rename"),
      Type.Literal("implement"),
      Type.Literal("quick_fix"),
      Type.Literal("reexport"),
    ],
    {
      description:
        "Atomic multi-file semantic refactor in TransactionVfs: 'rename' (cross-file rename), 'implement' (materialize interface/abstract/protocol/trait stubs), 'quick_fix' (apply arch-filtered TS quick fix), or 'reexport' (update barrel export).",
    },
  ),
  path: Type.String({ description: "Target file path relative to workspace." }),
  symbol: Type.Optional(
    Type.String({
      description: "Symbol, class, interface, protocol, or trait name (for rename, implement, reexport, or disambiguating quick_fix).",
    }),
  ),
  newName: Type.Optional(
    Type.String({ description: "New identifier name (required for rename)." }),
  ),
  line: Type.Optional(
    Type.Number({ description: "1-based line number (optional target for rename, implement, or quick_fix)." }),
  ),
  column: Type.Optional(
    Type.Number({ description: "1-based column number (optional target for rename)." }),
  ),
  code: Type.Optional(
    Type.Number({
      description:
        "Optional TypeScript diagnostic code filter for quick_fix (e.g. 2304, 2420, 2515, 2739, 2741).",
    }),
  ),
});

export type IdeNavigateParams = Static<typeof ideNavigateSchema>;
export type IdeRefactorParams = Static<typeof ideRefactorSchema>;

export type IdeCommandAgentTool =
  | AgentTool<typeof ideNavigateSchema, undefined>
  | AgentTool<typeof ideRefactorSchema, undefined>;

export interface IdeCommandsContext {
  readonly workspaceRoot: string;
  readonly ideBus: IdeBus;
  readonly vfs: TransactionVfs;
  readonly wingboxBin?: string;
  readonly lspManager?: LspBackendManager;
  readonly onFilesMutated?: (
    changedRelPaths: readonly string[],
    beforeContentByPath: ReadonlyMap<string, string>,
  ) => void;
}

export interface IdeNavigateOutput {
  readonly action: IdeNavigateParams["action"];
  readonly formatted: string;
  readonly count: number;
  readonly symbols?: readonly WorkspaceSymbolItem[];
  readonly usages?: readonly SymbolUsageItem[];
  readonly completions?: readonly SmartCompletionItem[];
}

export interface IdeRefactorOutput {
  readonly action: RefactorAction;
  readonly description: string;
  readonly touchedFiles: readonly string[];
  readonly diffPreview: string;
  readonly hintResult: IdeHintResult;
  readonly formatted: string;
}

export interface AutoMaterializeResult {
  readonly relPath: string;
  readonly description: string;
  readonly diagnosticCode?: number;
  readonly fixName?: string;
  readonly diffPreview: string;
  readonly formatted: string;
}

interface MaterializedFileEdit {
  readonly relPath: string;
  readonly absPath: string;
  readonly beforeContent: string;
  readonly newContent: string;
}

// ---------- Constants ----------

const TS_JS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const TS_ONLY_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const DEFAULT_MAX_NAV_RESULTS = 20;
const MAX_NAV_RESULTS_CAP = 100;
const MAX_DIFF_PREVIEW_LINES = 24;

const AUTO_MATERIALIZE_IMPLEMENT_FIX_NAMES: ReadonlySet<string> = new Set([
  "fixClassIncorrectlyImplementsInterface",
  "fixClassDoesntImplementInheritedAbstractMember",
]);

// ---------- Pure Helpers ----------

export function isVfsAutoMaterializeEnabled(): boolean {
  return process.env["AILERON_VFS_AUTO_MATERIALIZE"] === "1";
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampMaxResults(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_MAX_NAV_RESULTS;
  }
  return Math.min(MAX_NAV_RESULTS_CAP, Math.floor(raw));
}

function normalizeWorkspacePath(
  workspaceRoot: string,
  rawPath: string,
): Result<string, { readonly absFile: string; readonly relPath: string }> {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return Err("Path must be non-empty.");
  }
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const rawAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalRoot, trimmed);
  const absFile = resolveWorkspaceFile(canonicalRoot, rawAbs);
  const relRaw = relative(canonicalRoot, absFile);
  if (relRaw.startsWith("..") || isAbsolute(relRaw)) {
    return Err(`Path escapes workspace root: ${rawPath}`);
  }
  const relPath = normalizePosixRelPath(relRaw);
  if (relPath.length === 0) {
    return Err(`Path must reference a file inside the workspace: ${rawPath}`);
  }
  return Ok({ absFile, relPath });
}

function toEngineRelPath(engine: TsEngine, absFile: string): string {
  return normalizePosixRelPath(relative(engine.workspaceRoot, absFile));
}

function rebaseRelPathToWorkspace(
  workspaceRoot: string,
  planBaseRoot: string,
  planRelPath: string,
): Result<string, { readonly absPath: string; readonly relPath: string }> {
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const absPath = resolveWorkspaceFile(canonicalRoot, resolve(planBaseRoot, planRelPath));
  const relRaw = relative(canonicalRoot, absPath);
  if (relRaw.startsWith("..") || isAbsolute(relRaw)) {
    return Err(`Refusing edit outside workspace root: ${planRelPath}`);
  }
  const relPath = normalizePosixRelPath(relRaw);
  if (relPath.length === 0) {
    return Err(`Invalid target file path in refactor plan: ${planRelPath}`);
  }
  return Ok({ absPath, relPath });
}

function formatTransactionError(error: TransactionError): string {
  switch (error.kind) {
    case "ValidationFailed":
      return error.failure.summary;
    case "InvalidPath":
      return `Invalid path ${error.path}: ${error.reason}`;
    case "PatchError":
      return `${error.path}: ${error.reason}`;
    case "CasError":
      return `VFS CAS error (${error.error.kind})`;
    case "IoError":
      return `${error.path}: ${error.message}`;
  }
}

function normalizeNavigateArgs(rawArgs: unknown): IdeNavigateParams {
  if (!isPlainRecord(rawArgs)) {
    throw new Error("ide_navigate requires a JSON object with an 'action' field.");
  }
  const action = rawArgs["action"];
  if (action !== "find_symbols" && action !== "find_usages" && action !== "smart_complete") {
    throw new Error(
      `Invalid ide_navigate action "${String(action)}". Expected "find_symbols", "find_usages", or "smart_complete".`,
    );
  }
  const pathVal =
    typeof rawArgs["path"] === "string"
      ? rawArgs["path"]
      : typeof rawArgs["file_path"] === "string"
        ? rawArgs["file_path"]
        : typeof rawArgs["filePath"] === "string"
          ? rawArgs["filePath"]
          : undefined;
  const maxVal =
    typeof rawArgs["maxResults"] === "number"
      ? rawArgs["maxResults"]
      : typeof rawArgs["max_results"] === "number"
        ? rawArgs["max_results"]
        : undefined;

  return {
    action,
    ...(typeof rawArgs["query"] === "string" ? { query: rawArgs["query"] } : {}),
    ...(pathVal !== undefined ? { path: pathVal } : {}),
    ...(typeof rawArgs["symbol"] === "string" ? { symbol: rawArgs["symbol"] } : {}),
    ...(typeof rawArgs["line"] === "number" ? { line: rawArgs["line"] } : {}),
    ...(typeof rawArgs["column"] === "number" ? { column: rawArgs["column"] } : {}),
    ...(typeof rawArgs["content"] === "string" ? { content: rawArgs["content"] } : {}),
    ...(maxVal !== undefined ? { maxResults: maxVal } : {}),
  };
}

function normalizeRefactorArgs(rawArgs: unknown): IdeRefactorParams {
  if (!isPlainRecord(rawArgs)) {
    throw new Error("ide_refactor requires a JSON object with 'action' and 'path' fields.");
  }
  const action = rawArgs["action"];
  if (
    action !== "rename" &&
    action !== "implement" &&
    action !== "quick_fix" &&
    action !== "reexport"
  ) {
    throw new Error(
      `Invalid ide_refactor action "${String(action)}". Expected "rename", "implement", "quick_fix", or "reexport".`,
    );
  }
  const pathVal =
    typeof rawArgs["path"] === "string"
      ? rawArgs["path"]
      : typeof rawArgs["file_path"] === "string"
        ? rawArgs["file_path"]
        : typeof rawArgs["filePath"] === "string"
          ? rawArgs["filePath"]
          : "";
  if (pathVal.trim().length === 0) {
    throw new Error("ide_refactor requires a non-empty 'path' string.");
  }
  const newNameVal =
    typeof rawArgs["newName"] === "string"
      ? rawArgs["newName"]
      : typeof rawArgs["new_name"] === "string"
        ? rawArgs["new_name"]
        : undefined;

  return {
    action,
    path: pathVal,
    ...(typeof rawArgs["symbol"] === "string" ? { symbol: rawArgs["symbol"] } : {}),
    ...(newNameVal !== undefined ? { newName: newNameVal } : {}),
    ...(typeof rawArgs["line"] === "number" ? { line: rawArgs["line"] } : {}),
    ...(typeof rawArgs["column"] === "number" ? { column: rawArgs["column"] } : {}),
    ...(typeof rawArgs["code"] === "number" ? { code: rawArgs["code"] } : {}),
  };
}

function rebaseWorkspaceSymbolItem(
  workspaceRoot: string,
  baseRoot: string,
  item: WorkspaceSymbolItem,
): WorkspaceSymbolItem {
  const rebased = rebaseRelPathToWorkspace(workspaceRoot, baseRoot, item.relPath);
  if (rebased.tag === "Err") return item;
  return { ...item, relPath: rebased.value.relPath };
}

function rebaseSymbolUsageItem(
  workspaceRoot: string,
  baseRoot: string,
  item: SymbolUsageItem,
): SymbolUsageItem {
  const rebased = rebaseRelPathToWorkspace(workspaceRoot, baseRoot, item.relPath);
  if (rebased.tag === "Err") return item;
  return { ...item, relPath: rebased.value.relPath };
}

function formatSymbolsOutput(query: string, items: readonly WorkspaceSymbolItem[]): string {
  if (items.length === 0) {
    return `No symbols found matching "${query}".`;
  }
  const lines: string[] = [`Symbols matching "${query}" (${items.length}):`];
  for (const item of items) {
    const container = item.containerName.length > 0 ? ` in ${item.containerName}` : "";
    const sig = item.signature !== undefined && item.signature.length > 0 ? ` -- ${item.signature}` : "";
    lines.push(
      `- ${item.kind} ${item.name} (${item.relPath}:${item.line}:${item.column})${container}${sig}`,
    );
  }
  return lines.join("\n");
}

function formatUsagesOutput(label: string, items: readonly SymbolUsageItem[]): string {
  if (items.length === 0) {
    return `No usages found for ${label}.`;
  }
  const uniqueFiles = new Set(items.map((u) => u.relPath));
  const lines: string[] = [
    `Usages of ${label} (${items.length} across ${uniqueFiles.size} file(s)):`,
  ];
  for (const item of items) {
    const span = item.endColumn > item.column ? `${item.column}-${item.endColumn}` : `${item.column}`;
    const defTag = item.isDefinition ? " [def]" : "";
    const preview = item.lineText.trim().slice(0, 140);
    lines.push(`- ${item.relPath}:${item.line}:${span}${defTag}  ${preview}`);
  }
  return lines.join("\n");
}

function formatCompletionsOutput(
  relPath: string,
  line: number,
  column: number,
  items: readonly SmartCompletionItem[],
): string {
  if (items.length === 0) {
    return `No completions found at ${relPath}:${line}:${column}.`;
  }
  const lines: string[] = [`Smart completions at ${relPath}:${line}:${column} (${items.length}):`];
  for (const item of items) {
    const matchTag = item.isTypeMatch ? " [type-match]" : "";
    const typePart = item.typeText.length > 0 ? `: ${item.typeText}` : "";
    const sourcePart = item.source !== undefined && item.source.length > 0 ? ` [import from ${item.source}]` : "";
    lines.push(`- ${item.name} (${item.kind})${typePart}${matchTag}${sourcePart}`);
  }
  return lines.join("\n");
}

// ---------- Core Engine: ide_navigate ----------

export function executeIdeNavigate(
  ctx: IdeCommandsContext,
  params: IdeNavigateParams,
): Result<string, IdeNavigateOutput> {
  const workspaceRoot = canonicalizeWorkspaceRoot(ctx.workspaceRoot);
  const maxResults = clampMaxResults(params.maxResults);

  if (params.action === "find_symbols") {
    const query = (params.query ?? params.symbol ?? "").trim();
    if (query.length === 0) {
      return Err("find_symbols requires a non-empty 'query' (or 'symbol') parameter.");
    }

    const merged: WorkspaceSymbolItem[] = [];
    const seen = new Set<string>();
    const pushItem = (item: WorkspaceSymbolItem): void => {
      const key = `${item.relPath}:${item.line}:${item.name}`;
      if (seen.has(key) || merged.length >= maxResults) return;
      seen.add(key);
      merged.push(item);
    };

    const scopedPath =
      params.path !== undefined && params.path.trim().length > 0 ? params.path.trim() : undefined;

    if (scopedPath !== undefined) {
      const pathRes = normalizeWorkspacePath(workspaceRoot, scopedPath);
      if (pathRes.tag === "Err") return pathRes;

      if (TS_JS_EXT_RE.test(pathRes.value.relPath)) {
        const engine = ctx.ideBus.getTsEngineForFile(pathRes.value.absFile);
        if (engine !== null) {
          engine.syncFiles([pathRes.value.absFile]);
          const tsRes = findTsWorkspaceSymbols(engine, query, maxResults);
          if (tsRes.tag === "Ok") {
            for (const item of tsRes.value) {
              pushItem(rebaseWorkspaceSymbolItem(workspaceRoot, engine.workspaceRoot, item));
            }
          }
        }
      } else {
        const polyRes = findPolyglotSymbols(workspaceRoot, query, ctx.wingboxBin);
        if (polyRes.tag === "Err") {
          return Err(polyRes.error.message);
        }
        for (const item of polyRes.value) {
          pushItem(item);
        }
      }
    } else {
      // Workspace-wide query: combine live TsEngine symbols + Wingbox polyglot symbols
      const engines: TsEngine[] = [];
      const seenRoots = new Set<string>();
      const wsEngine = ctx.ideBus.getTsEngineForWorkspace();
      if (wsEngine !== null) {
        seenRoots.add(wsEngine.workspaceRoot);
        engines.push(wsEngine);
      }
      for (const loaded of ctx.ideBus.getLoadedTsEngines()) {
        if (!seenRoots.has(loaded.workspaceRoot)) {
          seenRoots.add(loaded.workspaceRoot);
          engines.push(loaded);
        }
      }
      for (const engine of engines) {
        engine.syncFiles();
        const tsRes = findTsWorkspaceSymbols(engine, query, maxResults);
        if (tsRes.tag === "Ok") {
          for (const item of tsRes.value) {
            pushItem(rebaseWorkspaceSymbolItem(workspaceRoot, engine.workspaceRoot, item));
          }
        }
      }

      const polyRes = findPolyglotSymbols(workspaceRoot, query, ctx.wingboxBin);
      if (polyRes.tag === "Ok") {
        for (const item of polyRes.value) {
          pushItem(item);
        }
      }
    }

    return Ok({
      action: "find_symbols",
      formatted: formatSymbolsOutput(query, merged),
      count: merged.length,
      symbols: merged,
    });
  }

  if (params.action === "find_usages") {
    const symbolName = params.symbol?.trim() ?? params.query?.trim();
    const scopedPath =
      params.path !== undefined && params.path.trim().length > 0 ? params.path.trim() : undefined;

    if (scopedPath !== undefined) {
      const pathRes = normalizeWorkspacePath(workspaceRoot, scopedPath);
      if (pathRes.tag === "Err") return pathRes;

      if (TS_JS_EXT_RE.test(pathRes.value.relPath)) {
        const engine = ctx.ideBus.getTsEngineForFile(pathRes.value.absFile);
        if (engine === null) {
          return Err(`Failed to initialize TypeScript engine for ${pathRes.value.relPath}.`);
        }
        engine.syncFiles([pathRes.value.absFile]);
        let target: SymbolOrPosition;
        if (params.line !== undefined && params.column !== undefined) {
          target = { line: params.line, column: params.column };
        } else if (symbolName !== undefined && symbolName.length > 0) {
          target =
            params.line !== undefined
              ? { symbol: symbolName, line: params.line }
              : { symbol: symbolName };
        } else {
          return Err(
            "find_usages on a TypeScript/JavaScript file requires 'symbol' or both 'line' and 'column'.",
          );
        }

        const usagesRes = findTsSymbolUsages(
          engine,
          toEngineRelPath(engine, pathRes.value.absFile),
          target,
        );
        if (usagesRes.tag === "Err") {
          return Err(usagesRes.error.message);
        }
        const rebased = usagesRes.value
          .map((u) => rebaseSymbolUsageItem(workspaceRoot, engine.workspaceRoot, u))
          .slice(0, maxResults);
        const label =
          symbolName !== undefined && symbolName.length > 0
            ? `'${symbolName}'`
            : `${pathRes.value.relPath}:${params.line}:${params.column}`;
        return Ok({
          action: "find_usages",
          formatted: formatUsagesOutput(label, rebased),
          count: rebased.length,
          usages: rebased,
        });
      }

      if (symbolName === undefined || symbolName.length === 0) {
        return Err("find_usages on non-TypeScript files requires a 'symbol' parameter.");
      }
      const polyRes = findPolyglotUsages(workspaceRoot, symbolName, ctx.wingboxBin);
      if (polyRes.tag === "Err") {
        return Err(polyRes.error.message);
      }
      const sliced = polyRes.value.slice(0, maxResults);
      return Ok({
        action: "find_usages",
        formatted: formatUsagesOutput(`'${symbolName}'`, sliced),
        count: sliced.length,
        usages: sliced,
      });
    }

    // No path specified: query Wingbox polyglot usages, falling back to TsEngine symbol lookup
    if (symbolName === undefined || symbolName.length === 0) {
      return Err("find_usages requires 'symbol' (or 'path' + 'line'/'column').");
    }
    const polyRes = findPolyglotUsages(workspaceRoot, symbolName, ctx.wingboxBin);
    if (polyRes.tag === "Ok" && polyRes.value.length > 0) {
      const sliced = polyRes.value.slice(0, maxResults);
      return Ok({
        action: "find_usages",
        formatted: formatUsagesOutput(`'${symbolName}'`, sliced),
        count: sliced.length,
        usages: sliced,
      });
    }

    const wsEngine = ctx.ideBus.getTsEngineForWorkspace();
    if (wsEngine !== null) {
      wsEngine.syncFiles();
      const symRes = findTsWorkspaceSymbols(wsEngine, symbolName, 10);
      if (symRes.tag === "Ok" && symRes.value.length > 0) {
        const exact = symRes.value.find((s) => s.name === symbolName) ?? symRes.value[0];
        if (exact !== undefined) {
          const tsUsages = findTsSymbolUsages(wsEngine, exact.relPath, {
            line: exact.line,
            column: exact.column,
          });
          if (tsUsages.tag === "Ok") {
            const rebased = tsUsages.value
              .map((u) => rebaseSymbolUsageItem(workspaceRoot, wsEngine.workspaceRoot, u))
              .slice(0, maxResults);
            return Ok({
              action: "find_usages",
              formatted: formatUsagesOutput(`'${symbolName}'`, rebased),
              count: rebased.length,
              usages: rebased,
            });
          }
        }
      }
    }

    if (polyRes.tag === "Err") {
      return Err(polyRes.error.message);
    }
    return Ok({
      action: "find_usages",
      formatted: formatUsagesOutput(`'${symbolName}'`, []),
      count: 0,
      usages: [],
    });
  }

  // smart_complete
  if (params.path === undefined || params.path.trim().length === 0) {
    return Err("smart_complete requires 'path', 'line', and 'column'.");
  }
  if (params.line === undefined || params.column === undefined) {
    return Err("smart_complete requires numeric 1-based 'line' and 'column'.");
  }
  const pathRes = normalizeWorkspacePath(workspaceRoot, params.path);
  if (pathRes.tag === "Err") return pathRes;

  if (!TS_JS_EXT_RE.test(pathRes.value.relPath)) {
    return Err(`smart_complete is supported for TypeScript/JavaScript files (got ${pathRes.value.relPath}).`);
  }

  const engine = ctx.ideBus.getTsEngineForFile(pathRes.value.absFile);
  if (engine === null) {
    return Err(`Failed to initialize TypeScript engine for ${pathRes.value.relPath}.`);
  }
  const archRules = ctx.ideBus.loadWorkspaceArchRules();
  const engineRelPath = toEngineRelPath(engine, pathRes.value.absFile);
  const compRes = getInMemorySmartCompletions(engine, engineRelPath, params.line, params.column, {
    ...(params.content !== undefined ? { content: params.content } : {}),
    ...(archRules !== undefined ? { archRules } : {}),
    maxResults,
  });
  if (compRes.tag === "Err") {
    return Err(compRes.error.message);
  }
  const allowed = compRes.value.filter((item) => item.archAllowed);
  return Ok({
    action: "smart_complete",
    formatted: formatCompletionsOutput(
      pathRes.value.relPath,
      params.line,
      params.column,
      allowed,
    ),
    count: allowed.length,
    completions: allowed,
  });
}

/**
 * Async semantic navigation router:
 * 1) TS/JS -> in-process `TsEngine`
 * 2) Go / Python / Rust / C# / C++ -> lazy `LspBackendManager` (when enabled & binary installed)
 *    with `.wingbox/config.yaml` arch-rule filtering -> seamless fallback to Wingbox.
 */
export async function executeIdeNavigateAsync(
  ctx: IdeCommandsContext,
  params: IdeNavigateParams,
): Promise<Result<string, IdeNavigateOutput>> {
  const workspaceRoot = canonicalizeWorkspaceRoot(ctx.workspaceRoot);
  const maxResults = clampMaxResults(params.maxResults);
  const scopedPath =
    params.path !== undefined && params.path.trim().length > 0 ? params.path.trim() : undefined;

  if (scopedPath !== undefined) {
    const pathRes = normalizeWorkspacePath(workspaceRoot, scopedPath);
    if (pathRes.tag === "Err") return pathRes;
    const { relPath } = pathRes.value;

    if (!TS_JS_EXT_RE.test(relPath) && detectLspLanguageForFile(relPath) !== null) {
      if (params.action === "find_symbols") {
        const query = (params.query ?? params.symbol ?? "").trim();
        if (query.length === 0) {
          return Err("find_symbols requires a non-empty 'query' (or 'symbol') parameter.");
        }
        const res = await findPolyglotSymbolsWithLsp(workspaceRoot, query, relPath, {
          ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
          ...(ctx.wingboxBin !== undefined ? { wingboxBin: ctx.wingboxBin } : {}),
          maxResults,
        });
        if (res.tag === "Err") return Err(res.error.message);
        const sliced = res.value.slice(0, maxResults);
        return Ok({
          action: "find_symbols",
          formatted: formatSymbolsOutput(query, sliced),
          count: sliced.length,
          symbols: sliced,
        });
      }

      if (params.action === "find_usages") {
        const symbolName = params.symbol?.trim() ?? params.query?.trim();
        const res = await findPolyglotUsagesWithLsp(
          workspaceRoot,
          {
            relPath,
            ...(symbolName !== undefined && symbolName.length > 0 ? { symbol: symbolName } : {}),
            ...(params.line !== undefined ? { line: params.line } : {}),
            ...(params.column !== undefined ? { column: params.column } : {}),
          },
          {
            ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
            ...(ctx.wingboxBin !== undefined ? { wingboxBin: ctx.wingboxBin } : {}),
            maxResults,
          },
        );
        if (res.tag === "Err") return Err(res.error.message);
        const sliced = res.value.slice(0, maxResults);
        const label =
          symbolName !== undefined && symbolName.length > 0
            ? `'${symbolName}'`
            : `${relPath}:${params.line ?? 1}:${params.column ?? 1}`;
        return Ok({
          action: "find_usages",
          formatted: formatUsagesOutput(label, sliced),
          count: sliced.length,
          usages: sliced,
        });
      }

      if (params.action === "smart_complete") {
        if (params.line === undefined || params.column === undefined) {
          return Err("smart_complete requires numeric 1-based 'line' and 'column'.");
        }
        const archRules = ctx.ideBus.loadWorkspaceArchRules();
        if (params.content !== undefined && ctx.lspManager !== undefined) {
          await ctx.lspManager.syncFile(relPath, params.content);
        }
        try {
          const compRes = await getPolyglotCompletionsWithLsp(
            workspaceRoot,
            relPath,
            params.line,
            params.column,
            {
              ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
              ...(archRules !== undefined ? { archRules } : {}),
              maxResults,
            },
          );
          if (compRes.tag === "Err") return Err(compRes.error.message);
          const allowed = compRes.value.filter((item) => item.archAllowed);
          return Ok({
            action: "smart_complete",
            formatted: formatCompletionsOutput(relPath, params.line, params.column, allowed),
            count: allowed.length,
            completions: allowed,
          });
        } finally {
          if (params.content !== undefined && ctx.lspManager !== undefined) {
            await ctx.lspManager.syncFile(relPath);
          }
        }
      }
    }
  }

  return executeIdeNavigate(ctx, params);
}

// ---------- Shared Plan Materialization & Atomic VFS Execution ----------

function materializeAndValidatePlan(
  workspaceRoot: string,
  planBaseRoot: string,
  plan: RefactorPlan,
): Result<string, readonly MaterializedFileEdit[]> {
  if (plan.files.length === 0) {
    return Err(`Refactor plan '${plan.description}' produced no file edits.`);
  }

  const materialized: MaterializedFileEdit[] = [];

  for (const fileEdit of plan.files) {
    const rebased = rebaseRelPathToWorkspace(workspaceRoot, planBaseRoot, fileEdit.relPath);
    if (rebased.tag === "Err") return rebased;

    const { absPath, relPath } = rebased.value;
    if (isProtectedWingboxPolicyPath(relPath)) {
      return Err(
        `BLOCKED (FILE NOT MODIFIED): Refusing to modify protected policy file '${relPath}'.`,
      );
    }

    let beforeContent = "";
    if (existsSync(absPath)) {
      try {
        beforeContent = readFileSync(absPath, "utf8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return Err(`Failed reading ${relPath}: ${msg}`);
      }
    }

    const applied = applyFileTextEdits(beforeContent, fileEdit.edits);
    if (applied.tag === "Err") {
      return Err(`${relPath}: ${applied.error.message}`);
    }

    // Run pre-edit policy, syntax, and arch gate validation on EVERY target file BEFORE touching disk.
    const gateRes = evaluatePreEditWriteInWorkspace(
      workspaceRoot,
      "write",
      { path: relPath, content: applied.value },
      { enableSyntaxGate: true, enableArchGate: true },
    );
    if (gateRes.tag === "Err") {
      return Err(`Pre-edit validation failed for ${relPath}: ${gateRes.error.message}`);
    }
    if (gateRes.value.tag === "Block") {
      return Err(gateRes.value.reason);
    }

    materialized.push({
      relPath,
      absPath,
      beforeContent,
      newContent: applied.value,
    });
  }

  return Ok(materialized);
}

function refreshTsEnginesForAbsPaths(
  ideBus: IdeBus,
  absPaths: readonly string[],
): void {
  const tsAbsPaths = absPaths.filter((p) => TS_JS_EXT_RE.test(p));
  if (tsAbsPaths.length === 0) return;

  const refreshedRoots = new Set<string>();
  for (const absPath of tsAbsPaths) {
    const engine = ideBus.getTsEngineForFile(absPath);
    if (engine !== null && !refreshedRoots.has(engine.workspaceRoot)) {
      refreshedRoots.add(engine.workspaceRoot);
      engine.syncFiles(tsAbsPaths);
    }
  }
  for (const engine of ideBus.getLoadedTsEngines()) {
    if (!refreshedRoots.has(engine.workspaceRoot)) {
      refreshedRoots.add(engine.workspaceRoot);
      engine.syncFiles(tsAbsPaths);
    }
  }
}

function reconcileIdeBusAfterMultiFileEdit(
  ideBus: IdeBus,
  materialized: readonly MaterializedFileEdit[],
): IdeHintResult {
  const formattedLines: string[] = [];
  let tsCount = 0;
  let impactCount = 0;
  let archCount = 0;
  let inspectCount = 0;

  for (const item of materialized) {
    const res = ideBus.afterEdit(item.relPath, {
      isNewFile: item.beforeContent.length === 0,
      beforeContent: item.beforeContent,
    });
    if (res.formatted.length > 0) {
      formattedLines.push(res.formatted);
    }
    tsCount += res.counts.ts;
    impactCount += res.counts.impact;
    archCount += res.counts.arch;
    inspectCount += res.counts.inspect;
  }

  return {
    formatted: formattedLines.join("\n"),
    counts: {
      total: tsCount + impactCount + archCount + inspectCount,
      ts: tsCount,
      impact: impactCount,
      arch: archCount,
      shell: 0,
      map: 0,
      inspect: inspectCount,
    },
  };
}

function commitRefactorPlan(
  ctx: IdeCommandsContext,
  workspaceRoot: string,
  planBaseRoot: string,
  plan: RefactorPlan,
): Result<string, { readonly output: IdeRefactorOutput; readonly materialized: readonly MaterializedFileEdit[] }> {
  const matRes = materializeAndValidatePlan(workspaceRoot, planBaseRoot, plan);
  if (matRes.tag === "Err") {
    return matRes;
  }
  const materialized = matRes.value;

  const vfsChanges: readonly MultiFileChange[] = materialized.map((m) => ({
    relPath: m.relPath,
    newContent: m.newContent,
  }));

  const commitRes = ctx.vfs.stageMultiFileAndCommit(
    vfsChanges,
    `ide_refactor(${plan.action}): ${plan.description}`,
  );
  if (commitRes.tag === "Err") {
    return Err(formatTransactionError(commitRes.error));
  }

  const touchedFiles = materialized.map((m) => m.relPath);
  const absTouched = materialized.map((m) => m.absPath);
  const beforeContentByPath = new Map<string, string>(
    materialized.map((m) => [m.relPath, m.beforeContent]),
  );

  // Refresh TsEngine, invalidate context-cache, and reconcile OpenProblems via IdeBus.afterEdit
  refreshTsEnginesForAbsPaths(ctx.ideBus, absTouched);
  ctx.onFilesMutated?.(touchedFiles, beforeContentByPath);
  const hintResult = reconcileIdeBusAfterMultiFileEdit(ctx.ideBus, materialized);

  const diffBlocks = materialized.map((m) =>
    buildUnifiedEditPreview(m.relPath, m.beforeContent, m.newContent, MAX_DIFF_PREVIEW_LINES),
  );
  const diffPreview = diffBlocks.join("\n\n");

  const header = `Applied ${plan.action} across ${materialized.length} file(s): ${plan.description}`;
  const sections: string[] = [header];
  if (diffPreview.length > 0) {
    sections.push(diffPreview);
  }
  if (hintResult.formatted.length > 0) {
    sections.push(hintResult.formatted);
  }

  return Ok({
    materialized,
    output: {
      action: plan.action,
      description: plan.description,
      touchedFiles,
      diffPreview,
      hintResult,
      formatted: sections.join("\n"),
    },
  });
}

// ---------- Core Engine: ide_refactor ----------

export function executeIdeRefactor(
  ctx: IdeCommandsContext,
  params: IdeRefactorParams,
): Result<string, IdeRefactorOutput> {
  const workspaceRoot = canonicalizeWorkspaceRoot(ctx.workspaceRoot);
  if (isProtectedWingboxPolicyPath(params.path)) {
    return Err(
      `BLOCKED (FILE NOT MODIFIED): Refusing to refactor protected policy path '${params.path}'.`,
    );
  }

  const pathRes = normalizeWorkspacePath(workspaceRoot, params.path);
  if (pathRes.tag === "Err") return pathRes;
  const { absFile, relPath } = pathRes.value;

  if (isProtectedWingboxPolicyPath(relPath)) {
    return Err(
      `BLOCKED (FILE NOT MODIFIED): Refusing to refactor protected policy path '${relPath}'.`,
    );
  }

  const isTsJs = TS_JS_EXT_RE.test(relPath);
  let plan: RefactorPlan;
  let planBaseRoot = workspaceRoot;

  if (params.action === "rename") {
    const newName = params.newName?.trim() ?? "";
    if (newName.length === 0) {
      return Err("ide_refactor(rename) requires a non-empty 'newName' parameter.");
    }

    if (isTsJs) {
      const engine = ctx.ideBus.getTsEngineForFile(absFile);
      if (engine === null) {
        return Err(`Failed to initialize TypeScript engine for ${relPath}.`);
      }
      engine.syncFiles([absFile]);
      let target: SymbolOrPosition;
      if (params.line !== undefined && params.column !== undefined) {
        target = { line: params.line, column: params.column };
      } else if (params.symbol !== undefined && params.symbol.trim().length > 0) {
        target =
          params.line !== undefined
            ? { symbol: params.symbol.trim(), line: params.line }
            : { symbol: params.symbol.trim() };
      } else {
        return Err(
          "ide_refactor(rename) on TypeScript/JavaScript files requires 'symbol' or both 'line' and 'column'.",
        );
      }

      const planRes = planTsRename(engine, toEngineRelPath(engine, absFile), target, newName);
      if (planRes.tag === "Err") {
        return Err(planRes.error.message);
      }
      plan = planRes.value;
      planBaseRoot = engine.workspaceRoot;
    } else {
      const symbolName = params.symbol?.trim() ?? "";
      if (symbolName.length === 0) {
        return Err("ide_refactor(rename) on non-TypeScript files requires a 'symbol' parameter.");
      }
      const planRes = planPolyglotRename(workspaceRoot, symbolName, newName, ctx.wingboxBin);
      if (planRes.tag === "Err") {
        return Err(planRes.error.message);
      }
      plan = planRes.value;
      planBaseRoot = workspaceRoot;
    }
  } else if (params.action === "implement") {
    if (isTsJs) {
      const engine = ctx.ideBus.getTsEngineForFile(absFile);
      if (engine === null) {
        return Err(`Failed to initialize TypeScript engine for ${relPath}.`);
      }
      engine.syncFiles([absFile]);
      let symbolOrLine: SymbolOrLine | undefined;
      if (params.symbol !== undefined && params.symbol.trim().length > 0) {
        symbolOrLine =
          params.line !== undefined
            ? { symbol: params.symbol.trim(), line: params.line }
            : { symbol: params.symbol.trim() };
      } else if (params.line !== undefined) {
        symbolOrLine = params.line;
      }

      const planRes = planTsImplementInterface(
        engine,
        toEngineRelPath(engine, absFile),
        symbolOrLine,
      );
      if (planRes.tag === "Err") {
        return Err(planRes.error.message);
      }
      plan = planRes.value;
      planBaseRoot = engine.workspaceRoot;
    } else {
      const interfaceName = params.symbol?.trim() ?? "";
      if (interfaceName.length === 0) {
        return Err(
          "ide_refactor(implement) on non-TypeScript files requires 'symbol' (interface/protocol/trait name).",
        );
      }
      const planRes = planPolyglotImplementInterface(workspaceRoot, relPath, interfaceName);
      if (planRes.tag === "Err") {
        return Err(planRes.error.message);
      }
      plan = planRes.value;
      planBaseRoot = workspaceRoot;
    }
  } else if (params.action === "quick_fix") {
    if (!isTsJs) {
      return Err(`ide_refactor(quick_fix) is supported for TypeScript/JavaScript files (got ${relPath}).`);
    }
    const engine = ctx.ideBus.getTsEngineForFile(absFile);
    if (engine === null) {
      return Err(`Failed to initialize TypeScript engine for ${relPath}.`);
    }
    engine.syncFiles([absFile]);
    const archRules = ctx.ideBus.loadWorkspaceArchRules();
    const plansRes = planTsQuickFixes(engine, toEngineRelPath(engine, absFile), {
      ...(params.line !== undefined ? { line: params.line } : {}),
      ...(params.code !== undefined ? { codes: [params.code] } : {}),
      ...(archRules !== undefined ? { archRules } : {}),
    });
    if (plansRes.tag === "Err") {
      return Err(plansRes.error.message);
    }
    if (plansRes.value.length === 0) {
      return Err(`No applicable arch-compliant quick fix found in ${relPath}.`);
    }

    const symHint = params.symbol?.trim();
    const chosen =
      symHint !== undefined && symHint.length > 0
        ? plansRes.value.find(
            (p) =>
              p.description.includes(symHint) ||
              p.summary.includes(symHint),
          ) ?? plansRes.value[0]
        : plansRes.value[0];
    if (chosen === undefined) {
      return Err(`No applicable arch-compliant quick fix found in ${relPath}.`);
    }
    plan = chosen;
    planBaseRoot = engine.workspaceRoot;
  } else {
    // reexport
    const symbolName = params.symbol?.trim() ?? "";
    if (symbolName.length === 0) {
      return Err("ide_refactor(reexport) requires a non-empty 'symbol' parameter.");
    }
    const planRes = planBarrelReexport(workspaceRoot, relPath, symbolName);
    if (planRes.tag === "Err") {
      return Err(planRes.error.message);
    }
    plan = planRes.value;
    planBaseRoot = workspaceRoot;
  }

  // Materialize + run pre-edit policy/syntax/arch gates on EVERY planned file before touching disk
  const committed = commitRefactorPlan(ctx, workspaceRoot, planBaseRoot, plan);
  if (committed.tag === "Err") {
    return committed;
  }
  return Ok(committed.value.output);
}

/**
 * Async semantic refactor router:
 * 1) TS/JS (and `reexport`) -> in-process `TsEngine`
 * 2) Go / Python / Rust / C# / C++ -> try `LspBackendManager` (lazy, arch-filtered) ->
 *    seamlessly fall back to Wingbox (`usages --json`) + AST stub synthesis.
 * Commits atomically through `TransactionVfs.stageMultiFileAndCommit` and syncs active LSP docs.
 */
export async function executeIdeRefactorAsync(
  ctx: IdeCommandsContext,
  params: IdeRefactorParams,
): Promise<Result<string, IdeRefactorOutput>> {
  const workspaceRoot = canonicalizeWorkspaceRoot(ctx.workspaceRoot);
  if (isProtectedWingboxPolicyPath(params.path)) {
    return Err(
      `BLOCKED (FILE NOT MODIFIED): Refusing to refactor protected policy path '${params.path}'.`,
    );
  }

  const pathRes = normalizeWorkspacePath(workspaceRoot, params.path);
  if (pathRes.tag === "Err") return pathRes;
  const { relPath } = pathRes.value;

  if (isProtectedWingboxPolicyPath(relPath)) {
    return Err(
      `BLOCKED (FILE NOT MODIFIED): Refusing to refactor protected policy path '${relPath}'.`,
    );
  }

  if (
    TS_JS_EXT_RE.test(relPath) ||
    params.action === "reexport" ||
    detectLspLanguageForFile(relPath) === null
  ) {
    return executeIdeRefactor(ctx, params);
  }

  const archRules = ctx.ideBus.loadWorkspaceArchRules();
  let plan: RefactorPlan;

  if (params.action === "rename") {
    const newName = params.newName?.trim() ?? "";
    if (newName.length === 0) {
      return Err("ide_refactor(rename) requires a non-empty 'newName' parameter.");
    }
    const symbolName = params.symbol?.trim();
    const planRes = await planPolyglotRenameWithLsp(
      workspaceRoot,
      {
        relPath,
        ...(symbolName !== undefined && symbolName.length > 0 ? { symbol: symbolName } : {}),
        ...(params.line !== undefined ? { line: params.line } : {}),
        ...(params.column !== undefined ? { column: params.column } : {}),
      },
      newName,
      {
        ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
        ...(ctx.wingboxBin !== undefined ? { wingboxBin: ctx.wingboxBin } : {}),
      },
    );
    if (planRes.tag === "Err") return Err(planRes.error.message);
    plan = planRes.value;
  } else if (params.action === "implement") {
    const interfaceName = params.symbol?.trim() ?? "";
    if (interfaceName.length === 0) {
      return Err(
        "ide_refactor(implement) on non-TypeScript files requires 'symbol' (interface/protocol/trait name).",
      );
    }
    const planRes = await planPolyglotImplementInterfaceWithLsp(
      workspaceRoot,
      relPath,
      interfaceName,
      {
        ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
        ...(archRules !== undefined ? { archRules } : {}),
        ...(params.line !== undefined ? { line: params.line } : {}),
        ...(params.column !== undefined ? { column: params.column } : {}),
      },
    );
    if (planRes.tag === "Err") return Err(planRes.error.message);
    plan = planRes.value;
  } else {
    // quick_fix via LSP codeAction (filtered by .wingbox/config.yaml arch rules)
    const plansRes = await planPolyglotQuickFixesWithLsp(workspaceRoot, relPath, {
      ...(ctx.lspManager !== undefined ? { lspManager: ctx.lspManager } : {}),
      ...(archRules !== undefined ? { archRules } : {}),
      ...(params.line !== undefined ? { line: params.line } : {}),
      ...(params.column !== undefined ? { column: params.column } : {}),
    });
    if (plansRes.tag === "Err") return Err(plansRes.error.message);
    if (plansRes.value.length === 0) {
      return Err(`No applicable arch-compliant quick fix found in ${relPath}.`);
    }
    const symHint = params.symbol?.trim();
    const chosen =
      symHint !== undefined && symHint.length > 0
        ? plansRes.value.find(
            (p) => p.description.includes(symHint) || p.summary.includes(symHint),
          ) ?? plansRes.value[0]
        : plansRes.value[0];
    if (chosen === undefined) {
      return Err(`No applicable arch-compliant quick fix found in ${relPath}.`);
    }
    plan = chosen;
  }

  const committed = commitRefactorPlan(ctx, workspaceRoot, workspaceRoot, plan);
  if (committed.tag === "Err") {
    return committed;
  }

  if (ctx.lspManager !== undefined) {
    await Promise.all(
      committed.value.materialized.map((m) => ctx.lspManager!.syncFile(m.relPath, m.newContent)),
    );
  }

  return Ok(committed.value.output);
}

// ---------- Opt-In VFS Auto-Materialization (AILERON_VFS_AUTO_MATERIALIZE=1) ----------

/**
 * Deterministically auto-materialize unambiguous `TS2420`/`TS2515` interface/abstract stubs
 * OR a single unambiguous arch-compliant `TS2304` import immediately after an `edit`/`write`
 * when `AILERON_VFS_AUTO_MATERIALIZE=1` is set.
 * Returns null when disabled, non-TS, ambiguous, or blocked by policy/arch gates.
 * NEVER silent: callers MUST append `result.formatted` (`[vfs-auto-materialized] ...`) to tool output.
 */
export function tryAutoMaterializeAfterEdit(
  ctx: IdeCommandsContext,
  filePath: string,
): AutoMaterializeResult | null {
  if (!isVfsAutoMaterializeEnabled()) {
    return null;
  }

  const workspaceRoot = canonicalizeWorkspaceRoot(ctx.workspaceRoot);
  const pathRes = normalizeWorkspacePath(workspaceRoot, filePath);
  if (pathRes.tag === "Err") {
    return null;
  }
  const { absFile, relPath } = pathRes.value;
  if (!TS_ONLY_EXT_RE.test(relPath) || isProtectedWingboxPolicyPath(relPath) || !existsSync(absFile)) {
    return null;
  }

  const engine = ctx.ideBus.getTsEngineForFile(absFile);
  if (engine === null) {
    return null;
  }
  engine.syncFiles([absFile]);
  const engineRelPath = toEngineRelPath(engine, absFile);
  const archRules = ctx.ideBus.loadWorkspaceArchRules();

  let selectedPlan: RefactorPlan | null = null;

  // 1. Unambiguous TS2420 / TS2515 (missing interface / abstract members)
  const implPlansRes = planTsQuickFixes(engine, engineRelPath, {
    codes: [2420, 2515],
    ...(archRules !== undefined ? { archRules } : {}),
  });
  if (implPlansRes.tag === "Ok") {
    const singleFileImplPlans = implPlansRes.value.filter(
      (p) =>
        p.files.length === 1 &&
        p.fixName !== undefined &&
        AUTO_MATERIALIZE_IMPLEMENT_FIX_NAMES.has(p.fixName),
    );
    if (singleFileImplPlans.length === 1 && singleFileImplPlans[0] !== undefined) {
      selectedPlan = singleFileImplPlans[0];
    }
  }

  // 2. Single unambiguous arch-compliant TS2304 fixImport
  if (selectedPlan === null) {
    const importPlansRes = planTsQuickFixes(engine, engineRelPath, {
      codes: [2304],
      ...(archRules !== undefined ? { archRules } : {}),
    });
    if (importPlansRes.tag === "Ok") {
      const importPlans = importPlansRes.value.filter(
        (p) => p.files.length === 1 && p.fixName === "import",
      );
      if (importPlans.length === 1 && importPlans[0] !== undefined) {
        selectedPlan = importPlans[0];
      }
    }
  }

  if (selectedPlan === null) {
    return null;
  }

  const matRes = materializeAndValidatePlan(workspaceRoot, engine.workspaceRoot, selectedPlan);
  if (matRes.tag === "Err" || matRes.value.length !== 1) {
    return null;
  }
  const targetEdit = matRes.value[0];
  if (targetEdit === undefined || targetEdit.relPath !== relPath) {
    return null;
  }
  if (targetEdit.newContent === targetEdit.beforeContent) {
    return null;
  }

  const commitRes = ctx.vfs.stageMultiFileAndCommit(
    [{ relPath: targetEdit.relPath, newContent: targetEdit.newContent }],
    `vfs-auto-materialize: ${selectedPlan.description}`,
  );
  if (commitRes.tag === "Err") {
    return null;
  }

  refreshTsEnginesForAbsPaths(ctx.ideBus, [targetEdit.absPath]);
  ctx.onFilesMutated?.(
    [targetEdit.relPath],
    new Map<string, string>([[targetEdit.relPath, targetEdit.beforeContent]]),
  );

  const diffPreview = buildUnifiedEditPreview(
    targetEdit.relPath,
    targetEdit.beforeContent,
    targetEdit.newContent,
    MAX_DIFF_PREVIEW_LINES,
  );
  const formatted = `[vfs-auto-materialized] ${selectedPlan.description}\n${diffPreview}`;

  return {
    relPath: targetEdit.relPath,
    description: selectedPlan.description,
    ...(selectedPlan.diagnosticCode !== undefined
      ? { diagnosticCode: selectedPlan.diagnosticCode }
      : {}),
    ...(selectedPlan.fixName !== undefined ? { fixName: selectedPlan.fixName } : {}),
    diffPreview,
    formatted,
  };
}

// ---------- AgentTool Factories ----------

export function createIdeNavigateTool(
  ctx: IdeCommandsContext,
): AgentTool<typeof ideNavigateSchema, undefined> {
  return {
    name: "ide_navigate",
    label: "ide_navigate",
    description:
      "Read-only semantic IDE navigation: find workspace symbols (find_symbols), find all symbol references/callers (find_usages), or get type-guided arch-filtered completions at a line:column (smart_complete).",
    parameters: ideNavigateSchema,
    prepareArguments: normalizeNavigateArgs,
    async execute(
      _toolCallId: string,
      params: IdeNavigateParams,
    ): Promise<AgentToolResult<undefined>> {
      const res = await executeIdeNavigateAsync(ctx, params);
      if (res.tag === "Err") {
        throw new Error(res.error);
      }
      return {
        content: [{ type: "text", text: res.value.formatted }],
        details: undefined,
      };
    },
  };
}

export function createIdeRefactorTool(
  ctx: IdeCommandsContext,
): AgentTool<typeof ideRefactorSchema, undefined> {
  return {
    name: "ide_refactor",
    label: "ide_refactor",
    description:
      "Atomic multi-file semantic refactoring in TransactionVfs with architecture/policy gates and rollback: cross-file rename (rename), materialize interface/abstract/protocol/trait stubs (implement), apply arch-filtered TS quick fix (quick_fix), or update barrel exports (reexport).",
    parameters: ideRefactorSchema,
    prepareArguments: normalizeRefactorArgs,
    async execute(
      _toolCallId: string,
      params: IdeRefactorParams,
    ): Promise<AgentToolResult<undefined>> {
      const res = await executeIdeRefactorAsync(ctx, params);
      if (res.tag === "Err") {
        throw new Error(res.error);
      }
      return {
        content: [{ type: "text", text: res.value.formatted }],
        details: undefined,
      };
    },
  };
}

export function createIdeCommandTools(ctx: IdeCommandsContext): IdeCommandAgentTool[] {
  return [createIdeNavigateTool(ctx), createIdeRefactorTool(ctx)];
}

export function resolveAbsWorkspacePath(workspaceRoot: string, relPath: string): string {
  return join(canonicalizeWorkspaceRoot(workspaceRoot), relPath);
}
