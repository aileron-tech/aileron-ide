// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  EventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
} from "@mariozechner/pi-ai";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";

export const TOOL_NORMALIZER_ERROR_KEY = "__aileronToolError";

export const TRUNCATED_TOOL_ARGS_ERROR =
  "Tool call arguments were truncated before closing JSON/tag. Retry with a smaller edit or use 'write' for the full file.";

export function formatEmptyToolArgsError(toolName: string): string {
  return `Tool call '${toolName}' had empty or missing arguments. Provide complete JSON arguments.`;
}

export function formatNoopEditError(): string {
  return "No-op edit rejected: oldText and newText are identical (possible truncated tool call). Retry with the actual change or use 'write' for the full file.";
}

export interface NormalizationStats {
  readonly stitchedGhostFragments: number;
  readonly droppedGhostBlocks: number;
  readonly normalizedAliasCalls: number;
  readonly recoveredTextTagCalls: number;
  readonly repairedTruncatedCalls: number;
  readonly rejectedTruncatedCalls: number;
  readonly rejectedEmptyCalls: number;
}

export interface NormalizedMessageResult {
  readonly message: AssistantMessage;
  readonly stats: NormalizationStats;
}

export type JsonRepairOutcome =
  | { readonly tag: "Complete"; readonly value: Readonly<Record<string, unknown>> }
  | {
      readonly tag: "Repaired";
      readonly value: Readonly<Record<string, unknown>>;
      readonly closedOpenString: boolean;
    }
  | { readonly tag: "Empty" }
  | { readonly tag: "Unrecoverable" };

type MutableRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseStrictJsonObject(raw: string): Result<string, Readonly<Record<string, unknown>>> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return Err("empty");
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) {
      return Ok(parsed);
    }
    return Err("not_object");
  } catch (err) {
    return Err(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Pure structural repair for truncated JSON objects (missing closing quotes, brackets, or braces,
 * or trailing dangling commas/colons). Tracks whether an unclosed string literal had to be closed
 * so callers never silently execute code edits truncated mid-string.
 */
export function inspectAndRepairJsonObject(raw: string): JsonRepairOutcome {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { tag: "Empty" };
  }

  const strict = tryParseStrictJsonObject(trimmed);
  if (strict.tag === "Ok") {
    return { tag: "Complete", value: strict.value };
  }

  if (!trimmed.startsWith("{")) {
    return { tag: "Unrecoverable" };
  }

  // Scan structure to track unclosed strings and open container stack
  let inString = false;
  let escaped = false;
  const stack: Array<"{" | "["> = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" && stack[stack.length - 1] === "{") {
      stack.pop();
    } else if (ch === "]" && stack[stack.length - 1] === "[") {
      stack.pop();
    }
  }

  const buildCandidate = (base: string, closeStr: boolean, openStack: readonly ("{" | "[")[]): string => {
    let out = base;
    if (closeStr) {
      if (out.endsWith("\\")) {
        out = out.slice(0, -1);
      }
      out += '"';
    }
    // Trim trailing comma or dangling colon outside strings
    out = out.replace(/,\s*$/, "");
    if (/:\s*$/.test(out)) {
      out += "null";
    }
    // Remove dangling key without colon at end of object: `, "key"`
    out = out.replace(/,\s*"[^"]*"\s*$/, "");
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      out += openStack[i] === "{" ? "}" : "]";
    }
    return out;
  };

  const primary = buildCandidate(trimmed, inString, stack);
  const parsedPrimary = tryParseStrictJsonObject(primary);
  if (parsedPrimary.tag === "Ok") {
    return { tag: "Repaired", value: parsedPrimary.value, closedOpenString: inString };
  }

  // Fallback: drop trailing partial key/value after last comma outside quotes
  const lastComma = trimmed.lastIndexOf(",");
  if (lastComma > 0) {
    const truncatedAtComma = trimmed.slice(0, lastComma).trimEnd();
    const rescan = inspectAndRepairJsonObject(truncatedAtComma);
    if (rescan.tag === "Complete") {
      return { tag: "Repaired", value: rescan.value, closedOpenString: true };
    }
    if (rescan.tag === "Repaired") {
      return { tag: "Repaired", value: rescan.value, closedOpenString: true };
    }
  }

  return { tag: "Unrecoverable" };
}

function coercePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  return undefined;
}

function extractBashCommandFromCmdAlias(cmd: unknown): string | undefined {
  if (typeof cmd === "string" && cmd.trim().length > 0) {
    return cmd;
  }
  if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((item) => typeof item === "string")) {
    const parts = cmd as readonly string[];
    const first = (parts[0] ?? "").trim();
    const second = (parts[1] ?? "").trim();
    if (
      parts.length >= 3 &&
      (first === "bash" || first === "sh" || first === "/bin/bash" || first === "/bin/sh") &&
      (second === "-lc" || second === "-c" || second === "lc" || second === "-cl")
    ) {
      return parts.slice(2).join(" ");
    }
    return parts.join(" ");
  }
  return undefined;
}

/**
 * Pure parameter alias normalizer for OSS models (e.g. gpt-oss-120b emitting
 * `cmd: ["bash", "lc", "..."]` or `line_start`/`line_end` or `old_text`/`new_text`).
 */
export function normalizeToolCallArguments(
  toolName: string,
  rawArgs: unknown,
): { readonly args: Readonly<Record<string, unknown>>; readonly normalized: boolean } {
  if (!isPlainRecord(rawArgs)) {
    return { args: {}, normalized: false };
  }

  const out: MutableRecord = { ...rawArgs };
  let normalized = false;

  if (toolName === "bash") {
    if (typeof out["command"] !== "string" || out["command"].trim().length === 0) {
      const fromCmd = extractBashCommandFromCmdAlias(out["cmd"]);
      if (fromCmd !== undefined) {
        out["command"] = fromCmd;
        delete out["cmd"];
        normalized = true;
      } else if (typeof out["script"] === "string" && out["script"].trim().length > 0) {
        out["command"] = out["script"];
        delete out["script"];
        normalized = true;
      }
    }
  } else if (toolName === "read") {
    if (typeof out["path"] !== "string" || out["path"].trim().length === 0) {
      for (const alias of ["file_path", "filePath", "filepath", "file"]) {
        const val = out[alias];
        if (typeof val === "string" && val.trim().length > 0) {
          out["path"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
    if (out["offset"] === undefined) {
      const startVal =
        coercePositiveInt(out["line_start"]) ??
        coercePositiveInt(out["start_line"]) ??
        coercePositiveInt(out["startLine"]);
      if (startVal !== undefined) {
        out["offset"] = startVal;
        delete out["line_start"];
        delete out["start_line"];
        delete out["startLine"];
        normalized = true;
      }
    }
    if (out["limit"] === undefined) {
      const endVal =
        coercePositiveInt(out["line_end"]) ??
        coercePositiveInt(out["end_line"]) ??
        coercePositiveInt(out["endLine"]);
      if (endVal !== undefined) {
        const startOffset = coercePositiveInt(out["offset"]) ?? 1;
        out["limit"] = Math.max(1, endVal - startOffset + 1);
        delete out["line_end"];
        delete out["end_line"];
        delete out["endLine"];
        normalized = true;
      }
    }
  } else if (toolName === "edit") {
    if (typeof out["path"] !== "string" || out["path"].trim().length === 0) {
      for (const alias of ["file_path", "filePath", "filepath", "file"]) {
        const val = out[alias];
        if (typeof val === "string" && val.trim().length > 0) {
          out["path"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
    if (typeof out["oldText"] !== "string") {
      for (const alias of ["old_text", "old_string", "oldString", "search"]) {
        const val = out[alias];
        if (typeof val === "string") {
          out["oldText"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
    if (typeof out["newText"] !== "string") {
      for (const alias of ["new_text", "new_string", "newString", "replace"]) {
        const val = out[alias];
        if (typeof val === "string") {
          out["newText"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
  } else if (toolName === "write") {
    if (typeof out["path"] !== "string" || out["path"].trim().length === 0) {
      for (const alias of ["file_path", "filePath", "filepath", "file"]) {
        const val = out[alias];
        if (typeof val === "string" && val.trim().length > 0) {
          out["path"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
    if (typeof out["content"] !== "string") {
      for (const alias of ["text", "body", "contents"]) {
        const val = out[alias];
        if (typeof val === "string") {
          out["content"] = val;
          delete out[alias];
          normalized = true;
          break;
        }
      }
    }
  }

  return { args: out, normalized };
}

/**
 * Pure validation of required arguments for built-in coding tools.
 * Returns `Err(message)` when empty/missing required fields, or `Ok(normalizedArgs)`.
 */
export function validateBuiltInToolArgs(
  toolName: string,
  rawArgs: unknown,
): Result<string, Readonly<Record<string, unknown>>> {
  if (!isPlainRecord(rawArgs)) {
    return Err(formatEmptyToolArgsError(toolName));
  }

  // Propagate explicit truncation/normalization error attached during streaming
  const sentinelErr = rawArgs[TOOL_NORMALIZER_ERROR_KEY];
  if (typeof sentinelErr === "string" && sentinelErr.length > 0) {
    return Err(sentinelErr);
  }

  const { args } = normalizeToolCallArguments(toolName, rawArgs);
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return Err(formatEmptyToolArgsError(toolName));
  }

  if (toolName === "read") {
    if (typeof args["path"] !== "string" || args["path"].trim().length === 0) {
      return Err(formatEmptyToolArgsError("read"));
    }
    return Ok(args);
  }

  if (toolName === "bash") {
    if (typeof args["command"] !== "string" || args["command"].trim().length === 0) {
      return Err(formatEmptyToolArgsError("bash"));
    }
    return Ok(args);
  }

  if (toolName === "write") {
    if (
      typeof args["path"] !== "string" ||
      args["path"].trim().length === 0 ||
      typeof args["content"] !== "string"
    ) {
      return Err(formatEmptyToolArgsError("write"));
    }
    return Ok(args);
  }

  if (toolName === "edit") {
    if (
      typeof args["path"] !== "string" ||
      args["path"].trim().length === 0 ||
      typeof args["oldText"] !== "string" ||
      typeof args["newText"] !== "string"
    ) {
      return Err(formatEmptyToolArgsError("edit"));
    }
    if (args["oldText"] === args["newText"]) {
      return Err(formatNoopEditError());
    }
    return Ok(args);
  }

  if (toolName === "repl") {
    if (typeof args["code"] !== "string" || args["code"].trim().length === 0) {
      return Err(formatEmptyToolArgsError("repl"));
    }
    return Ok(args);
  }

  return Ok(args);
}

function isSafeToRecoverTruncatedCall(
  toolName: string,
  repairedArgs: Readonly<Record<string, unknown>>,
  closedOpenString: boolean,
): boolean {
  const validated = validateBuiltInToolArgs(toolName, repairedArgs);
  if (validated.tag === "Err") {
    return false;
  }
  // Never silently execute mutating calls (`edit` / `write`) when a string literal was cut off mid-value
  if ((toolName === "edit" || toolName === "write") && closedOpenString) {
    return false;
  }
  // Read-only `read` call is safe if path wasn't cut off mid-string
  if (toolName === "read") {
    return !closedOpenString;
  }
  // `bash` is safe only if only outer JSON container closing was missing (command string complete)
  if (toolName === "bash") {
    return !closedOpenString;
  }
  // Complete schema-valid edit/write where only outer `}` was omitted (no mid-string cutoff)
  return !closedOpenString;
}

export interface TextTagExtractionResult {
  readonly calls: readonly ToolCall[];
  readonly recoveredCount: number;
  readonly truncatedErrorCount: number;
}

const KNOWN_TEXT_TOOLS: ReadonlySet<string> = new Set<string>([
  "read",
  "edit",
  "write",
  "bash",
  "repl",
]);

function parseFunctionXmlBlock(
  toolName: string,
  body: string,
  closedFunctionTag: boolean,
  callId: string,
): { readonly call: ToolCall; readonly isTruncatedError: boolean } {
  const trimmedBody = body.trim();

  // Style 1: JSON body inside `<function=read>{"path": "..."}`
  if (trimmedBody.startsWith("{")) {
    const repaired = inspectAndRepairJsonObject(trimmedBody);
    if (repaired.tag === "Complete") {
      const { args } = normalizeToolCallArguments(toolName, repaired.value);
      return {
        call: { type: "toolCall", id: callId, name: toolName, arguments: { ...args } },
        isTruncatedError: false,
      };
    }
    if (
      repaired.tag === "Repaired" &&
      isSafeToRecoverTruncatedCall(toolName, repaired.value, repaired.closedOpenString)
    ) {
      const { args } = normalizeToolCallArguments(toolName, repaired.value);
      return {
        call: { type: "toolCall", id: callId, name: toolName, arguments: { ...args } },
        isTruncatedError: false,
      };
    }
    return {
      call: {
        type: "toolCall",
        id: callId,
        name: toolName,
        arguments: { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR },
      },
      isTruncatedError: true,
    };
  }

  // Style 2: `<parameter=key>value</parameter>` pairs (possibly unclosed on last param)
  const paramRe = /<parameter=([A-Za-z0-9_-]+)>([\s\S]*?)(<\/parameter>|$)/g;
  const parsedParams: MutableRecord = {};
  let hasUnclosedParam = false;
  let matchedAny = false;
  let pm: RegExpExecArray | null = paramRe.exec(body);
  while (pm !== null) {
    matchedAny = true;
    const key = pm[1] ?? "";
    const rawVal = (pm[2] ?? "").replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    const closeTag = pm[3] ?? "";
    if (closeTag !== "</parameter>") {
      hasUnclosedParam = true;
    }
    if (key.length > 0) {
      if ((key === "offset" || key === "limit" || key === "timeout") && /^\d+$/.test(rawVal.trim())) {
        parsedParams[key] = Number(rawVal.trim());
      } else {
        parsedParams[key] = rawVal;
      }
    }
    pm = paramRe.exec(body);
  }

  if (matchedAny) {
    const { args } = normalizeToolCallArguments(toolName, parsedParams);
    const validated = validateBuiltInToolArgs(toolName, args);
    const truncatedMutating =
      (hasUnclosedParam || !closedFunctionTag) && (toolName === "edit" || toolName === "write");
    if (validated.tag === "Ok" && !truncatedMutating && !hasUnclosedParam) {
      return {
        call: { type: "toolCall", id: callId, name: toolName, arguments: { ...validated.value } },
        isTruncatedError: false,
      };
    }
    return {
      call: {
        type: "toolCall",
        id: callId,
        name: toolName,
        arguments: { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR },
      },
      isTruncatedError: true,
    };
  }

  return {
    call: {
      type: "toolCall",
      id: callId,
      name: toolName,
      arguments: { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR },
    },
    isTruncatedError: true,
  };
}

/**
 * Pure detector & structural recoverer for raw `<tool_call>{...` or `<function=...>`
 * blocks emitted in assistant text when `tool_calls` is empty (including unclosed tags).
 */
export function extractToolCallsFromAssistantText(
  text: string,
  knownTools: ReadonlySet<string> = KNOWN_TEXT_TOOLS,
): TextTagExtractionResult {
  const calls: ToolCall[] = [];
  let recoveredCount = 0;
  let truncatedErrorCount = 0;
  let seq = 0;

  // 1. `<tool_call> ... (</tool_call> | EOF)`
  const toolCallTagRe = /<tool_call>\s*([\s\S]*?)(?:<\/tool_call>|$)/gi;
  let m: RegExpExecArray | null = toolCallTagRe.exec(text);
  while (m !== null) {
    seq += 1;
    const body = (m[1] ?? "").trim();
    const callId = `recovered_tc_${seq}`;

    // Check if body contains nested `<function=name>...`
    const nestedFunc = /^<function=([A-Za-z0-9_-]+)>([\s\S]*?)(<\/function>|$)/i.exec(body);
    if (nestedFunc !== null) {
      const fnName = (nestedFunc[1] ?? "").trim();
      if (knownTools.has(fnName)) {
        const res = parseFunctionXmlBlock(
          fnName,
          nestedFunc[2] ?? "",
          nestedFunc[3] === "</function>",
          callId,
        );
        calls.push(res.call);
        if (res.isTruncatedError) truncatedErrorCount += 1;
        else recoveredCount += 1;
      }
      m = toolCallTagRe.exec(text);
      continue;
    }

    const repaired = inspectAndRepairJsonObject(body);
    if (repaired.tag === "Complete" || repaired.tag === "Repaired") {
      const obj = repaired.value;
      const rawName =
        typeof obj["name"] === "string"
          ? obj["name"]
          : typeof obj["function"] === "string"
            ? obj["function"]
            : typeof obj["tool"] === "string"
              ? obj["tool"]
              : "";
      const toolName = rawName.trim();
      if (knownTools.has(toolName)) {
        const rawNestedArgs =
          obj["arguments"] ?? obj["parameters"] ?? obj["args"] ?? {};
        let nestedObj: Readonly<Record<string, unknown>> | null = null;
        let nestedClosedString = repaired.tag === "Repaired" ? repaired.closedOpenString : false;

        if (isPlainRecord(rawNestedArgs)) {
          nestedObj = rawNestedArgs;
        } else if (typeof rawNestedArgs === "string") {
          const parsedStr = inspectAndRepairJsonObject(rawNestedArgs);
          if (parsedStr.tag === "Complete") {
            nestedObj = parsedStr.value;
          } else if (parsedStr.tag === "Repaired") {
            nestedObj = parsedStr.value;
            nestedClosedString = nestedClosedString || parsedStr.closedOpenString;
          }
        }

        if (
          nestedObj !== null &&
          (repaired.tag === "Complete" ||
            isSafeToRecoverTruncatedCall(toolName, nestedObj, nestedClosedString))
        ) {
          const { args } = normalizeToolCallArguments(toolName, nestedObj);
          const validated = validateBuiltInToolArgs(toolName, args);
          if (validated.tag === "Ok") {
            calls.push({
              type: "toolCall",
              id: callId,
              name: toolName,
              arguments: { ...validated.value },
            });
            recoveredCount += 1;
            m = toolCallTagRe.exec(text);
            continue;
          }
        }

        calls.push({
          type: "toolCall",
          id: callId,
          name: toolName,
          arguments: { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR },
        });
        truncatedErrorCount += 1;
        m = toolCallTagRe.exec(text);
        continue;
      }
    }

    // Even if JSON was completely cut off, try extracting `"name": "<tool>"` to produce a clean recovery error
    const nameHint = /"(?:name|function|tool)"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(body);
    const hintedTool = nameHint?.[1]?.trim() ?? "";
    const fallbackTool = knownTools.has(hintedTool) ? hintedTool : "edit";
    calls.push({
      type: "toolCall",
      id: callId,
      name: fallbackTool,
      arguments: { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR },
    });
    truncatedErrorCount += 1;
    m = toolCallTagRe.exec(text);
  }

  // 2. Standalone `<function=name>...</function>` (when no `<tool_call>` matched)
  if (calls.length === 0) {
    const funcRe = /<function=([A-Za-z0-9_-]+)>([\s\S]*?)(<\/function>|$)/gi;
    let fm: RegExpExecArray | null = funcRe.exec(text);
    while (fm !== null) {
      const fnName = (fm[1] ?? "").trim();
      if (knownTools.has(fnName)) {
        seq += 1;
        const res = parseFunctionXmlBlock(
          fnName,
          fm[2] ?? "",
          fm[3] === "</function>",
          `recovered_fn_${seq}`,
        );
        calls.push(res.call);
        if (res.isTruncatedError) truncatedErrorCount += 1;
        else recoveredCount += 1;
      }
      fm = funcRe.exec(text);
    }
  }

  return { calls, recoveredCount, truncatedErrorCount };
}

/**
 * Pure assistant-message normalizer:
 * 1. Stitches orphan nameless split-chunk fragments (`id=""`, `name=""`) back onto the
 *    preceding real tool call (fixes Nebius vLLM `gpt-oss-120b` streaming tail split) and
 *    drops ghost nameless blocks so `tool_call_id=""` never poisons the next turn.
 * 2. Detects truncated raw JSON args (that `partial-json` would otherwise silently corrupt),
 *    recovers safe complete/read-only calls, and rejects truncated edits/writes cleanly.
 * 3. Normalizes common OSS parameter aliases (`cmd`, `line_start`/`line_end`, `old_text`/`new_text`).
 * 4. Recovers unclosed `<tool_call>` / `<function=...>` blocks from text when `tool_calls` is empty.
 */
export function normalizeAssistantMessageToolCalls(
  message: AssistantMessage,
  rawArgsByContentIndex?: ReadonlyMap<number, string>,
  knownTools: ReadonlySet<string> = KNOWN_TEXT_TOOLS,
): NormalizedMessageResult {
  let stitchedGhostFragments = 0;
  let droppedGhostBlocks = 0;
  let normalizedAliasCalls = 0;
  let recoveredTextTagCalls = 0;
  let repairedTruncatedCalls = 0;
  let rejectedTruncatedCalls = 0;
  let rejectedEmptyCalls = 0;

  interface StagedBlock {
    block: AssistantMessage["content"][number];
    rawArgs: string | undefined;
    stitched: boolean;
  }

  const staged: StagedBlock[] = [];
  let lastRealToolIdx = -1;

  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i];
    if (block === undefined) continue;

    if (block.type !== "toolCall") {
      staged.push({ block, rawArgs: undefined, stitched: false });
      continue;
    }

    const rawArgs = rawArgsByContentIndex?.get(i);
    const trimmedName = block.name.trim();

    // Nameless ghost tool call block (e.g. vLLM streaming split tail chunk: id="", name="", args=":200}" or "{}")
    if (trimmedName.length === 0) {
      const orphanRaw =
        rawArgs !== undefined && rawArgs.length > 0
          ? rawArgs
          : typeof block.arguments === "string"
            ? block.arguments
            : "";

      if (lastRealToolIdx >= 0 && orphanRaw.length > 0) {
        const prevEntry = staged[lastRealToolIdx];
        if (prevEntry !== undefined && prevEntry.block.type === "toolCall") {
          const prevRaw = prevEntry.rawArgs ?? "";
          if (prevRaw.length > 0) {
            const combinedRaw = prevRaw + orphanRaw;
            const prevStrict = tryParseStrictJsonObject(prevRaw);
            const combinedStrict = tryParseStrictJsonObject(combinedRaw);
            if (prevStrict.tag === "Err" && combinedStrict.tag === "Ok") {
              prevEntry.rawArgs = combinedRaw;
              prevEntry.block = {
                ...prevEntry.block,
                arguments: { ...combinedStrict.value },
              };
              prevEntry.stitched = true;
              stitchedGhostFragments += 1;
            } else if (prevStrict.tag === "Err") {
              const combinedRepair = inspectAndRepairJsonObject(combinedRaw);
              if (combinedRepair.tag === "Complete" || combinedRepair.tag === "Repaired") {
                prevEntry.rawArgs = combinedRaw;
                prevEntry.block = {
                  ...prevEntry.block,
                  arguments: { ...combinedRepair.value },
                };
                prevEntry.stitched = true;
                stitchedGhostFragments += 1;
              }
            }
          }
        }
      }
      droppedGhostBlocks += 1;
      continue;
    }

    staged.push({ block, rawArgs, stitched: false });
    lastRealToolIdx = staged.length - 1;
  }

  let syntheticIdCounter = 0;
  const finalContent: AssistantMessage["content"][number][] = [];
  let hasToolCalls = false;

  for (const entry of staged) {
    if (entry.block.type !== "toolCall") {
      finalContent.push(entry.block);
      continue;
    }

    hasToolCalls = true;
    const tc = entry.block;
    const toolName = tc.name.trim();
    const safeId =
      tc.id.trim().length > 0 ? tc.id : `tc_norm_${(syntheticIdCounter += 1)}`;

    let resolvedArgs: Readonly<Record<string, unknown>> = isPlainRecord(tc.arguments)
      ? tc.arguments
      : {};

    // Inspect raw streamed JSON if captured to detect silent truncation by partial-json
    if (entry.rawArgs !== undefined) {
      const repair = inspectAndRepairJsonObject(entry.rawArgs);
      if (repair.tag === "Empty") {
        rejectedEmptyCalls += 1;
        resolvedArgs = { [TOOL_NORMALIZER_ERROR_KEY]: formatEmptyToolArgsError(toolName) };
      } else if (repair.tag === "Complete") {
        resolvedArgs = repair.value;
      } else if (repair.tag === "Repaired") {
        if (isSafeToRecoverTruncatedCall(toolName, repair.value, repair.closedOpenString)) {
          repairedTruncatedCalls += 1;
          resolvedArgs = repair.value;
        } else {
          rejectedTruncatedCalls += 1;
          resolvedArgs = { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR };
        }
      } else {
        rejectedTruncatedCalls += 1;
        resolvedArgs = { [TOOL_NORMALIZER_ERROR_KEY]: TRUNCATED_TOOL_ARGS_ERROR };
      }
    }

    // Apply OSS parameter alias normalization if not already marked with an error
    if (typeof resolvedArgs[TOOL_NORMALIZER_ERROR_KEY] !== "string") {
      const aliasRes = normalizeToolCallArguments(toolName, resolvedArgs);
      resolvedArgs = aliasRes.args;
      if (aliasRes.normalized) {
        normalizedAliasCalls += 1;
      }
    }

    finalContent.push({
      ...tc,
      id: safeId,
      name: toolName,
      arguments: { ...resolvedArgs },
    });
  }

  // If no structured tool calls exist, check text blocks for raw/unclosed `<tool_call>` or `<function=...>` tags
  let finalStopReason = message.stopReason;
  if (!hasToolCalls && (message.stopReason === "stop" || message.stopReason === "length")) {
    const textParts: string[] = [];
    for (const block of finalContent) {
      if (block.type === "text" && block.text.length > 0) {
        textParts.push(block.text);
      }
    }
    const combinedText = textParts.join("\n");
    if (
      combinedText.includes("<tool_call>") ||
      /<function=[A-Za-z0-9_-]+>/i.test(combinedText)
    ) {
      const extracted = extractToolCallsFromAssistantText(combinedText, knownTools);
      if (extracted.calls.length > 0) {
        for (const recovered of extracted.calls) {
          finalContent.push(recovered);
        }
        recoveredTextTagCalls += extracted.recoveredCount;
        rejectedTruncatedCalls += extracted.truncatedErrorCount;
        finalStopReason = "toolUse";
      }
    }
  }

  return {
    message: {
      ...message,
      content: finalContent,
      stopReason: finalStopReason,
    },
    stats: {
      stitchedGhostFragments,
      droppedGhostBlocks,
      normalizedAliasCalls,
      recoveredTextTagCalls,
      repairedTruncatedCalls,
      rejectedTruncatedCalls,
      rejectedEmptyCalls,
    },
  };
}

export type OnNormalizationCallback = (stats: NormalizationStats) => void;

/**
 * Wraps `pi-ai`'s `streamSimple` (or any `StreamFn`) to normalize OSS OpenAI-compatible
 * tool calls at the streaming boundary BEFORE `pi-agent-core` executes or records them.
 */
export function createOssNormalizedStreamFn(
  innerStreamFn: StreamFn,
  onNormalized?: OnNormalizationCallback,
): StreamFn {
  return async (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): Promise<AssistantMessageEventStream> => {
    const innerStream = await innerStreamFn(model, context, options);
    const wrapped = new EventStream<AssistantMessageEvent, AssistantMessage>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return event.message;
        if (event.type === "error") return event.error;
        throw new Error(`Unexpected terminal event type: ${event.type}`);
      },
    );

    void (async () => {
      const rawArgsByContentIndex = new Map<number, string>();
      try {
        for await (const event of innerStream) {
          if (event.type === "toolcall_start") {
            rawArgsByContentIndex.set(event.contentIndex, "");
            wrapped.push(event);
            continue;
          }
          if (event.type === "toolcall_delta") {
            const prev = rawArgsByContentIndex.get(event.contentIndex) ?? "";
            rawArgsByContentIndex.set(event.contentIndex, prev + event.delta);
            wrapped.push(event);
            continue;
          }
          if (event.type === "done") {
            const normalized = normalizeAssistantMessageToolCalls(
              event.message,
              rawArgsByContentIndex,
            );
            const s = normalized.stats;
            if (
              onNormalized !== undefined &&
              (s.stitchedGhostFragments > 0 ||
                s.droppedGhostBlocks > 0 ||
                s.normalizedAliasCalls > 0 ||
                s.recoveredTextTagCalls > 0 ||
                s.repairedTruncatedCalls > 0 ||
                s.rejectedTruncatedCalls > 0 ||
                s.rejectedEmptyCalls > 0)
            ) {
              onNormalized(s);
            }
            const nextReason: "stop" | "length" | "toolUse" =
              normalized.message.stopReason === "toolUse"
                ? "toolUse"
                : normalized.message.stopReason === "length"
                  ? "length"
                  : "stop";
            wrapped.push({
              type: "done",
              reason: nextReason,
              message: normalized.message,
            });
            wrapped.end(normalized.message);
            return;
          }
          if (event.type === "error") {
            wrapped.push(event);
            wrapped.end(event.error);
            return;
          }
          wrapped.push(event);
        }
        const finalMsg = await innerStream.result();
        const normalized = normalizeAssistantMessageToolCalls(finalMsg, rawArgsByContentIndex);
        wrapped.end(normalized.message);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const errorMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage: msg,
          timestamp: Date.now(),
        };
        wrapped.push({ type: "error", reason: "error", error: errorMsg });
        wrapped.end(errorMsg);
      }
    })();

    return wrapped;
  };
}
