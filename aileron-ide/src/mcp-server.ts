#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import ts from "typescript";
import {
  runBehavioralAudit,
  runBehavioralDiff,
  runBehavioralProjectEdit,
  runBehavioralWhatIf,
  type BehavioralDiffRequest,
  type BehavioralProjectEditRequest,
  type BehavioralWhatIfRequest,
} from "./behavior-engine.ts";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
  type BehavioralGateMode,
} from "./behavioral-pre-write-gate.ts";
import { AstMerkleCache } from "./ast-merkle-cache.ts";
import { DEFAULT_CHAOS_VOCABULARY, type ChaosFaultMode } from "./auto-chaos-engine.ts";
import {
  runDynamicTwinVerify,
  runHybridVerification,
} from "./hybrid-twin-engine.ts";
import type { ExternalOutcome, IRValue } from "./graph-evaluator.ts";
import {
  compactDeclarationText,
  findInnermostNodeAtPosition,
  isImportTargetAllowedByArch,
  loadWorkspaceArchRules,
} from "./enrich.ts";
import { EphemeralOverlayFileSystemProvider } from "./fs-provider.ts";
import { detectLspLanguageForFile, LspBackendManager } from "./lsp-backend.ts";
import {
  findPolyglotSymbols,
  findPolyglotSymbolsWithLsp,
  findPolyglotUsages,
  findPolyglotUsagesWithLsp,
  getPolyglotCompletionsWithLsp,
} from "./polyglot-refactor.ts";
import { loadArchPreGateContext, type ParsedArchRules } from "./pre-tool-gate.ts";
import { canonicalizeWorkspaceRoot, type EnrichedDiagnostic } from "./protocol.ts";
import { Err, Ok, type Result } from "./result.ts";
import { resolveWorkspaceFile, TsEngine } from "./ts-engine.ts";
import {
  findExpectedTypeAtPosition,
  findTsSymbolUsages,
  findTsWorkspaceSymbols,
  type RefactorError,
  type SmartCompletionItem,
  type SymbolOrPosition,
  type SymbolUsageItem,
  type WorkspaceSymbolItem,
} from "./ts-refactor.ts";
import { normalizePosixRelPath } from "./wingbox-inspect.ts";

// ---------- Constants ----------

export const MCP_SERVER_NAME = "aileron-ide-mcp";
export const MCP_SERVER_VERSION = "0.2.0";
export const MCP_DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

const TS_JS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DEFAULT_MAX_RESULTS = 20;
const MAX_RESULTS_CAP = 100;
const DEFAULT_MAX_DIAGNOSTICS = 20;
const MAX_DIAGNOSTICS_CAP = 100;

const COMPLETION_PROTOTYPE_NOISE: ReadonlySet<string> = new Set([
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const DEFAULT_FORMAT_SETTINGS: ts.FormatCodeSettings = {
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  newLineCharacter: "\n",
  insertSpaceAfterCommaDelimiter: true,
  insertSpaceAfterSemicolonInForStatements: true,
  insertSpaceBeforeAndAfterBinaryOperators: true,
  insertSpaceAfterKeywordsInControlFlowStatements: true,
  insertSpaceAfterFunctionKeywordForAnonymousFunctions: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
  placeOpenBraceOnNewLineForFunctions: false,
  placeOpenBraceOnNewLineForControlBlocks: false,
};

const DEFAULT_USER_PREFERENCES: ts.UserPreferences = {
  includeCompletionsForModuleExports: true,
  includeCompletionsWithInsertText: true,
  includeCompletionsWithSnippetText: false,
  importModuleSpecifierPreference: "relative",
  quotePreference: "double",
};

// ---------- JSON-RPC 2.0 & MCP ADTs ----------

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type JsonRpcResponse =
  | {
      readonly jsonrpc: "2.0";
      readonly id: JsonRpcId;
      readonly result: unknown;
    }
  | {
      readonly jsonrpc: "2.0";
      readonly id: JsonRpcId;
      readonly error: JsonRpcErrorObject;
    };

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: readonly McpTextContent[];
  readonly isError?: boolean;
}

export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export type McpToolName =
  | "smart_complete"
  | "find_symbols"
  | "find_usages"
  | "type_diagnostics"
  | "behavioral_diff"
  | "behavioral_what_if"
  | "behavioral_audit"
  | "behavioral_project_edit"
  | "twin_verify_dynamic";

export interface SmartCompleteArgs {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly content?: string;
  readonly maxResults: number;
}

export interface FindSymbolsArgs {
  readonly query: string;
  readonly path?: string;
  readonly maxResults: number;
}

export interface FindUsagesArgs {
  readonly path?: string;
  readonly symbol?: string;
  readonly line?: number;
  readonly column?: number;
  readonly maxResults: number;
}

export interface TypeDiagnosticsArgs {
  readonly path: string;
  readonly content?: string;
  readonly maxDiagnostics: number;
  readonly includeWarnings: boolean;
}

export interface BehavioralDiffArgs {
  readonly filesBefore: Readonly<Record<string, string>>;
  readonly filesAfter: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly maxScenarios: number;
}

export interface BehavioralWhatIfArgs {
  readonly files: Readonly<Record<string, string>>;
  readonly proc: string;
  readonly owner?: string;
  readonly inputs?: Readonly<Record<string, IRValue>>;
  readonly state?: Readonly<Record<string, IRValue>>;
  readonly externalPins?: Readonly<Record<string, ExternalOutcome>>;
}

export interface BehavioralAuditArgs {
  readonly files?: Readonly<Record<string, string>>;
  readonly paths?: readonly string[];
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly mode?: "static" | "hybrid";
  readonly scanMockOnlySpecs?: boolean;
  readonly specPaths?: readonly string[];
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs?: number;
}

export interface TwinVerifyDynamicArgs {
  readonly targetPaths?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs?: number;
  readonly baseRevisionSnapshot?: Readonly<Record<string, string>>;
}

export interface BehavioralProjectEditArgs {
  readonly prodLogs?: string;
  readonly persistProdModel?: boolean;
  readonly filesBefore: Readonly<Record<string, string>>;
  readonly filesAfter: Readonly<Record<string, string>>;
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly loopMultiplier?: number;
  readonly gateMode?: BehavioralGateMode;
}

export interface BehavioralGateArgs {
  readonly editedFile: string;
  readonly contentBefore: string;
  readonly contentAfter: string;
  readonly neighborFiles?: Readonly<Record<string, string>>;
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly mode?: BehavioralGateMode;
  readonly maxScenarios?: number;
}

export type ParsedMcpCliArgs =
  | { readonly kind: "run"; readonly root: string }
  | { readonly kind: "help" };

export interface IdeMcpServerOptions {
  readonly workspaceRoot: string;
  readonly lspEnabled?: boolean;
  readonly wingboxBin?: string;
}

// ---------- Tool Definitions ----------

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "smart_complete",
    description:
      "Type-guided, architecture-filtered in-memory code completions at a 1-based line and column. Accepts optional unsaved in-memory 'content' buffer without touching disk.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the workspace root.",
        },
        line: {
          type: "integer",
          minimum: 1,
          description: "1-based line number.",
        },
        column: {
          type: "integer",
          minimum: 1,
          description: "1-based column number.",
        },
        content: {
          type: "string",
          description:
            "Optional unsaved in-memory file contents overlaid in VFS without modifying disk.",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS_CAP,
          description: "Maximum number of completions to return (default: 20).",
        },
      },
      required: ["path", "line", "column"],
      additionalProperties: false,
    },
  },
  {
    name: "find_symbols",
    description:
      "Workspace symbol lookup by name or substring across TypeScript/JavaScript and polyglot backends.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Symbol name or substring query.",
        },
        path: {
          type: "string",
          description: "Optional file path scope to select the language backend.",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS_CAP,
          description: "Maximum number of symbols to return (default: 20).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "find_usages",
    description:
      "Exact semantic symbol references across workspace files. Provide either 'symbol' or ('path' + 'line' + 'column').",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Optional file path relative to the workspace root.",
        },
        symbol: {
          type: "string",
          description: "Symbol name to search for.",
        },
        line: {
          type: "integer",
          minimum: 1,
          description: "1-based line number.",
        },
        column: {
          type: "integer",
          minimum: 1,
          description: "1-based column number.",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS_CAP,
          description: "Maximum number of usages to return (default: 20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "type_diagnostics",
    description:
      "Fast in-memory TypeScript diagnostics with enriched completion and fix hints. Accepts optional unsaved 'content' buffer without modifying disk.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "TypeScript/JavaScript file path relative to the workspace root.",
        },
        content: {
          type: "string",
          description:
            "Optional unsaved in-memory file contents to type-check without touching disk.",
        },
        maxDiagnostics: {
          type: "integer",
          minimum: 1,
          maximum: MAX_DIAGNOSTICS_CAP,
          description: "Maximum number of diagnostics to return (default: 20).",
        },
        includeWarnings: {
          type: "boolean",
          description: "Include compiler warnings in addition to errors (default: false).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "behavioral_diff",
    description:
      "Spec-free, zero-code-execution behavioral diff and cross-file blast-radius check over static BehaviorIR (Python, Go, TypeScript). Compares before/after file maps and reports concrete divergence scenarios plus static audit findings.",
    inputSchema: {
      type: "object",
      properties: {
        filesBefore: {
          type: "object",
          description: "Map of relative file path to source text before the edit.",
        },
        filesAfter: {
          type: "object",
          description: "Map of relative file path to source text after the edit.",
        },
        changedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of changed file paths to focus cross-file blast-radius propagation.",
        },
        maxScenarios: {
          type: "integer",
          minimum: 1,
          maximum: 128,
          description: "Maximum counterfactual scenarios per procedure (default: 32).",
        },
      },
      required: ["filesBefore", "filesAfter"],
      additionalProperties: false,
    },
  },
  {
    name: "behavioral_what_if",
    description:
      "Zero-code-execution real-time what-if evaluation over static BehaviorIR (Python, Go, TypeScript). Discovers unpinned external boundaries via BFS and computes exact post-state and effects for pinned inputs, state, and external outcomes.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "object",
          description: "Map of relative file path to source text (unsaved buffers supported).",
        },
        proc: {
          type: "string",
          description: "Procedure or method name to evaluate.",
        },
        owner: {
          type: "string",
          description: "Optional class, struct, or '<module>' owner name.",
        },
        inputs: {
          type: "object",
          description: "Optional concrete parameter values.",
        },
        state: {
          type: "object",
          description: "Optional initial receiver state field overrides.",
        },
        externalPins: {
          type: "object",
          description: "Optional external boundary outcome pins ({ status: 'ok', value } or { status: 'error' }).",
        },
      },
      required: ["files", "proc"],
      additionalProperties: false,
    },
  },
  {
    name: "behavioral_audit",
    description:
      "Behavioral program audit (Python, Go, TypeScript). Default mode 'static' runs zero-code-execution BehaviorIR checks; mode 'hybrid' adds zero-manual-wiring Stage 2 dynamic witnessing, Auto-Chaos probing, AST Merkle caching, and optional mock-only spec detection.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "object",
          description: "Optional map of relative file path to source text.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of workspace-relative file paths to read from disk/overlay.",
        },
        schemaFiles: {
          type: "object",
          description: "Optional map of .prisma or .sql schema files for offline FK/index/N+1 disk audit.",
        },
        mode: {
          type: "string",
          enum: ["static", "hybrid"],
          description: "Audit execution mode: 'static' (default, zero code execution) or 'hybrid' (2-stage static + zero-adapter dynamic witness).",
        },
        scanMockOnlySpecs: {
          type: "boolean",
          description: "In hybrid mode, scan discovered/provided unit specs for 0% real production imports or 0% branch reachability (default: true).",
        },
        specPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional workspace-relative test spec paths to pair with targets in hybrid mode.",
        },
        chaosModes: {
          type: "array",
          items: { type: "string", enum: [...DEFAULT_CHAOS_VOCABULARY] },
          description: "Optional subset of Auto-Chaos fault modes to run in hybrid mode.",
        },
        fixedNowMs: {
          type: "number",
          description: "Optional fixed virtual clock epoch timestamp in milliseconds for deterministic hybrid replay.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "behavioral_project_edit",
    description:
      "Calibrates or incrementally updates persistent .wingbox/prod-world.json from production logs (JSONL, telemetry counts/measurements, or key=value) and projects a code edit onto that production workload (Merkle unit reuse, disk I/O delta, prod-observed enum fallthrough, prod fault regression, and schema/N+1 audit) with zero code execution.",
    inputSchema: {
      type: "object",
      properties: {
        prodLogs: {
          type: "string",
          description:
            "Optional production log lines (JSONL/NDJSON, telemetry snapshots, or key=value). When omitted, reuses persisted .wingbox/prod-world.json.",
        },
        persistProdModel: {
          type: "boolean",
          description:
            "Persist merged ProdWorldModel and Merkle unit cache to .wingbox/prod-world.json (default: true when prodLogs is provided).",
        },
        filesBefore: {
          type: "object",
          description: "Map of relative file path to source text before the edit.",
        },
        filesAfter: {
          type: "object",
          description: "Map of relative file path to source text after the edit.",
        },
        schemaFiles: {
          type: "object",
          description: "Optional map of .prisma or .sql schema files.",
        },
        changedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of changed file paths.",
        },
        loopMultiplier: {
          type: "integer",
          minimum: 1,
          maximum: 10000,
          description: "Estimated iterations per loop for disk amplification projection (default: 32).",
        },
        gateMode: {
          type: "string",
          enum: ["strict", "advisory"],
          description:
            "Optional Pre-Write Behavioral Gate evaluation mode ('strict' or 'advisory') to include delta-only block/warn decision and formatted feedback.",
        },
      },
      required: ["filesBefore", "filesAfter"],
      additionalProperties: false,
    },
  },
  {
    name: "twin_verify_dynamic",
    description:
      "Runs zero-adapter dynamic twin verification with deterministic virtual clock, single-pass AST Merkle slicing, 5-channel behavioral diffing against an optional base revision snapshot, Auto-Chaos fault injection, and mock-only spec detection.",
    inputSchema: {
      type: "object",
      properties: {
        targetPaths: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative production TypeScript module paths to verify.",
        },
        specPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional workspace-relative test spec paths to run and audit for mock-only coverage.",
        },
        files: {
          type: "object",
          description: "Optional unsaved in-memory map of relative file path to source text.",
        },
        chaosModes: {
          type: "array",
          items: { type: "string", enum: [...DEFAULT_CHAOS_VOCABULARY] },
          description: "Optional Auto-Chaos fault modes to inject on discovered boundaries.",
        },
        fixedNowMs: {
          type: "number",
          description: "Optional deterministic virtual clock epoch timestamp in milliseconds.",
        },
        baseRevisionSnapshot: {
          type: "object",
          description: "Optional map of relative target path to prior source text or Merkle root digest for incremental reuse and 5-channel behavioral diff.",
        },
      },
      additionalProperties: false,
    },
  },
];

// ---------- Pure Helpers ----------

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function createJsonRpcSuccess(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function createJsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function parseMcpCliArgs(
  argv: readonly string[],
  defaultRoot: string = process.cwd(),
): Result<string, ParsedMcpCliArgs> {
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      return Ok({ kind: "help" });
    }
    if (arg === "--root") {
      const next = argv[i + 1];
      if (next === undefined || next.trim().length === 0) {
        return Err("Missing directory value after '--root'.");
      }
      root = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length).trim();
      if (val.length === 0) {
        return Err("Empty directory value for '--root='.");
      }
      root = val;
      continue;
    }
    return Err(`Unknown argument: '${arg}'. Supported options: --root DIR, --help.`);
  }
  return Ok({ kind: "run", root: canonicalizeWorkspaceRoot(root) });
}

export function parseJsonRpcMessage(
  raw: unknown,
): Result<{ readonly id: JsonRpcId; readonly code: number; readonly message: string }, JsonRpcRequest> {
  if (!isRecord(raw)) {
    return Err({
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: "Invalid Request: expected a JSON object.",
    });
  }

  const hasId = Object.prototype.hasOwnProperty.call(raw, "id");
  const rawId = raw["id"];
  if (hasId && !isValidJsonRpcId(rawId)) {
    return Err({
      id: null,
      code: JSONRPC_INVALID_REQUEST,
      message: "Invalid Request: 'id' must be a string, number, or null.",
    });
  }
  const responseId: JsonRpcId = hasId && isValidJsonRpcId(rawId) ? rawId : null;

  if (raw["jsonrpc"] !== "2.0") {
    return Err({
      id: responseId,
      code: JSONRPC_INVALID_REQUEST,
      message: "Invalid Request: 'jsonrpc' must be '2.0'.",
    });
  }

  const method = raw["method"];
  if (typeof method !== "string" || method.trim().length === 0) {
    return Err({
      id: responseId,
      code: JSONRPC_INVALID_REQUEST,
      message: "Invalid Request: 'method' must be a non-empty string.",
    });
  }

  const rawParams = raw["params"];
  if (rawParams !== undefined && !isRecord(rawParams)) {
    return Err({
      id: responseId,
      code: JSONRPC_INVALID_PARAMS,
      message: "Invalid params: expected a JSON object.",
    });
  }

  return Ok({
    jsonrpc: "2.0",
    ...(hasId ? { id: responseId } : {}),
    method,
    ...(rawParams !== undefined ? { params: rawParams } : {}),
  });
}

function readPositiveInt(
  obj: Readonly<Record<string, unknown>>,
  field: string,
  required: boolean,
): Result<string, number | undefined> {
  const val = obj[field];
  if (val === undefined) {
    return required ? Err(`Missing required integer parameter '${field}'.`) : Ok(undefined);
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    return Err(`Parameter '${field}' must be a positive integer (>= 1).`);
  }
  return Ok(val);
}

function clampBoundedInt(
  value: number | undefined,
  defaultVal: number,
  maxVal: number,
): number {
  if (value === undefined) return defaultVal;
  return Math.min(maxVal, Math.max(1, value));
}

export function validateSmartCompleteArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, SmartCompleteArgs> {
  const path = args["path"];
  if (typeof path !== "string" || path.trim().length === 0) {
    return Err("smart_complete requires a non-empty string 'path'.");
  }
  const lineRes = readPositiveInt(args, "line", true);
  if (lineRes.tag === "Err") return lineRes;
  const colRes = readPositiveInt(args, "column", true);
  if (colRes.tag === "Err") return colRes;

  const content = args["content"];
  if (content !== undefined && typeof content !== "string") {
    return Err("smart_complete parameter 'content' must be a string when provided.");
  }

  const maxRes = readPositiveInt(args, "maxResults", false);
  if (maxRes.tag === "Err") return maxRes;

  return Ok({
    path: path.trim(),
    line: lineRes.value!,
    column: colRes.value!,
    ...(content !== undefined ? { content } : {}),
    maxResults: clampBoundedInt(maxRes.value, DEFAULT_MAX_RESULTS, MAX_RESULTS_CAP),
  });
}

export function validateFindSymbolsArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, FindSymbolsArgs> {
  const query = args["query"];
  if (typeof query !== "string" || query.trim().length === 0) {
    return Err("find_symbols requires a non-empty string 'query'.");
  }
  const path = args["path"];
  if (path !== undefined && typeof path !== "string") {
    return Err("find_symbols parameter 'path' must be a string when provided.");
  }
  const maxRes = readPositiveInt(args, "maxResults", false);
  if (maxRes.tag === "Err") return maxRes;

  return Ok({
    query: query.trim(),
    ...(path !== undefined && path.trim().length > 0 ? { path: path.trim() } : {}),
    maxResults: clampBoundedInt(maxRes.value, DEFAULT_MAX_RESULTS, MAX_RESULTS_CAP),
  });
}

export function validateFindUsagesArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, FindUsagesArgs> {
  const path = args["path"];
  if (path !== undefined && typeof path !== "string") {
    return Err("find_usages parameter 'path' must be a string when provided.");
  }
  const symbol = args["symbol"];
  if (symbol !== undefined && typeof symbol !== "string") {
    return Err("find_usages parameter 'symbol' must be a string when provided.");
  }
  const lineRes = readPositiveInt(args, "line", false);
  if (lineRes.tag === "Err") return lineRes;
  const colRes = readPositiveInt(args, "column", false);
  if (colRes.tag === "Err") return colRes;
  const maxRes = readPositiveInt(args, "maxResults", false);
  if (maxRes.tag === "Err") return maxRes;

  const trimmedPath = path !== undefined && path.trim().length > 0 ? path.trim() : undefined;
  const trimmedSymbol = symbol !== undefined && symbol.trim().length > 0 ? symbol.trim() : undefined;
  const hasPosition = lineRes.value !== undefined && colRes.value !== undefined;

  if (trimmedSymbol === undefined && !(trimmedPath !== undefined && hasPosition)) {
    return Err("find_usages requires 'symbol' or ('path' with 'line' and 'column').");
  }

  return Ok({
    ...(trimmedPath !== undefined ? { path: trimmedPath } : {}),
    ...(trimmedSymbol !== undefined ? { symbol: trimmedSymbol } : {}),
    ...(lineRes.value !== undefined ? { line: lineRes.value } : {}),
    ...(colRes.value !== undefined ? { column: colRes.value } : {}),
    maxResults: clampBoundedInt(maxRes.value, DEFAULT_MAX_RESULTS, MAX_RESULTS_CAP),
  });
}

export function validateTypeDiagnosticsArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, TypeDiagnosticsArgs> {
  const path = args["path"];
  if (typeof path !== "string" || path.trim().length === 0) {
    return Err("type_diagnostics requires a non-empty string 'path'.");
  }
  const content = args["content"];
  if (content !== undefined && typeof content !== "string") {
    return Err("type_diagnostics parameter 'content' must be a string when provided.");
  }
  const maxRes = readPositiveInt(args, "maxDiagnostics", false);
  if (maxRes.tag === "Err") return maxRes;
  const includeWarnings = args["includeWarnings"];
  if (includeWarnings !== undefined && typeof includeWarnings !== "boolean") {
    return Err("type_diagnostics parameter 'includeWarnings' must be a boolean when provided.");
  }

  return Ok({
    path: path.trim(),
    ...(content !== undefined ? { content } : {}),
    maxDiagnostics: clampBoundedInt(maxRes.value, DEFAULT_MAX_DIAGNOSTICS, MAX_DIAGNOSTICS_CAP),
    includeWarnings: includeWarnings ?? false,
  });
}

function readStringMap(
  value: unknown,
  fieldName: string,
): Result<string, Readonly<Record<string, string>>> {
  if (!isRecord(value)) {
    return Err(`Parameter '${fieldName}' must be an object mapping file paths to source strings.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      return Err(`Parameter '${fieldName}.${k}' must be a string.`);
    }
    out[k] = v;
  }
  return Ok(out);
}

export function validateBehavioralDiffArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, BehavioralDiffArgs> {
  const beforeRes = readStringMap(args["filesBefore"], "filesBefore");
  if (beforeRes.tag === "Err") return beforeRes;
  const afterRes = readStringMap(args["filesAfter"], "filesAfter");
  if (afterRes.tag === "Err") return afterRes;
  const changedRaw = args["changedFiles"];
  let changedFiles: string[] | undefined;
  if (changedRaw !== undefined) {
    if (!Array.isArray(changedRaw) || !changedRaw.every((x) => typeof x === "string")) {
      return Err("behavioral_diff parameter 'changedFiles' must be an array of strings.");
    }
    changedFiles = [...changedRaw];
  }
  const maxRes = readPositiveInt(args, "maxScenarios", false);
  if (maxRes.tag === "Err") return maxRes;
  return Ok({
    filesBefore: beforeRes.value,
    filesAfter: afterRes.value,
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    maxScenarios: clampBoundedInt(maxRes.value, 32, 128),
  });
}

export function validateBehavioralWhatIfArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, BehavioralWhatIfArgs> {
  const filesRes = readStringMap(args["files"], "files");
  if (filesRes.tag === "Err") return filesRes;
  const proc = args["proc"];
  if (typeof proc !== "string" || proc.trim().length === 0) {
    return Err("behavioral_what_if requires a non-empty string 'proc'.");
  }
  const owner = args["owner"];
  if (owner !== undefined && typeof owner !== "string") {
    return Err("behavioral_what_if parameter 'owner' must be a string when provided.");
  }
  const inputsRaw = args["inputs"];
  if (inputsRaw !== undefined && !isRecord(inputsRaw)) {
    return Err("behavioral_what_if parameter 'inputs' must be an object when provided.");
  }
  const stateRaw = args["state"];
  if (stateRaw !== undefined && !isRecord(stateRaw)) {
    return Err("behavioral_what_if parameter 'state' must be an object when provided.");
  }
  const pinsRaw = args["externalPins"];
  if (pinsRaw !== undefined && !isRecord(pinsRaw)) {
    return Err("behavioral_what_if parameter 'externalPins' must be an object when provided.");
  }
  return Ok({
    files: filesRes.value,
    proc: proc.trim(),
    ...(owner !== undefined && owner.trim().length > 0 ? { owner: owner.trim() } : {}),
    ...(inputsRaw !== undefined ? { inputs: inputsRaw as Readonly<Record<string, IRValue>> } : {}),
    ...(stateRaw !== undefined ? { state: stateRaw as Readonly<Record<string, IRValue>> } : {}),
    ...(pinsRaw !== undefined
      ? { externalPins: pinsRaw as Readonly<Record<string, ExternalOutcome>> }
      : {}),
  });
}

const VALID_CHAOS_MODE_SET = new Set<string>(DEFAULT_CHAOS_VOCABULARY);

function readChaosModes(
  raw: unknown,
  toolName: string,
): Result<string, readonly ChaosFaultMode[] | undefined> {
  if (raw === undefined) return Ok(undefined);
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string")) {
    return Err(`${toolName} parameter 'chaosModes' must be an array of strings.`);
  }
  const out: ChaosFaultMode[] = [];
  for (const item of raw) {
    if (!VALID_CHAOS_MODE_SET.has(item)) {
      return Err(
        `${toolName} unknown chaosMode '${item}'. Allowed: ${DEFAULT_CHAOS_VOCABULARY.join(", ")}.`,
      );
    }
    out.push(item as ChaosFaultMode);
  }
  return Ok(out);
}

export function validateBehavioralAuditArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, BehavioralAuditArgs> {
  const filesRaw = args["files"];
  const pathsRaw = args["paths"];
  let files: Readonly<Record<string, string>> | undefined;
  let paths: string[] | undefined;
  if (filesRaw !== undefined) {
    const fRes = readStringMap(filesRaw, "files");
    if (fRes.tag === "Err") return fRes;
    files = fRes.value;
  }
  if (pathsRaw !== undefined) {
    if (!Array.isArray(pathsRaw) || !pathsRaw.every((x) => typeof x === "string")) {
      return Err("behavioral_audit parameter 'paths' must be an array of strings.");
    }
    paths = [...pathsRaw];
  }
  const schemaRaw = args["schemaFiles"];
  let schemaFiles: Readonly<Record<string, string>> | undefined;
  if (schemaRaw !== undefined) {
    const sRes = readStringMap(schemaRaw, "schemaFiles");
    if (sRes.tag === "Err") return sRes;
    schemaFiles = sRes.value;
  }
  const modeRaw = args["mode"];
  let mode: "static" | "hybrid" | undefined;
  if (modeRaw !== undefined) {
    if (modeRaw !== "static" && modeRaw !== "hybrid") {
      return Err("behavioral_audit parameter 'mode' must be 'static' or 'hybrid'.");
    }
    mode = modeRaw;
  }
  const scanMockRaw = args["scanMockOnlySpecs"];
  if (scanMockRaw !== undefined && typeof scanMockRaw !== "boolean") {
    return Err("behavioral_audit parameter 'scanMockOnlySpecs' must be a boolean.");
  }
  let specPaths: string[] | undefined;
  if (args["specPaths"] !== undefined) {
    if (!Array.isArray(args["specPaths"]) || !args["specPaths"].every((x) => typeof x === "string")) {
      return Err("behavioral_audit parameter 'specPaths' must be an array of strings.");
    }
    specPaths = [...args["specPaths"]];
  }
  const chaosRes = readChaosModes(args["chaosModes"], "behavioral_audit");
  if (chaosRes.tag === "Err") return chaosRes;
  const fixedNowRaw = args["fixedNowMs"];
  if (fixedNowRaw !== undefined && (typeof fixedNowRaw !== "number" || !Number.isFinite(fixedNowRaw))) {
    return Err("behavioral_audit parameter 'fixedNowMs' must be a finite number.");
  }
  if (files === undefined && (paths === undefined || paths.length === 0)) {
    return Err("behavioral_audit requires 'files' or non-empty 'paths'.");
  }
  return Ok({
    ...(files !== undefined ? { files } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(schemaFiles !== undefined ? { schemaFiles } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(scanMockRaw !== undefined ? { scanMockOnlySpecs: scanMockRaw } : {}),
    ...(specPaths !== undefined ? { specPaths } : {}),
    ...(chaosRes.value !== undefined ? { chaosModes: chaosRes.value } : {}),
    ...(fixedNowRaw !== undefined ? { fixedNowMs: fixedNowRaw } : {}),
  });
}

export function validateTwinVerifyDynamicArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, TwinVerifyDynamicArgs> {
  let targetPaths: string[] | undefined;
  if (args["targetPaths"] !== undefined) {
    if (!Array.isArray(args["targetPaths"]) || !args["targetPaths"].every((x) => typeof x === "string")) {
      return Err("twin_verify_dynamic parameter 'targetPaths' must be an array of strings.");
    }
    targetPaths = [...args["targetPaths"]];
  }
  let specPaths: string[] | undefined;
  if (args["specPaths"] !== undefined) {
    if (!Array.isArray(args["specPaths"]) || !args["specPaths"].every((x) => typeof x === "string")) {
      return Err("twin_verify_dynamic parameter 'specPaths' must be an array of strings.");
    }
    specPaths = [...args["specPaths"]];
  }
  let files: Readonly<Record<string, string>> | undefined;
  if (args["files"] !== undefined) {
    const fRes = readStringMap(args["files"], "files");
    if (fRes.tag === "Err") return fRes;
    files = fRes.value;
  }
  const chaosRes = readChaosModes(args["chaosModes"], "twin_verify_dynamic");
  if (chaosRes.tag === "Err") return chaosRes;
  const fixedNowRaw = args["fixedNowMs"];
  if (fixedNowRaw !== undefined && (typeof fixedNowRaw !== "number" || !Number.isFinite(fixedNowRaw))) {
    return Err("twin_verify_dynamic parameter 'fixedNowMs' must be a finite number.");
  }
  let baseRevisionSnapshot: Readonly<Record<string, string>> | undefined;
  if (args["baseRevisionSnapshot"] !== undefined) {
    const bRes = readStringMap(args["baseRevisionSnapshot"], "baseRevisionSnapshot");
    if (bRes.tag === "Err") return bRes;
    baseRevisionSnapshot = bRes.value;
  }
  if (
    (targetPaths === undefined || targetPaths.length === 0) &&
    (specPaths === undefined || specPaths.length === 0) &&
    (files === undefined || Object.keys(files).length === 0)
  ) {
    return Err(
      "twin_verify_dynamic requires at least one of 'targetPaths', 'specPaths', or 'files'.",
    );
  }
  return Ok({
    ...(targetPaths !== undefined ? { targetPaths } : {}),
    ...(specPaths !== undefined ? { specPaths } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(chaosRes.value !== undefined ? { chaosModes: chaosRes.value } : {}),
    ...(fixedNowRaw !== undefined ? { fixedNowMs: fixedNowRaw } : {}),
    ...(baseRevisionSnapshot !== undefined ? { baseRevisionSnapshot } : {}),
  });
}

export function validateBehavioralProjectEditArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, BehavioralProjectEditArgs> {
  const prodLogs = args["prodLogs"];
  if (prodLogs !== undefined && typeof prodLogs !== "string") {
    return Err("behavioral_project_edit parameter 'prodLogs' must be a string.");
  }
  const persistProdModel = args["persistProdModel"];
  if (persistProdModel !== undefined && typeof persistProdModel !== "boolean") {
    return Err("behavioral_project_edit parameter 'persistProdModel' must be a boolean.");
  }
  const beforeRes = readStringMap(args["filesBefore"], "filesBefore");
  if (beforeRes.tag === "Err") return beforeRes;
  const afterRes = readStringMap(args["filesAfter"], "filesAfter");
  if (afterRes.tag === "Err") return afterRes;
  let schemaFiles: Readonly<Record<string, string>> | undefined;
  if (args["schemaFiles"] !== undefined) {
    const sRes = readStringMap(args["schemaFiles"], "schemaFiles");
    if (sRes.tag === "Err") return sRes;
    schemaFiles = sRes.value;
  }
  let changedFiles: string[] | undefined;
  if (args["changedFiles"] !== undefined) {
    if (!Array.isArray(args["changedFiles"]) || !args["changedFiles"].every((x) => typeof x === "string")) {
      return Err("behavioral_project_edit parameter 'changedFiles' must be an array of strings.");
    }
    changedFiles = [...args["changedFiles"]];
  }
  const multRes = readPositiveInt(args, "loopMultiplier", false);
  if (multRes.tag === "Err") return multRes;
  const gateModeRaw = args["gateMode"];
  let gateMode: BehavioralGateMode | undefined;
  if (gateModeRaw !== undefined) {
    if (gateModeRaw !== "strict" && gateModeRaw !== "advisory") {
      return Err("behavioral_project_edit parameter 'gateMode' must be 'strict' or 'advisory'.");
    }
    gateMode = gateModeRaw;
  }
  return Ok({
    ...(prodLogs !== undefined ? { prodLogs } : {}),
    ...(persistProdModel !== undefined ? { persistProdModel } : {}),
    filesBefore: beforeRes.value,
    filesAfter: afterRes.value,
    ...(schemaFiles !== undefined ? { schemaFiles } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(multRes.value !== undefined ? { loopMultiplier: multRes.value } : {}),
    ...(gateMode !== undefined ? { gateMode } : {}),
  });
}

export function validateBehavioralGateArgs(
  args: Readonly<Record<string, unknown>>,
): Result<string, BehavioralGateArgs> {
  const editedFile = args["editedFile"];
  if (typeof editedFile !== "string" || editedFile.trim().length === 0) {
    return Err("behavioral_gate requires a non-empty string 'editedFile'.");
  }
  const contentBefore = args["contentBefore"];
  if (typeof contentBefore !== "string") {
    return Err("behavioral_gate requires a string 'contentBefore' (use empty string for new files).");
  }
  const contentAfter = args["contentAfter"];
  if (typeof contentAfter !== "string") {
    return Err("behavioral_gate requires a string 'contentAfter'.");
  }
  let neighborFiles: Readonly<Record<string, string>> | undefined;
  if (args["neighborFiles"] !== undefined) {
    const nRes = readStringMap(args["neighborFiles"], "neighborFiles");
    if (nRes.tag === "Err") return nRes;
    neighborFiles = nRes.value;
  }
  let schemaFiles: Readonly<Record<string, string>> | undefined;
  if (args["schemaFiles"] !== undefined) {
    const sRes = readStringMap(args["schemaFiles"], "schemaFiles");
    if (sRes.tag === "Err") return sRes;
    schemaFiles = sRes.value;
  }
  const modeRaw = args["mode"];
  let mode: BehavioralGateMode | undefined;
  if (modeRaw !== undefined) {
    if (modeRaw !== "strict" && modeRaw !== "advisory") {
      return Err("behavioral_gate parameter 'mode' must be 'strict' or 'advisory'.");
    }
    mode = modeRaw;
  }
  const maxRes = readPositiveInt(args, "maxScenarios", false);
  if (maxRes.tag === "Err") return maxRes;
  return Ok({
    editedFile: editedFile.trim(),
    contentBefore,
    contentAfter,
    ...(neighborFiles !== undefined ? { neighborFiles } : {}),
    ...(schemaFiles !== undefined ? { schemaFiles } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(maxRes.value !== undefined ? { maxScenarios: clampBoundedInt(maxRes.value, 32, 128) } : {}),
  });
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
  if (
    relRaw === ".." ||
    relRaw.startsWith("../") ||
    relRaw.startsWith("..\\") ||
    isAbsolute(relRaw)
  ) {
    return Err(`Path escapes workspace root: ${rawPath}`);
  }
  const relPath = normalizePosixRelPath(relRaw);
  if (relPath.length === 0) {
    return Err(`Path must reference a file inside workspace: ${rawPath}`);
  }
  return Ok({ absFile, relPath });
}

// ---------- Formatting Helpers ----------

function formatCompletionsText(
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
    const sourcePart =
      item.source !== undefined && item.source.length > 0 ? ` [import from ${item.source}]` : "";
    lines.push(`- ${item.name} (${item.kind})${typePart}${matchTag}${sourcePart}`);
  }
  return lines.join("\n");
}

function formatSymbolsText(query: string, items: readonly WorkspaceSymbolItem[]): string {
  if (items.length === 0) {
    return `No symbols found matching "${query}".`;
  }
  const lines: string[] = [`Symbols matching "${query}" (${items.length}):`];
  for (const item of items) {
    const container = item.containerName.length > 0 ? ` in ${item.containerName}` : "";
    const sig =
      item.signature !== undefined && item.signature.length > 0 ? ` -- ${item.signature}` : "";
    lines.push(
      `- ${item.kind} ${item.name} (${item.relPath}:${item.line}:${item.column})${container}${sig}`,
    );
  }
  return lines.join("\n");
}

function formatUsagesText(label: string, items: readonly SymbolUsageItem[]): string {
  if (items.length === 0) {
    return `No usages found for ${label}.`;
  }
  const uniqueFiles = new Set(items.map((u) => u.relPath));
  const lines: string[] = [
    `Usages of ${label} (${items.length} across ${uniqueFiles.size} file(s)):`,
  ];
  for (const item of items) {
    const span =
      item.endColumn > item.column ? `${item.column}-${item.endColumn}` : `${item.column}`;
    const defTag = item.isDefinition ? " [def]" : "";
    const preview = item.lineText.trim().slice(0, 140);
    lines.push(`- ${item.relPath}:${item.line}:${span}${defTag}  ${preview}`);
  }
  return lines.join("\n");
}

function formatDiagnosticsText(
  relPath: string,
  diagnostics: readonly EnrichedDiagnostic[],
  totalCount: number,
): string {
  if (totalCount === 0) {
    return `No TypeScript diagnostics in ${relPath}.`;
  }
  const lines: string[] = [`TypeScript diagnostics in ${relPath} (${totalCount}):`];
  for (const diag of diagnostics) {
    lines.push(`- ${diag.formatted}`);
  }
  return lines.join("\n");
}

// ---------- In-Memory Smart Completions (Reusing TsEngine + VFS Overlay) ----------

function isTrivialWildcardType(type: ts.Type): boolean {
  const flags = type.getFlags();
  return (
    (flags & ts.TypeFlags.Any) !== 0 ||
    (flags & ts.TypeFlags.Unknown) !== 0 ||
    (flags & ts.TypeFlags.Never) !== 0
  );
}

function isCandidateTypeCompatible(
  candidateType: ts.Type,
  expectedType: ts.Type,
  checker: ts.TypeChecker,
): boolean {
  if (isTrivialWildcardType(candidateType) || isTrivialWildcardType(expectedType)) {
    return false;
  }
  try {
    if (checker.isTypeAssignableTo(candidateType, expectedType)) {
      return true;
    }
    for (const sig of candidateType.getCallSignatures()) {
      const ret = checker.getReturnTypeOfSignature(sig);
      if (!isTrivialWildcardType(ret) && checker.isTypeAssignableTo(ret, expectedType)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function findPropertyAccessReceiverType(
  sourceFile: ts.SourceFile,
  pos: number,
  checker: ts.TypeChecker,
): ts.Type | undefined {
  let cur = findInnermostNodeAtPosition(sourceFile, Math.max(0, pos - 1));
  while (cur !== undefined && !ts.isSourceFile(cur)) {
    if (ts.isPropertyAccessExpression(cur) && pos > cur.expression.getEnd()) {
      return checker.getTypeAtLocation(cur.expression);
    }
    cur = cur.parent;
  }
  return undefined;
}

function resolveLineColumnOffset(
  sourceFile: ts.SourceFile,
  line: number,
  column: number,
): Result<RefactorError, number> {
  const lineStarts = sourceFile.getLineStarts();
  if (!Number.isInteger(line) || line < 1 || line > lineStarts.length) {
    return Err({
      kind: "InvalidSpan",
      message: `Line ${line} is out of range (1..${lineStarts.length}).`,
    });
  }
  const zeroLine = line - 1;
  const lineStart = lineStarts[zeroLine] ?? 0;
  const nextLineStart = lineStarts[zeroLine + 1] ?? sourceFile.text.length;
  const lineTextLen = sourceFile.text.slice(lineStart, nextLineStart).replace(/\r?\n$/, "").length;
  const zeroCol = Math.max(0, Math.min(column - 1, lineTextLen));
  return Ok(Math.min(sourceFile.text.length, lineStart + zeroCol));
}

function isLiteralMatchingExpectedType(
  entryName: string,
  expectedType: ts.Type,
): boolean {
  const unquoted = entryName.replace(/^["']|["']$/g, "");
  const checkSingle = (t: ts.Type): boolean => {
    if (t.isStringLiteral()) {
      return t.value === unquoted;
    }
    if (t.isNumberLiteral()) {
      return String(t.value) === unquoted;
    }
    return false;
  };
  if (expectedType.isUnion()) {
    return expectedType.types.some(checkSingle);
  }
  return checkSingle(expectedType);
}

function extractCompletionSource(entry: ts.CompletionEntry): {
  readonly rawSource?: string;
  readonly fileName?: string;
} {
  const data = entry.data;
  const dataFileName =
    data !== undefined && typeof data.fileName === "string" && data.fileName.length > 0
      ? data.fileName
      : undefined;
  const dataModSpec =
    data !== undefined && typeof data.moduleSpecifier === "string" && data.moduleSpecifier.length > 0
      ? data.moduleSpecifier
      : undefined;
  const entrySource =
    typeof entry.source === "string" && entry.source.length > 0 ? entry.source : undefined;
  const rawSource = entrySource ?? dataFileName ?? dataModSpec;
  return {
    ...(rawSource !== undefined ? { rawSource } : {}),
    ...(dataFileName !== undefined ? { fileName: dataFileName } : {}),
  };
}

function resolveExportedSymbolType(
  program: ts.Program,
  checker: ts.TypeChecker,
  containingAbsFile: string,
  sourcePath: string,
  symbolName: string,
  dataFileName?: string,
): ts.Type | undefined {
  const baseCandidates: string[] = [];
  if (dataFileName !== undefined) {
    baseCandidates.push(dataFileName);
  }
  const resolvedBase = isAbsolute(sourcePath)
    ? sourcePath
    : sourcePath.startsWith(".")
      ? resolve(dirname(containingAbsFile), sourcePath)
      : sourcePath;
  baseCandidates.push(
    resolvedBase,
    `${resolvedBase}.ts`,
    `${resolvedBase}.tsx`,
    `${resolvedBase}/index.ts`,
    `${resolvedBase}/index.tsx`,
  );
  for (const cand of baseCandidates) {
    const sf = program.getSourceFile(cand);
    if (sf === undefined) continue;
    const modSym = checker.getSymbolAtLocation(sf);
    if (modSym === undefined) continue;
    const exports = checker.getExportsOfModule(modSym);
    const match = exports.find((e) => e.getName() === symbolName);
    if (match !== undefined) {
      return checker.getTypeOfSymbolAtLocation(match, sf);
    }
  }
  return undefined;
}

function extractIdentifierPrefixBeforePos(text: string, pos: number): string {
  let start = pos;
  while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1] ?? "")) {
    start -= 1;
  }
  return text.slice(start, pos);
}

function resolveExistingCandidatePath(basePath: string): string {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    `${basePath}.cts`,
    `${basePath}.js`,
    `${basePath}.jsx`,
    `${basePath}/index.ts`,
    `${basePath}/index.tsx`,
    `${basePath}/index.js`,
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  return basePath;
}

function escapesWorkspaceRoot(relPath: string): boolean {
  return (
    relPath === ".." ||
    relPath.startsWith("../") ||
    relPath.startsWith("..\\") ||
    isAbsolute(relPath)
  );
}

function classifyCompletionImportTarget(
  workspaceRoot: string,
  containingAbsFile: string,
  rawSource: string | undefined,
  dataFileName: string | undefined,
): { readonly blocked: boolean; readonly displaySource?: string; readonly archTarget?: string } {
  const target = dataFileName ?? rawSource;
  if (target === undefined || target.length === 0) {
    return { blocked: false };
  }
  if (target.startsWith("node:")) {
    return { blocked: false, displaySource: target, archTarget: target };
  }

  const isFileOrRelative =
    dataFileName !== undefined || isAbsolute(target) || target.startsWith(".");
  if (!isFileOrRelative) {
    return { blocked: false, displaySource: target, archTarget: target };
  }

  const unresolvedPath =
    dataFileName !== undefined
      ? dataFileName
      : isAbsolute(target)
        ? target
        : resolve(dirname(containingAbsFile), target);
  const existingPath = resolveExistingCandidatePath(unresolvedPath);
  const canonicalTarget = resolveWorkspaceFile(workspaceRoot, existingPath);
  const relSrc = normalizePosixRelPath(relative(workspaceRoot, canonicalTarget));

  if (escapesWorkspaceRoot(relSrc)) {
    // Allow genuine package imports from ancestor node_modules only when a bare specifier exists,
    // never exposing raw absolute host paths or symlinked external files.
    if (
      canonicalTarget.includes("/node_modules/") &&
      rawSource !== undefined &&
      !isAbsolute(rawSource) &&
      !rawSource.startsWith(".")
    ) {
      return { blocked: false, displaySource: rawSource, archTarget: rawSource };
    }
    return { blocked: true };
  }

  if (relSrc === ".wingbox" || relSrc.startsWith(".wingbox/")) {
    return { blocked: true };
  }

  return {
    blocked: false,
    displaySource: relSrc,
    archTarget: canonicalTarget,
  };
}

function computeSmartCompletionsOnSource(
  engine: TsEngine,
  absFile: string,
  normRel: string,
  ls: ts.LanguageService,
  line: number,
  column: number,
  archRules: ParsedArchRules | undefined,
  maxResults: number,
): Result<RefactorError, readonly SmartCompletionItem[]> {
  const program = ls.getProgram();
  const sourceFile = program?.getSourceFile(absFile);
  if (program === undefined || sourceFile === undefined) {
    return Err({
      kind: "FileNotFound",
      relPath: normRel,
      message: `File not loaded in TypeScript program: ${normRel}`,
    });
  }

  const posRes = resolveLineColumnOffset(sourceFile, line, column);
  if (posRes.tag === "Err") return posRes;
  const pos = posRes.value;

  const completionInfo = ls.getCompletionsAtPosition(absFile, pos, DEFAULT_USER_PREFERENCES);
  if (completionInfo === undefined || completionInfo.entries.length === 0) {
    return Ok([]);
  }

  const checker = program.getTypeChecker();
  const expectedType = findExpectedTypeAtPosition(sourceFile, pos, checker);
  const receiverType = findPropertyAccessReceiverType(sourceFile, pos, checker);
  const scopeNode = findInnermostNodeAtPosition(sourceFile, Math.max(0, pos - 1)) ?? sourceFile;

  const inScopeByName = new Map<string, ts.Symbol>();
  for (const sym of checker.getSymbolsInScope(
    scopeNode,
    ts.SymbolFlags.Value | ts.SymbolFlags.Enum | ts.SymbolFlags.Alias,
  )) {
    if (!inScopeByName.has(sym.getName())) {
      inScopeByName.set(sym.getName(), sym);
    }
  }

  const effectiveArchRules = archRules ?? loadWorkspaceArchRules(engine.workspaceRoot);
  const archContext =
    effectiveArchRules !== undefined ? loadArchPreGateContext(engine.workspaceRoot) : undefined;

  const limit = Math.max(1, maxResults);
  const prefix = extractIdentifierPrefixBeforePos(sourceFile.text, pos);
  const prefixLower = prefix.toLowerCase();

  const filteredBase = completionInfo.entries.filter((e) => {
    if (COMPLETION_PROTOTYPE_NOISE.has(e.name)) return false;
    if (
      e.kind === ts.ScriptElementKind.keyword &&
      expectedType !== undefined &&
      receiverType !== undefined
    ) {
      return false;
    }
    if (prefixLower.length > 0) {
      const nameLower = e.name.toLowerCase();
      if (!nameLower.startsWith(prefixLower) && !nameLower.includes(prefixLower)) {
        return false;
      }
    }
    return true;
  });

  // Always retain workspace auto-imports alongside local/member entries so DOM globals never starve them
  const poolBudget = Math.max(limit * 6, 150);
  const localPool: ts.CompletionEntry[] = [];
  const workspaceImportPool: ts.CompletionEntry[] = [];
  for (const entry of filteredBase) {
    const src = extractCompletionSource(entry);
    const target = src.fileName ?? src.rawSource;
    const isWorkspaceImport =
      target !== undefined &&
      target.length > 0 &&
      !target.includes("/node_modules/") &&
      !target.startsWith("node:");
    if (isWorkspaceImport) {
      if (workspaceImportPool.length < poolBudget) {
        workspaceImportPool.push(entry);
      }
    } else if (localPool.length < poolBudget) {
      localPool.push(entry);
    }
  }
  const candidates: readonly ts.CompletionEntry[] = [...localPool, ...workspaceImportPool];

  interface ScoredCandidate {
    readonly entry: ts.CompletionEntry;
    readonly displaySource?: string;
    readonly isTypeMatch: boolean;
    readonly isImport: boolean;
    readonly prefixRank: number;
  }

  const scored: ScoredCandidate[] = [];
  for (const entry of candidates) {
    const src = extractCompletionSource(entry);
    const classified = classifyCompletionImportTarget(
      engine.workspaceRoot,
      absFile,
      src.rawSource,
      src.fileName,
    );
    if (classified.blocked) {
      continue;
    }

    const displaySource = classified.displaySource;
    const archTarget = classified.archTarget;
    if (archTarget !== undefined && archTarget.length > 0 && effectiveArchRules !== undefined) {
      const allowed = isImportTargetAllowedByArch(
        engine.workspaceRoot,
        normRel,
        archTarget,
        effectiveArchRules,
        false,
        archContext,
      );
      if (!allowed) continue;
    }

    let isTypeMatch = false;
    if (expectedType !== undefined) {
      if (isLiteralMatchingExpectedType(entry.name, expectedType)) {
        isTypeMatch = true;
      } else if (receiverType !== undefined) {
        const propSym =
          receiverType.getProperty(entry.name) ??
          checker.getPropertyOfType(receiverType, entry.name);
        if (propSym !== undefined) {
          const propType = checker.getTypeOfSymbolAtLocation(propSym, scopeNode);
          isTypeMatch = isCandidateTypeCompatible(propType, expectedType, checker);
        }
      } else if (archTarget !== undefined && archTarget.length > 0) {
        const exportType = resolveExportedSymbolType(
          program,
          checker,
          absFile,
          archTarget,
          entry.name,
          src.fileName,
        );
        if (exportType !== undefined) {
          isTypeMatch = isCandidateTypeCompatible(exportType, expectedType, checker);
        }
      } else {
        const scopeSym = inScopeByName.get(entry.name);
        if (scopeSym !== undefined) {
          const symType = checker.getTypeOfSymbolAtLocation(scopeSym, scopeNode);
          isTypeMatch = isCandidateTypeCompatible(symType, expectedType, checker);
        }
      }
    }

    const prefixRank =
      prefixLower.length === 0
        ? 0
        : entry.name.toLowerCase().startsWith(prefixLower)
          ? 0
          : 1;

    scored.push({
      entry,
      ...(displaySource !== undefined ? { displaySource } : {}),
      isTypeMatch,
      isImport: archTarget !== undefined && archTarget.length > 0,
      prefixRank,
    });
  }

  scored.sort((a, b) => {
    if (a.prefixRank !== b.prefixRank) {
      return a.prefixRank - b.prefixRank;
    }
    if (a.isTypeMatch !== b.isTypeMatch) {
      return a.isTypeMatch ? -1 : 1;
    }
    if (a.isImport !== b.isImport) {
      return a.isImport ? 1 : -1;
    }
    if (a.entry.sortText !== b.entry.sortText) {
      return a.entry.sortText.localeCompare(b.entry.sortText);
    }
    return a.entry.name.localeCompare(b.entry.name);
  });

  // Fetch expensive completion details ONLY for the final top `limit` winners
  const winners = scored.slice(0, limit);
  const items: SmartCompletionItem[] = winners.map((winner) => {
    let typeText = "";
    try {
      const details = ls.getCompletionEntryDetails(
        absFile,
        pos,
        winner.entry.name,
        DEFAULT_FORMAT_SETTINGS,
        winner.entry.source,
        DEFAULT_USER_PREFERENCES,
        winner.entry.data,
      );
      if (details !== undefined) {
        typeText = compactDeclarationText(ts.displayPartsToString(details.displayParts), 160);
      }
    } catch {
      typeText = "";
    }

    return {
      name: winner.entry.name,
      kind: winner.entry.kind,
      typeText,
      ...(winner.displaySource !== undefined ? { source: winner.displaySource } : {}),
      isTypeMatch: winner.isTypeMatch,
      archAllowed: true,
    };
  });

  return Ok(items);
}

/**
 * Shared in-memory smart completion helper using `TsEngine.withVirtualOverlay`.
 * Supports disk files, unsaved overlays on existing files, and brand-new virtual buffers
 * without touching disk.
 */
export function getInMemorySmartCompletions(
  engine: TsEngine,
  relPath: string,
  line: number,
  column: number,
  options?: {
    readonly content?: string;
    readonly archRules?: ParsedArchRules;
    readonly maxResults?: number;
  },
): Result<RefactorError, readonly SmartCompletionItem[]> {
  const maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;
  const absFile = engine.resolveAbsPath(relPath);
  const normRel = normalizePosixRelPath(relative(engine.workspaceRoot, absFile));

  if (options?.content !== undefined) {
    return engine.withVirtualOverlay(absFile, options.content, (resolvedAbs, ls) =>
      computeSmartCompletionsOnSource(
        engine,
        resolvedAbs,
        normRel,
        ls,
        line,
        column,
        options.archRules,
        maxResults,
      ),
    );
  }

  if (!existsSync(absFile)) {
    return Err({
      kind: "FileNotFound",
      relPath: normRel || relPath,
      message: `File not found: ${relPath}`,
    });
  }
  engine.syncFiles([absFile]);
  return computeSmartCompletionsOnSource(
    engine,
    absFile,
    normRel,
    engine.getLanguageService(),
    line,
    column,
    options?.archRules,
    maxResults,
  );
}

// ---------- Stateful MCP Server Engine ----------

export class IdeMcpServer {
  readonly workspaceRoot: string;
  private readonly overlayFs: EphemeralOverlayFileSystemProvider;
  private readonly lspManager: LspBackendManager;
  private readonly wingboxBin: string | undefined;
  private readonly astMerkleCache = new AstMerkleCache();
  private tsEngine: TsEngine | null = null;
  private cachedArchRules: ParsedArchRules | undefined = undefined;
  private cachedArchConfigMtimeNs: bigint | null = null;
  private archConfigChecked = false;

  constructor(options: IdeMcpServerOptions) {
    this.workspaceRoot = canonicalizeWorkspaceRoot(options.workspaceRoot);
    this.overlayFs = new EphemeralOverlayFileSystemProvider();
    this.wingboxBin = options.wingboxBin;
    this.lspManager = new LspBackendManager(this.workspaceRoot, {
      ...(options.lspEnabled !== undefined ? { enabled: options.lspEnabled } : {}),
      readFile: (relPath: string): string | undefined => {
        const pathRes = normalizeWorkspacePath(this.workspaceRoot, relPath);
        if (pathRes.tag === "Err") return undefined;
        return this.overlayFs.readFile(pathRes.value.absFile);
      },
    });
  }

  private getArchRules(): ParsedArchRules | undefined {
    const configPath = resolve(this.workspaceRoot, ".wingbox", "config.yaml");
    try {
      const stat = statSync(configPath, { bigint: true });
      if (!this.archConfigChecked || this.cachedArchConfigMtimeNs !== stat.mtimeNs) {
        this.cachedArchRules = loadWorkspaceArchRules(this.workspaceRoot);
        this.cachedArchConfigMtimeNs = stat.mtimeNs;
        this.archConfigChecked = true;
      }
    } catch {
      this.cachedArchRules = undefined;
      this.cachedArchConfigMtimeNs = null;
      this.archConfigChecked = true;
    }
    return this.cachedArchRules;
  }

  private getOrCreateTsEngine(): Result<string, TsEngine> {
    if (this.tsEngine !== null) {
      this.tsEngine.setArchRules(this.getArchRules());
      return Ok(this.tsEngine);
    }
    const created = TsEngine.create(this.workspaceRoot, {
      fsProvider: this.overlayFs,
    });
    if (created.tag === "Err") {
      return Err(created.error.message);
    }
    created.value.setArchRules(this.getArchRules());
    this.tsEngine = created.value;
    return Ok(this.tsEngine);
  }

  async dispose(): Promise<void> {
    if (this.tsEngine !== null) {
      this.tsEngine.dispose();
      this.tsEngine = null;
    }
    await this.lspManager.disposeAll();
  }

  async handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return JSON.stringify(
        createJsonRpcError(null, JSONRPC_PARSE_ERROR, `Parse error: ${msg}`),
      );
    }

    const response = await this.handleMessage(parsed);
    return response !== null ? JSON.stringify(response) : null;
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    const reqRes = parseJsonRpcMessage(raw);
    if (reqRes.tag === "Err") {
      return createJsonRpcError(reqRes.error.id, reqRes.error.code, reqRes.error.message);
    }

    const req = reqRes.value;
    const isNotification = req.id === undefined;

    // Notifications require no response per JSON-RPC 2.0 / MCP spec
    if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
      return isNotification
        ? null
        : createJsonRpcSuccess(req.id ?? null, {});
    }

    const id: JsonRpcId = req.id ?? null;

    switch (req.method) {
      case "initialize": {
        const clientVersion =
          typeof req.params?.["protocolVersion"] === "string" &&
          req.params["protocolVersion"].trim().length > 0
            ? req.params["protocolVersion"]
            : MCP_DEFAULT_PROTOCOL_VERSION;
        return createJsonRpcSuccess(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
        });
      }

      case "ping": {
        return createJsonRpcSuccess(id, {});
      }

      case "tools/list": {
        return createJsonRpcSuccess(id, {
          tools: MCP_TOOL_DEFINITIONS,
        });
      }

      case "tools/call": {
        return this.handleToolCall(id, req.params);
      }

      default: {
        if (isNotification) return null;
        return createJsonRpcError(
          id,
          JSONRPC_METHOD_NOT_FOUND,
          `Method not found: '${req.method}'.`,
        );
      }
    }
  }

  private async handleToolCall(
    id: JsonRpcId,
    params: Readonly<Record<string, unknown>> | undefined,
  ): Promise<JsonRpcResponse> {
    if (params === undefined) {
      return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, "tools/call requires 'params'.");
    }

    const name = params["name"];
    if (typeof name !== "string" || name.trim().length === 0) {
      return createJsonRpcError(
        id,
        JSONRPC_INVALID_PARAMS,
        "tools/call requires a non-empty string 'name'.",
      );
    }

    const rawArgs = params["arguments"];
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      return createJsonRpcError(
        id,
        JSONRPC_INVALID_PARAMS,
        "tools/call 'arguments' must be a JSON object.",
      );
    }
    const args: Readonly<Record<string, unknown>> = rawArgs ?? {};

    switch (name) {
      case "smart_complete": {
        const validated = validateSmartCompleteArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = await this.executeSmartComplete(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "find_symbols": {
        const validated = validateFindSymbolsArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = await this.executeFindSymbols(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "find_usages": {
        const validated = validateFindUsagesArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = await this.executeFindUsages(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "type_diagnostics": {
        const validated = validateTypeDiagnosticsArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = this.executeTypeDiagnostics(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "behavioral_diff": {
        const validated = validateBehavioralDiffArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = this.executeBehavioralDiff(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "behavioral_what_if": {
        const validated = validateBehavioralWhatIfArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = this.executeBehavioralWhatIf(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "behavioral_audit": {
        const validated = validateBehavioralAuditArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = await this.executeBehavioralAudit(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "behavioral_project_edit": {
        const validated = validateBehavioralProjectEditArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = this.executeBehavioralProjectEdit(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "behavioral_gate": {
        const validated = validateBehavioralGateArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = this.executeBehavioralGate(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      case "twin_verify_dynamic": {
        const validated = validateTwinVerifyDynamicArgs(args);
        if (validated.tag === "Err") {
          return createJsonRpcError(id, JSONRPC_INVALID_PARAMS, validated.error);
        }
        const toolResult = await this.executeTwinVerifyDynamic(validated.value);
        return createJsonRpcSuccess(id, toolResult);
      }

      default:
        return createJsonRpcError(
          id,
          JSONRPC_INVALID_PARAMS,
          `Unknown tool '${name}'. Available tools: ${MCP_TOOL_DEFINITIONS.map((t) => t.name).join(", ")}.`,
        );
    }
  }

  private createToolPayload(payload: unknown): McpToolCallResult {
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
    };
  }

  private createToolError(message: string): McpToolCallResult {
    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }

  private async executeSmartComplete(args: SmartCompleteArgs): Promise<McpToolCallResult> {
    const pathRes = normalizeWorkspacePath(this.workspaceRoot, args.path);
    if (pathRes.tag === "Err") {
      return this.createToolError(pathRes.error);
    }
    const { absFile, relPath } = pathRes.value;
    const archRules = this.getArchRules();

    if (TS_JS_EXT_RE.test(relPath)) {
      const engineRes = this.getOrCreateTsEngine();
      if (engineRes.tag === "Err") {
        return this.createToolError(engineRes.error);
      }
      const engine = engineRes.value;
      const compRes = getInMemorySmartCompletions(engine, relPath, args.line, args.column, {
        ...(args.content !== undefined ? { content: args.content } : {}),
        ...(archRules !== undefined ? { archRules } : {}),
        maxResults: args.maxResults,
      });
      if (compRes.tag === "Err") {
        return this.createToolError(compRes.error.message);
      }
      const allowed = compRes.value.filter((item) => item.archAllowed);
      return this.createToolPayload({
        path: relPath,
        line: args.line,
        column: args.column,
        inMemory: args.content !== undefined,
        count: allowed.length,
        completions: allowed,
        formatted: formatCompletionsText(relPath, args.line, args.column, allowed),
      });
    }

    if (detectLspLanguageForFile(relPath) !== null) {
      if (args.content !== undefined) {
        this.overlayFs.writeOverlay(absFile, args.content);
      }
      try {
        if (args.content !== undefined) {
          await this.lspManager.syncFile(relPath, args.content);
        }
        const lspRes = await getPolyglotCompletionsWithLsp(
          this.workspaceRoot,
          relPath,
          args.line,
          args.column,
          {
            lspManager: this.lspManager,
            ...(archRules !== undefined ? { archRules } : {}),
            maxResults: args.maxResults,
          },
        );
        if (lspRes.tag === "Err") {
          return this.createToolError(lspRes.error.message);
        }
        const allowed = lspRes.value.filter((item) => item.archAllowed);
        return this.createToolPayload({
          path: relPath,
          line: args.line,
          column: args.column,
          inMemory: args.content !== undefined,
          count: allowed.length,
          completions: allowed,
          formatted: formatCompletionsText(relPath, args.line, args.column, allowed),
        });
      } finally {
        if (args.content !== undefined) {
          this.overlayFs.revertOverlay(absFile);
          await this.lspManager.syncFile(relPath);
        }
      }
    }

    return this.createToolError(
      `smart_complete is not supported for '${relPath}'. Supported: TypeScript/JavaScript and configured LSP languages.`,
    );
  }

  private async executeFindSymbols(args: FindSymbolsArgs): Promise<McpToolCallResult> {
    const merged: WorkspaceSymbolItem[] = [];
    const seen = new Set<string>();
    const pushItem = (item: WorkspaceSymbolItem): void => {
      const key = `${item.relPath}:${item.line}:${item.name}`;
      if (seen.has(key) || merged.length >= args.maxResults) return;
      seen.add(key);
      merged.push(item);
    };

    if (args.path !== undefined) {
      const pathRes = normalizeWorkspacePath(this.workspaceRoot, args.path);
      if (pathRes.tag === "Err") {
        return this.createToolError(pathRes.error);
      }
      const { absFile, relPath } = pathRes.value;

      if (TS_JS_EXT_RE.test(relPath)) {
        const engineRes = this.getOrCreateTsEngine();
        if (engineRes.tag === "Err") {
          return this.createToolError(engineRes.error);
        }
        engineRes.value.syncFiles([absFile]);
        const tsRes = findTsWorkspaceSymbols(engineRes.value, args.query, args.maxResults);
        if (tsRes.tag === "Err") {
          return this.createToolError(tsRes.error.message);
        }
        for (const item of tsRes.value) {
          pushItem(item);
        }
      } else {
        const polyRes = await findPolyglotSymbolsWithLsp(this.workspaceRoot, args.query, relPath, {
          lspManager: this.lspManager,
          ...(this.wingboxBin !== undefined ? { wingboxBin: this.wingboxBin } : {}),
          maxResults: args.maxResults,
        });
        if (polyRes.tag === "Err") {
          return this.createToolError(polyRes.error.message);
        }
        for (const item of polyRes.value) {
          pushItem(item);
        }
      }
    } else {
      const engineRes = this.getOrCreateTsEngine();
      if (engineRes.tag === "Ok") {
        const tsRes = findTsWorkspaceSymbols(engineRes.value, args.query, args.maxResults);
        if (tsRes.tag === "Ok") {
          for (const item of tsRes.value) {
            pushItem(item);
          }
        }
      }
      const polyRes = findPolyglotSymbols(this.workspaceRoot, args.query, this.wingboxBin);
      if (polyRes.tag === "Ok") {
        for (const item of polyRes.value) {
          pushItem(item);
        }
      }
    }

    return this.createToolPayload({
      query: args.query,
      count: merged.length,
      symbols: merged,
      formatted: formatSymbolsText(args.query, merged),
    });
  }

  private async executeFindUsages(args: FindUsagesArgs): Promise<McpToolCallResult> {
    if (args.path !== undefined) {
      const pathRes = normalizeWorkspacePath(this.workspaceRoot, args.path);
      if (pathRes.tag === "Err") {
        return this.createToolError(pathRes.error);
      }
      const { absFile, relPath } = pathRes.value;

      if (TS_JS_EXT_RE.test(relPath)) {
        const engineRes = this.getOrCreateTsEngine();
        if (engineRes.tag === "Err") {
          return this.createToolError(engineRes.error);
        }
        engineRes.value.syncFiles([absFile]);
        let target: SymbolOrPosition;
        if (args.line !== undefined && args.column !== undefined) {
          target = { line: args.line, column: args.column };
        } else if (args.symbol !== undefined) {
          target =
            args.line !== undefined
              ? { symbol: args.symbol, line: args.line }
              : { symbol: args.symbol };
        } else {
          return this.createToolError(
            "find_usages on TypeScript/JavaScript files requires 'symbol' or both 'line' and 'column'.",
          );
        }

        const usagesRes = findTsSymbolUsages(engineRes.value, relPath, target);
        if (usagesRes.tag === "Err") {
          return this.createToolError(usagesRes.error.message);
        }
        const sliced = usagesRes.value.slice(0, args.maxResults);
        const label =
          args.symbol !== undefined
            ? `'${args.symbol}'`
            : `${relPath}:${args.line}:${args.column}`;
        return this.createToolPayload({
          target: label,
          count: sliced.length,
          usages: sliced,
          formatted: formatUsagesText(label, sliced),
        });
      }

      const polyRes = await findPolyglotUsagesWithLsp(
        this.workspaceRoot,
        {
          relPath,
          ...(args.symbol !== undefined ? { symbol: args.symbol } : {}),
          ...(args.line !== undefined ? { line: args.line } : {}),
          ...(args.column !== undefined ? { column: args.column } : {}),
        },
        {
          lspManager: this.lspManager,
          ...(this.wingboxBin !== undefined ? { wingboxBin: this.wingboxBin } : {}),
          maxResults: args.maxResults,
        },
      );
      if (polyRes.tag === "Err") {
        return this.createToolError(polyRes.error.message);
      }
      const sliced = polyRes.value.slice(0, args.maxResults);
      const label =
        args.symbol !== undefined
          ? `'${args.symbol}'`
          : `${relPath}:${args.line ?? 1}:${args.column ?? 1}`;
      return this.createToolPayload({
        target: label,
        count: sliced.length,
        usages: sliced,
        formatted: formatUsagesText(label, sliced),
      });
    }

    const symbolName = args.symbol!;
    const engineRes = this.getOrCreateTsEngine();
    if (engineRes.tag === "Ok") {
      const symRes = findTsWorkspaceSymbols(engineRes.value, symbolName, 10);
      if (symRes.tag === "Ok" && symRes.value.length > 0) {
        const exact = symRes.value.find((s) => s.name === symbolName) ?? symRes.value[0];
        if (exact !== undefined) {
          const usagesRes = findTsSymbolUsages(engineRes.value, exact.relPath, {
            line: exact.line,
            column: exact.column,
          });
          if (usagesRes.tag === "Ok") {
            const sliced = usagesRes.value.slice(0, args.maxResults);
            return this.createToolPayload({
              target: `'${symbolName}'`,
              count: sliced.length,
              usages: sliced,
              formatted: formatUsagesText(`'${symbolName}'`, sliced),
            });
          }
        }
      }
    }

    const polyRes = findPolyglotUsages(this.workspaceRoot, symbolName, this.wingboxBin);
    if (polyRes.tag === "Ok") {
      const sliced = polyRes.value.slice(0, args.maxResults);
      return this.createToolPayload({
        target: `'${symbolName}'`,
        count: sliced.length,
        usages: sliced,
        formatted: formatUsagesText(`'${symbolName}'`, sliced),
      });
    }

    return this.createToolPayload({
      target: `'${symbolName}'`,
      count: 0,
      usages: [],
      formatted: formatUsagesText(`'${symbolName}'`, []),
    });
  }

  private executeTypeDiagnostics(args: TypeDiagnosticsArgs): McpToolCallResult {
    const pathRes = normalizeWorkspacePath(this.workspaceRoot, args.path);
    if (pathRes.tag === "Err") {
      return this.createToolError(pathRes.error);
    }
    const { absFile, relPath } = pathRes.value;
    if (!TS_JS_EXT_RE.test(relPath)) {
      return this.createToolError(
        `type_diagnostics supports TypeScript/JavaScript files (got '${relPath}').`,
      );
    }

    const engineRes = this.getOrCreateTsEngine();
    if (engineRes.tag === "Err") {
      return this.createToolError(engineRes.error);
    }
    const engine = engineRes.value;

    if (args.content !== undefined) {
      const snippetRes = engine.checkSnippet({
        file: relPath,
        content: args.content,
        includeHints: true,
        includeWarnings: args.includeWarnings,
        maxDiagnostics: args.maxDiagnostics,
      });
      if (snippetRes.tag === "Err") {
        return this.createToolError(snippetRes.error.message);
      }
      const res = snippetRes.value;
      return this.createToolPayload({
        path: relPath,
        inMemory: true,
        ok: res.ok,
        totalCount: res.totalCount,
        truncated: res.truncated,
        elapsedMs: res.elapsedMs,
        warm: res.warm,
        diagnostics: res.diagnostics,
        formatted: formatDiagnosticsText(relPath, res.diagnostics, res.totalCount),
      });
    }

    if (!existsSync(absFile)) {
      return this.createToolError(`File not found: ${relPath}`);
    }

    const diagRes = engine.getDiagnostics({
      files: [relPath],
      includeHints: true,
      includeWarnings: args.includeWarnings,
      maxDiagnostics: args.maxDiagnostics,
    });
    if (diagRes.tag === "Err") {
      return this.createToolError(diagRes.error.message);
    }
    const res = diagRes.value;
    return this.createToolPayload({
      path: relPath,
      inMemory: false,
      ok: res.totalCount === 0,
      totalCount: res.totalCount,
      truncated: res.truncated,
      elapsedMs: res.elapsedMs,
      warm: res.warm,
      diagnostics: res.diagnostics,
      formatted: formatDiagnosticsText(relPath, res.diagnostics, res.totalCount),
    });
  }

  private executeBehavioralDiff(args: BehavioralDiffArgs): McpToolCallResult {
    const req: BehavioralDiffRequest = {
      filesBefore: args.filesBefore,
      filesAfter: args.filesAfter,
      ...(args.changedFiles !== undefined ? { changedFiles: args.changedFiles } : {}),
      maxScenarios: args.maxScenarios,
      workspaceRoot: this.workspaceRoot,
    };
    const res = runBehavioralDiff(req);
    if (res.tag === "Err") {
      return this.createToolError(res.error);
    }
    return this.createToolPayload(res.value);
  }

  private executeBehavioralWhatIf(args: BehavioralWhatIfArgs): McpToolCallResult {
    const req: BehavioralWhatIfRequest = {
      files: args.files,
      proc: args.proc,
      ...(args.owner !== undefined ? { owner: args.owner } : {}),
      ...(args.inputs !== undefined ? { inputs: args.inputs } : {}),
      ...(args.state !== undefined ? { state: args.state } : {}),
      ...(args.externalPins !== undefined ? { externalPins: args.externalPins } : {}),
      workspaceRoot: this.workspaceRoot,
    };
    const res = runBehavioralWhatIf(req);
    if (res.tag === "Err") {
      return this.createToolError(res.error);
    }
    return this.createToolPayload(res.value);
  }

  private async executeBehavioralAudit(args: BehavioralAuditArgs): Promise<McpToolCallResult> {
    const files: Record<string, string> = { ...(args.files ?? {}) };
    const resolvedPaths: string[] = [];
    if (args.paths) {
      for (const p of args.paths) {
        const norm = normalizeWorkspacePath(this.workspaceRoot, p);
        if (norm.tag === "Err") {
          return this.createToolError(norm.error);
        }
        resolvedPaths.push(norm.value.relPath);
        const fromOverlay = this.overlayFs.readFile(norm.value.absFile);
        if (fromOverlay !== undefined) {
          files[norm.value.relPath] = fromOverlay;
        } else if (existsSync(norm.value.absFile)) {
          files[norm.value.relPath] = readFileSync(norm.value.absFile, "utf8");
        } else {
          return this.createToolError(`File not found: ${norm.value.relPath}`);
        }
      }
    }

    if (args.mode === "hybrid") {
      let normalizedSpecs: string[] | undefined;
      if (args.specPaths) {
        normalizedSpecs = [];
        for (const sp of args.specPaths) {
          const norm = normalizeWorkspacePath(this.workspaceRoot, sp);
          if (norm.tag === "Err") {
            return this.createToolError(norm.error);
          }
          normalizedSpecs.push(norm.value.absFile);
        }
      }
      const report = await runHybridVerification({
        workspaceRoot: this.workspaceRoot,
        files,
        ...(resolvedPaths.length > 0 ? { targetPaths: resolvedPaths } : {}),
        ...(normalizedSpecs !== undefined ? { specPaths: normalizedSpecs } : {}),
        ...(args.schemaFiles !== undefined ? { schemaFiles: args.schemaFiles } : {}),
        ...(args.scanMockOnlySpecs !== undefined ? { scanMockOnlySpecs: args.scanMockOnlySpecs } : {}),
        ...(args.chaosModes !== undefined ? { chaosModes: args.chaosModes } : {}),
        ...(args.fixedNowMs !== undefined ? { fixedNowMs: args.fixedNowMs } : {}),
        astCache: this.astMerkleCache,
      });
      return this.createToolPayload(report);
    }

    const res = runBehavioralAudit(files, undefined, args.schemaFiles, {
      workspaceRoot: this.workspaceRoot,
    });
    if (res.tag === "Err") {
      return this.createToolError(res.error);
    }
    return this.createToolPayload(res.value);
  }

  private async executeTwinVerifyDynamic(
    args: TwinVerifyDynamicArgs,
  ): Promise<McpToolCallResult> {
    const files: Record<string, string> = { ...(args.files ?? {}) };
    const targetPaths: string[] = [];
    if (args.targetPaths) {
      for (const p of args.targetPaths) {
        const norm = normalizeWorkspacePath(this.workspaceRoot, p);
        if (norm.tag === "Err") {
          return this.createToolError(norm.error);
        }
        targetPaths.push(norm.value.relPath);
        if (!(norm.value.relPath in files)) {
          const fromOverlay = this.overlayFs.readFile(norm.value.absFile);
          if (fromOverlay !== undefined) {
            files[norm.value.relPath] = fromOverlay;
          } else if (existsSync(norm.value.absFile)) {
            files[norm.value.relPath] = readFileSync(norm.value.absFile, "utf8");
          } else {
            return this.createToolError(`Target file not found: ${norm.value.relPath}`);
          }
        }
      }
    }
    let specPaths: string[] | undefined;
    if (args.specPaths) {
      specPaths = [];
      for (const sp of args.specPaths) {
        const norm = normalizeWorkspacePath(this.workspaceRoot, sp);
        if (norm.tag === "Err") {
          return this.createToolError(norm.error);
        }
        if (!existsSync(norm.value.absFile)) {
          return this.createToolError(`Spec file not found: ${norm.value.relPath}`);
        }
        specPaths.push(norm.value.absFile);
      }
    }

    const report = await runDynamicTwinVerify({
      workspaceRoot: this.workspaceRoot,
      files,
      ...(targetPaths.length > 0 ? { targetPaths } : {}),
      ...(specPaths !== undefined ? { specPaths } : {}),
      ...(args.chaosModes !== undefined ? { chaosModes: args.chaosModes } : {}),
      ...(args.fixedNowMs !== undefined ? { fixedNowMs: args.fixedNowMs } : {}),
      ...(args.baseRevisionSnapshot !== undefined
        ? { baseRevisionSnapshot: args.baseRevisionSnapshot }
        : {}),
      astCache: this.astMerkleCache,
    });
    return this.createToolPayload(report);
  }

  private executeBehavioralProjectEdit(args: BehavioralProjectEditArgs): McpToolCallResult {
    const persist = args.persistProdModel ?? args.prodLogs !== undefined;
    const req: BehavioralProjectEditRequest = {
      ...(args.prodLogs !== undefined ? { prodLogs: args.prodLogs } : {}),
      workspaceRoot: this.workspaceRoot,
      persistProdModel: persist,
      filesBefore: args.filesBefore,
      filesAfter: args.filesAfter,
      ...(args.schemaFiles !== undefined ? { schemaFiles: args.schemaFiles } : {}),
      ...(args.changedFiles !== undefined ? { changedFiles: args.changedFiles } : {}),
      ...(args.loopMultiplier !== undefined ? { loopMultiplier: args.loopMultiplier } : {}),
    };
    const res = runBehavioralProjectEdit(req);
    if (res.tag === "Err") {
      return this.createToolError(res.error);
    }
    if (args.gateMode !== undefined) {
      const targetFile =
        args.changedFiles?.[0] ??
        Object.keys(args.filesAfter).find((f) => args.filesBefore[f] !== args.filesAfter[f]) ??
        Object.keys(args.filesAfter)[0];
      if (targetFile !== undefined) {
        const neighborFiles: Record<string, string> = {};
        for (const [k, v] of Object.entries(args.filesAfter)) {
          if (k !== targetFile) neighborFiles[k] = v;
        }
        const gateRes = evaluatePreWriteBehavioralGate({
          workspaceRoot: this.workspaceRoot,
          editedFile: targetFile,
          contentBefore: args.filesBefore[targetFile] ?? "",
          contentAfter: args.filesAfter[targetFile] ?? "",
          ...(Object.keys(neighborFiles).length > 0 ? { neighborFiles } : {}),
          ...(args.schemaFiles !== undefined ? { schemaFiles: args.schemaFiles } : {}),
          mode: args.gateMode,
        });
        return this.createToolPayload({
          ...res.value,
          behavioralGate: {
            ...gateRes,
            feedback: formatBehavioralGateFeedback(gateRes),
          },
        });
      }
    }
    return this.createToolPayload(res.value);
  }

  private executeBehavioralGate(args: BehavioralGateArgs): McpToolCallResult {
    const gateRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: this.workspaceRoot,
      editedFile: args.editedFile,
      contentBefore: args.contentBefore,
      contentAfter: args.contentAfter,
      ...(args.neighborFiles !== undefined ? { neighborFiles: args.neighborFiles } : {}),
      ...(args.schemaFiles !== undefined ? { schemaFiles: args.schemaFiles } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      ...(args.maxScenarios !== undefined ? { maxScenarios: args.maxScenarios } : {}),
    });
    return this.createToolPayload({
      ...gateRes,
      feedback: formatBehavioralGateFeedback(gateRes),
    });
  }
}

export function createIdeMcpServer(options: IdeMcpServerOptions): IdeMcpServer {
  return new IdeMcpServer(options);
}

// ---------- Stdio Transport ----------

export function runStdioMcpServer(server: IdeMcpServer): Promise<void> {
  return new Promise<void>((resolveRun) => {
    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    let chain: Promise<void> = Promise.resolve();
    let shuttingDown = false;

    const finalize = async (): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      await chain;
      await server.dispose();
      resolveRun();
    };

    rl.on("line", (line: string) => {
      chain = chain
        .then(async () => {
          const out = await server.handleLine(line);
          if (out !== null) {
            process.stdout.write(`${out}\n`);
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[${MCP_SERVER_NAME}] unhandled error: ${msg}\n`);
        });
    });

    rl.on("close", () => {
      void finalize();
    });

    process.once("SIGINT", () => {
      rl.close();
    });
    process.once("SIGTERM", () => {
      rl.close();
    });
  });
}

function printUsage(): void {
  process.stderr.write(
    [
      `Usage: bun aileron-ide/src/mcp-server.ts [--root DIR]`,
      "",
      "Options:",
      "  --root DIR   Workspace root directory (default: current working directory)",
      "  -h, --help   Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const cliRes = parseMcpCliArgs(process.argv.slice(2), process.cwd());
  if (cliRes.tag === "Err") {
    process.stderr.write(`[${MCP_SERVER_NAME}] ${cliRes.error}\n`);
    printUsage();
    process.exitCode = 2;
    return;
  }
  if (cliRes.value.kind === "help") {
    printUsage();
    return;
  }

  const server = createIdeMcpServer({ workspaceRoot: cliRes.value.root });
  await runStdioMcpServer(server);
}

if (import.meta.main) {
  void main();
}
