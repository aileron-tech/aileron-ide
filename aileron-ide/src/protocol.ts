// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { readIdeEnvNonEmpty } from "./env.ts";
import { Err, Ok, type Result } from "./result.ts";
import type {
  ShellAfterParams,
  ShellAfterResult,
  ShellCompleteKind,
  ShellCompleteParams,
  ShellCompleteResult,
} from "./shell-ide.ts";

export type {
  ShellAfterParams,
  ShellAfterResult,
  ShellCompleteKind,
  ShellCompleteParams,
  ShellCompleteResult,
};

export const PROTOCOL_VERSION = 1 as const;
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_SOCKET_DIR = "/tmp/aileron-ide";

export type DaemonMethod =
  | "ping"
  | "status"
  | "diagnostics"
  | "inspect"
  | "check_snippet"
  | "check_virtual"
  | "shell_after"
  | "shell_complete"
  | "shutdown";

export type DaemonErrorCode =
  | "INVALID_REQUEST"
  | "UNKNOWN_METHOD"
  | "WORKSPACE_NOT_FOUND"
  | "FILE_NOT_FOUND"
  | "TS_ENGINE_ERROR"
  | "INTERNAL_ERROR";

export interface DaemonError {
  readonly code: DaemonErrorCode;
  readonly message: string;
}

export type DiagnosticSeverity = "error" | "warning" | "suggestion" | "message";

export interface EnrichedDiagnostic {
  readonly file: string;
  readonly relativeFile: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly code: number;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  readonly hint?: string;
  readonly formatted: string;
}

export interface SymbolLocation {
  readonly file: string;
  readonly relativeFile: string;
  readonly line: number;
  readonly column: number;
}

export interface PingParams {
  readonly workspaceRoot?: string;
}

export interface PingResult {
  readonly pong: true;
  readonly pid: number;
  readonly protocolVersion: number;
  readonly uptimeMs: number;
}

export interface StatusParams {
  readonly workspaceRoot?: string;
}

export interface WorkspaceEngineStatus {
  readonly workspaceRoot: string;
  readonly tsconfigPath: string | null;
  readonly loadedFiles: number;
  readonly lastQueryMs: number | null;
  readonly queryCount: number;
}

export interface StatusResult {
  readonly pid: number;
  readonly socketPath: string;
  readonly protocolVersion: number;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly idleTimeoutMs: number;
  readonly lastActivityAt: string;
  readonly workspaces: readonly WorkspaceEngineStatus[];
}

export interface DiagnosticsParams {
  readonly workspaceRoot?: string;
  readonly files?: readonly string[];
  readonly maxDiagnostics?: number;
  readonly includeWarnings?: boolean;
  readonly includeHints?: boolean;
}

export interface DiagnosticsResult {
  readonly workspaceRoot: string;
  readonly filesChecked: readonly string[];
  readonly diagnostics: readonly EnrichedDiagnostic[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
  readonly warm: boolean;
}

export interface InspectParams {
  readonly workspaceRoot?: string;
  readonly file: string;
  readonly symbol?: string;
  readonly line?: number;
  readonly col?: number;
  readonly includeMembers?: boolean;
}

export interface InspectResult {
  readonly workspaceRoot: string;
  readonly file: string;
  readonly relativeFile: string;
  readonly line: number;
  readonly column: number;
  readonly symbolName: string;
  readonly kind: string;
  readonly displayString: string;
  readonly documentation: string;
  readonly declaration?: string;
  readonly definition?: SymbolLocation;
  readonly members?: readonly string[];
  readonly elapsedMs: number;
  readonly warm: boolean;
}

export interface CheckSnippetParams {
  readonly workspaceRoot?: string;
  readonly file: string;
  readonly content: string;
  readonly maxDiagnostics?: number;
  readonly includeWarnings?: boolean;
  readonly includeHints?: boolean;
}

export interface CheckSnippetResult {
  readonly workspaceRoot: string;
  readonly file: string;
  readonly relativeFile: string;
  readonly ok: boolean;
  readonly diagnostics: readonly EnrichedDiagnostic[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
  readonly warm: boolean;
}

export interface VirtualDiagnostic {
  readonly line: number;
  readonly column: number;
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

export interface CheckVirtualParams {
  readonly dts: string;
  readonly source: string;
  readonly filename?: string;
  readonly maxDiagnostics?: number;
}

export interface CheckVirtualResult {
  readonly ok: boolean;
  readonly diagnostics: readonly VirtualDiagnostic[];
  readonly elapsedMs: number;
  readonly warm: boolean;
}

export interface ShutdownParams {
  readonly reason?: string;
}

export interface ShutdownResult {
  readonly shuttingDown: true;
  readonly pid: number;
}

export interface MethodParamsMap {
  readonly ping: PingParams;
  readonly status: StatusParams;
  readonly diagnostics: DiagnosticsParams;
  readonly inspect: InspectParams;
  readonly check_snippet: CheckSnippetParams;
  readonly check_virtual: CheckVirtualParams;
  readonly shell_after: ShellAfterParams;
  readonly shell_complete: ShellCompleteParams;
  readonly shutdown: ShutdownParams;
}

export interface MethodResultMap {
  readonly ping: PingResult;
  readonly status: StatusResult;
  readonly diagnostics: DiagnosticsResult;
  readonly inspect: InspectResult;
  readonly check_snippet: CheckSnippetResult;
  readonly check_virtual: CheckVirtualResult;
  readonly shell_after: ShellAfterResult;
  readonly shell_complete: ShellCompleteResult;
  readonly shutdown: ShutdownResult;
}

export type DaemonResultPayload = MethodResultMap[DaemonMethod];

export type DaemonRequest =
  | { readonly id: string; readonly method: "ping"; readonly params?: PingParams }
  | { readonly id: string; readonly method: "status"; readonly params?: StatusParams }
  | { readonly id: string; readonly method: "diagnostics"; readonly params: DiagnosticsParams }
  | { readonly id: string; readonly method: "inspect"; readonly params: InspectParams }
  | { readonly id: string; readonly method: "check_snippet"; readonly params: CheckSnippetParams }
  | { readonly id: string; readonly method: "check_virtual"; readonly params: CheckVirtualParams }
  | { readonly id: string; readonly method: "shell_after"; readonly params: ShellAfterParams }
  | { readonly id: string; readonly method: "shell_complete"; readonly params: ShellCompleteParams }
  | { readonly id: string; readonly method: "shutdown"; readonly params?: ShutdownParams };

export type DaemonResponse<T = DaemonResultPayload> =
  | { readonly id: string; readonly ok: true; readonly result: T }
  | { readonly id: string; readonly ok: false; readonly error: DaemonError };

export function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  const abs = resolve(workspaceRoot);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function getWorkspaceHash(workspaceRoot: string): string {
  const canonical = canonicalizeWorkspaceRoot(workspaceRoot);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function getDefaultSocketDir(): string {
  const fromEnv = readIdeEnvNonEmpty("SOCKET_DIR");
  if (fromEnv !== undefined) {
    return resolve(fromEnv);
  }
  return DEFAULT_SOCKET_DIR;
}

export function getSocketPath(workspaceRoot: string, socketDir?: string): string {
  const dir = socketDir !== undefined ? resolve(socketDir) : getDefaultSocketDir();
  const hash = getWorkspaceHash(workspaceRoot);
  return join(dir, `ws-${hash}.sock`);
}

export function encodeNdjson(payload: DaemonRequest | DaemonResponse): string {
  return `${JSON.stringify(payload)}\n`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function optionalString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): Result<DaemonError, string | undefined> {
  const val = obj[key];
  if (val === undefined) return Ok(undefined);
  if (!isString(val)) {
    return Err({ code: "INVALID_REQUEST", message: `Field '${key}' must be a string.` });
  }
  return Ok(val);
}

function optionalNumber(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): Result<DaemonError, number | undefined> {
  const val = obj[key];
  if (val === undefined) return Ok(undefined);
  if (!isFiniteNumber(val)) {
    return Err({ code: "INVALID_REQUEST", message: `Field '${key}' must be a finite number.` });
  }
  return Ok(val);
}

function optionalBoolean(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): Result<DaemonError, boolean | undefined> {
  const val = obj[key];
  if (val === undefined) return Ok(undefined);
  if (!isBoolean(val)) {
    return Err({ code: "INVALID_REQUEST", message: `Field '${key}' must be a boolean.` });
  }
  return Ok(val);
}

export function parseDaemonRequestLine(line: string): Result<DaemonError, DaemonRequest> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ code: "INVALID_REQUEST", message: `Malformed JSON: ${msg}` });
  }
  return validateDaemonRequest(raw);
}

export function validateDaemonRequest(raw: unknown): Result<DaemonError, DaemonRequest> {
  if (!isRecord(raw)) {
    return Err({ code: "INVALID_REQUEST", message: "Request must be a JSON object." });
  }
  const id = raw["id"];
  if (!isString(id) || id.length === 0) {
    return Err({ code: "INVALID_REQUEST", message: "Request 'id' must be a non-empty string." });
  }
  const method = raw["method"];
  if (!isString(method)) {
    return Err({ code: "INVALID_REQUEST", message: "Request 'method' must be a string." });
  }

  const rawParams = raw["params"];
  const paramsObj: Readonly<Record<string, unknown>> =
    rawParams === undefined ? {} : isRecord(rawParams) ? rawParams : {};
  if (rawParams !== undefined && !isRecord(rawParams)) {
    return Err({ code: "INVALID_REQUEST", message: "Request 'params' must be an object." });
  }

  switch (method) {
    case "ping": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      return Ok({
        id,
        method: "ping",
        params: ws.value !== undefined ? { workspaceRoot: ws.value } : {},
      });
    }
    case "status": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      return Ok({
        id,
        method: "status",
        params: ws.value !== undefined ? { workspaceRoot: ws.value } : {},
      });
    }
    case "shutdown": {
      const reason = optionalString(paramsObj, "reason");
      if (reason.tag === "Err") return reason;
      return Ok({
        id,
        method: "shutdown",
        params: reason.value !== undefined ? { reason: reason.value } : {},
      });
    }
    case "diagnostics": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      const maxDiag = optionalNumber(paramsObj, "maxDiagnostics");
      if (maxDiag.tag === "Err") return maxDiag;
      const incWarn = optionalBoolean(paramsObj, "includeWarnings");
      if (incWarn.tag === "Err") return incWarn;
      const incHints = optionalBoolean(paramsObj, "includeHints");
      if (incHints.tag === "Err") return incHints;
      const filesRaw = paramsObj["files"];
      if (filesRaw !== undefined && !isStringArray(filesRaw)) {
        return Err({ code: "INVALID_REQUEST", message: "Field 'files' must be an array of strings." });
      }
      return Ok({
        id,
        method: "diagnostics",
        params: {
          workspaceRoot: ws.value,
          files: filesRaw,
          maxDiagnostics: maxDiag.value,
          includeWarnings: incWarn.value,
          includeHints: incHints.value,
        },
      });
    }
    case "inspect": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      const file = paramsObj["file"];
      if (!isString(file) || file.length === 0) {
        return Err({ code: "INVALID_REQUEST", message: "inspect requires non-empty string 'file'." });
      }
      const symbol = optionalString(paramsObj, "symbol");
      if (symbol.tag === "Err") return symbol;
      const line = optionalNumber(paramsObj, "line");
      if (line.tag === "Err") return line;
      const col = optionalNumber(paramsObj, "col");
      if (col.tag === "Err") return col;
      const incMembers = optionalBoolean(paramsObj, "includeMembers");
      if (incMembers.tag === "Err") return incMembers;
      return Ok({
        id,
        method: "inspect",
        params: {
          workspaceRoot: ws.value,
          file,
          symbol: symbol.value,
          line: line.value,
          col: col.value,
          includeMembers: incMembers.value,
        },
      });
    }
    case "check_snippet": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      const file = paramsObj["file"];
      if (!isString(file) || file.length === 0) {
        return Err({
          code: "INVALID_REQUEST",
          message: "check_snippet requires non-empty string 'file'.",
        });
      }
      const content = paramsObj["content"];
      if (!isString(content)) {
        return Err({ code: "INVALID_REQUEST", message: "check_snippet requires string 'content'." });
      }
      const maxDiag = optionalNumber(paramsObj, "maxDiagnostics");
      if (maxDiag.tag === "Err") return maxDiag;
      const incWarn = optionalBoolean(paramsObj, "includeWarnings");
      if (incWarn.tag === "Err") return incWarn;
      const incHints = optionalBoolean(paramsObj, "includeHints");
      if (incHints.tag === "Err") return incHints;
      return Ok({
        id,
        method: "check_snippet",
        params: {
          workspaceRoot: ws.value,
          file,
          content,
          maxDiagnostics: maxDiag.value,
          includeWarnings: incWarn.value,
          includeHints: incHints.value,
        },
      });
    }
    case "check_virtual": {
      const dts = paramsObj["dts"];
      if (!isString(dts)) {
        return Err({ code: "INVALID_REQUEST", message: "check_virtual requires string 'dts'." });
      }
      const source = paramsObj["source"];
      if (!isString(source)) {
        return Err({
          code: "INVALID_REQUEST",
          message: "check_virtual requires string 'source'.",
        });
      }
      const filename = optionalString(paramsObj, "filename");
      if (filename.tag === "Err") return filename;
      const maxDiag = optionalNumber(paramsObj, "maxDiagnostics");
      if (maxDiag.tag === "Err") return maxDiag;
      return Ok({
        id,
        method: "check_virtual",
        params: {
          dts,
          source,
          ...(filename.value !== undefined ? { filename: filename.value } : {}),
          ...(maxDiag.value !== undefined ? { maxDiagnostics: maxDiag.value } : {}),
        },
      });
    }
    case "shell_after": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      const command = paramsObj["command"];
      if (!isString(command)) {
        return Err({ code: "INVALID_REQUEST", message: "shell_after requires string 'command'." });
      }
      const exitCode = paramsObj["exitCode"];
      if (typeof exitCode !== "number" || !Number.isFinite(exitCode)) {
        return Err({ code: "INVALID_REQUEST", message: "shell_after requires number 'exitCode'." });
      }
      const stdout = paramsObj["stdout"];
      const stderr = paramsObj["stderr"];
      const maxHints = optionalNumber(paramsObj, "maxHints");
      if (maxHints.tag === "Err") return maxHints;
      return Ok({
        id,
        method: "shell_after",
        params: {
          ...(ws.value !== undefined ? { workspaceRoot: ws.value } : {}),
          command,
          exitCode,
          stdout: isString(stdout) ? stdout : "",
          stderr: isString(stderr) ? stderr : "",
          ...(maxHints.value !== undefined ? { maxHints: maxHints.value } : {}),
        },
      });
    }
    case "shell_complete": {
      const ws = optionalString(paramsObj, "workspaceRoot");
      if (ws.tag === "Err") return ws;
      const query = paramsObj["query"];
      if (!isString(query)) {
        return Err({ code: "INVALID_REQUEST", message: "shell_complete requires string 'query'." });
      }
      const kindRaw = optionalString(paramsObj, "kind");
      if (kindRaw.tag === "Err") return kindRaw;
      const kind: ShellCompleteKind | undefined =
        kindRaw.value === "all" ||
        kindRaw.value === "path" ||
        kindRaw.value === "script" ||
        kindRaw.value === "test"
          ? kindRaw.value
          : undefined;
      const limit = optionalNumber(paramsObj, "limit");
      if (limit.tag === "Err") return limit;
      return Ok({
        id,
        method: "shell_complete",
        params: {
          ...(ws.value !== undefined ? { workspaceRoot: ws.value } : {}),
          query,
          ...(kind !== undefined ? { kind } : {}),
          ...(limit.value !== undefined ? { limit: limit.value } : {}),
        },
      });
    }
    default:
      return Err({ code: "UNKNOWN_METHOD", message: `Unknown method '${method}'.` });
  }
}

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<DaemonErrorCode>([
  "INVALID_REQUEST",
  "UNKNOWN_METHOD",
  "WORKSPACE_NOT_FOUND",
  "FILE_NOT_FOUND",
  "TS_ENGINE_ERROR",
  "INTERNAL_ERROR",
]);

function toDaemonErrorCode(code: string): DaemonErrorCode {
  if (VALID_ERROR_CODES.has(code)) {
    return code as DaemonErrorCode;
  }
  return "INTERNAL_ERROR";
}

export function parseDaemonResponseLine(
  line: string,
): Result<DaemonError, DaemonResponse<unknown>> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Err({ code: "INVALID_REQUEST", message: `Malformed response JSON: ${msg}` });
  }
  if (!isRecord(raw)) {
    return Err({ code: "INVALID_REQUEST", message: "Response must be a JSON object." });
  }
  const id = raw["id"];
  const ok = raw["ok"];
  if (!isString(id) || !isBoolean(ok)) {
    return Err({ code: "INVALID_REQUEST", message: "Response missing 'id' or boolean 'ok'." });
  }
  if (ok) {
    return Ok({ id, ok: true, result: raw["result"] });
  }
  const errObj = raw["error"];
  if (!isRecord(errObj) || !isString(errObj["code"]) || !isString(errObj["message"])) {
    return Err({ code: "INVALID_REQUEST", message: "Error response missing valid 'error' object." });
  }
  return Ok({
    id,
    ok: false,
    error: {
      code: toDaemonErrorCode(errObj["code"]),
      message: errObj["message"],
    },
  });
}
