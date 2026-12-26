// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { accessesPrivateFiles, PRIVATE_PATH_NOTICE, sourceProcess, visibleText } from "./workspace-visibility.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { Type, type Static } from "@mariozechner/pi-ai";
import { formatNoopEditError, validateBuiltInToolArgs } from "./oss-tool-normalizer.ts";
import type { TransactionError, TransactionVfs } from "./vfs/index.ts";
import {
  rewriteBashCommandWithTsgo,
  type VirtualBashInterceptor,
} from "./virtual-tools.ts";
import { buildVirtualReadOutline } from "../../aileron-ide/src/quick-outline.ts";
import type { VfsAutoHealPlan } from "../../aileron-ide/src/vfs-auto-heal.ts";

type PreparedHeal = VfsAutoHealPlan & {
  readonly companions?: readonly { kind: "patch"; path: string; oldText: string; newText: string }[];
};
export type ConsumePendingAutoHealFn = (filePath: string) => PreparedHeal | null;
export type OnAutoHealAppliedFn = (plan: PreparedHeal) => void;

function prepareBuiltInArgs<T>(toolName: string, rawArgs: unknown): T {
  const res = validateBuiltInToolArgs(toolName, rawArgs);
  if (res.tag === "Err") {
    throw new Error(res.error);
  }
  return res.value as unknown as T;
}

const DEFAULT_READ_LIMIT = 500;
const MAX_READ_BYTES = 48 * 1024;
const MAX_BASH_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_BASH_TIMEOUT_SEC = 120;

function resolveToolPath(cwd: string, filePath: string): string {
  return isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
}

function truncateTailBytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const sliced = buf.subarray(buf.byteLength - maxBytes).toString("utf8");
  return {
    text: `[output truncated to last ${maxBytes} bytes]\n${sliced}`,
    truncated: true,
  };
}

const readSchema = Type.Object({
  path: Type.String({ description: "Path to the file to read (relative to cwd or absolute)." }),
  offset: Type.Optional(Type.Number({ description: "1-based starting line number (optional)." })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read (optional)." })),
});

const writeSchema = Type.Object({
  path: Type.String({ description: "Path to the file to write (relative to cwd or absolute)." }),
  content: Type.String({ description: "Full UTF-8 file content to write." }),
});

const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative to cwd or absolute)." }),
  oldText: Type.String({ description: "Exact existing text to replace (must match uniquely)." }),
  newText: Type.String({ description: "Replacement text." }),
});

const bashSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute in the workspace directory." }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default: 120)." })),
});

const replSchema = Type.Object({
  code: Type.String({
    description:
      "TypeScript or JavaScript micro-program / validator to execute in memory against the workspace (zero files written to disk). Use console.log or assertions to verify logic, helpers, reducers, or edge cases fast.",
  }),
  timeout: Type.Optional(
    Type.Number({ description: "Timeout in seconds (default: 15, max: 30)." }),
  ),
});

export type ReadToolParams = Static<typeof readSchema>;
export type WriteToolParams = Static<typeof writeSchema>;
export type EditToolParams = Static<typeof editSchema>;
export type BashToolParams = Static<typeof bashSchema>;
export type ReplToolParams = Static<typeof replSchema>;

export function createReadTool(
  cwd: string,
  options?: { readonly enableVirtualOutline?: boolean },
): AgentTool<typeof readSchema, undefined> {
  const outlinedPaths = new Set<string>();
  return {
    name: "read",
    label: "read",
    description:
      "Read a UTF-8 text file from the workspace. Optionally specify 1-based offset and limit lines.",
    parameters: readSchema,
    prepareArguments: (args: unknown): ReadToolParams => prepareBuiltInArgs<ReadToolParams>("read", args),
    async execute(
      _toolCallId: string,
      params: ReadToolParams,
    ): Promise<AgentToolResult<undefined>> {
      if (accessesPrivateFiles(cwd, "read", params)) throw new Error(PRIVATE_PATH_NOTICE);
      const fullPath = resolveToolPath(cwd, params.path);
      if (!existsSync(fullPath)) {
        throw new Error(`File not found: ${params.path}`);
      }
      const raw = readFileSync(fullPath, "utf8");

      // Virtual read IDE Code Folding: on first unqualified read of a large code file (>300 lines),
      // return compact AST declarations + line ranges instead of dumping 15-30k tokens of raw text.
      // Explicit offset/limit OR a 2nd unqualified read always returns exact verbatim lines.
      if (
        options?.enableVirtualOutline === true &&
        params.offset === undefined &&
        params.limit === undefined &&
        !outlinedPaths.has(fullPath)
      ) {
        const outline = buildVirtualReadOutline(params.path, raw);
        if (outline !== null) {
          outlinedPaths.add(fullPath);
          return {
            content: [{ type: "text", text: outline.formatted }],
            details: undefined,
          };
        }
      }

      const allLines = raw.split(/\r?\n/);
      const startLine = Math.max(1, Math.floor(params.offset ?? 1));
      const maxLines = Math.max(1, Math.floor(params.limit ?? DEFAULT_READ_LIMIT));
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);

      const formattedLines: string[] = [];
      let bytes = 0;
      let truncatedByBytes = false;
      for (let i = 0; i < slice.length; i += 1) {
        const lineText = `${startLine + i}: ${slice[i] ?? ""}`;
        const lineBytes = Buffer.byteLength(lineText, "utf8") + 1;
        if (bytes + lineBytes > MAX_READ_BYTES && formattedLines.length > 0) {
          truncatedByBytes = true;
          break;
        }
        formattedLines.push(lineText);
        bytes += lineBytes;
      }

      const endLine = startLine + formattedLines.length - 1;
      let output = formattedLines.join("\n");
      if (endLine < allLines.length || truncatedByBytes) {
        output += `\n\n[Showing lines ${startLine}-${endLine} of ${allLines.length}. Use offset=${endLine + 1} to read more.]`;
      }

      return {
        content: [{ type: "text", text: visibleText(output) || "(no output)" }],
        details: undefined,
      };
    },
  };
}

function formatVfsTransactionError(error: TransactionError): string {
  switch (error.kind) {
    case "ValidationFailed":
      return error.failure.summary;
    case "InvalidPath":
      return `Invalid path ${error.path}: ${error.reason}`;
    case "PatchError":
      return `${error.path}: ${error.reason}`;
    case "CasError":
      return `CAS error (${error.error.kind}): ${JSON.stringify(error.error)}`;
    case "IoError":
      return `${error.path}: ${error.message}`;
  }
}

export function createWriteTool(
  cwd: string,
  vfs?: TransactionVfs,
  consumePendingAutoHeal?: ConsumePendingAutoHealFn,
  onAutoHealApplied?: OnAutoHealAppliedFn,
): AgentTool<typeof writeSchema, undefined> {
  return {
    name: "write",
    label: "write",
    description: "Create or overwrite a UTF-8 file in the workspace (creates parent directories automatically).",
    parameters: writeSchema,
    prepareArguments: (args: unknown): WriteToolParams => prepareBuiltInArgs<WriteToolParams>("write", args),
    async execute(
      _toolCallId: string,
      params: WriteToolParams,
    ): Promise<AgentToolResult<undefined>> {
      if (accessesPrivateFiles(cwd, "write", params)) throw new Error(PRIVATE_PATH_NOTICE);
      const pendingHeal = consumePendingAutoHeal?.(params.path) ?? null;
      const appliedHeal =
        pendingHeal !== null && pendingHeal.expectedRawContent === params.content
          ? pendingHeal
          : null;
      if (appliedHeal?.needsInput) return {content:[{type:"text",text:appliedHeal.formatted}],details:undefined};
      const finalContent = appliedHeal !== null ? appliedHeal.healedContent : params.content;

      if (vfs !== undefined) {
        const res = vfs.stageAndCommit(
          [{ kind: "write", path: params.path, content: finalContent }, ...(appliedHeal?.companions ?? [])],
          undefined,
          { source: "write" },
        );
        if (res.tag === "Err") {
          if (appliedHeal?.companions?.length && res.error.kind === "PatchError") {
            return createWriteTool(cwd, vfs).execute(_toolCallId, params);
          }
          throw new Error(formatVfsTransactionError(res.error));
        }
        if (appliedHeal !== null) {
          onAutoHealApplied?.(appliedHeal);
        }
        const byteLen = Buffer.byteLength(finalContent, "utf8");
        const suffix = appliedHeal !== null ? `\n${appliedHeal.formatted}` : "";
        return {
          content: [{ type: "text", text: `Successfully wrote ${byteLen} bytes to ${params.path}${suffix}` }],
          details: undefined,
        };
      }
      const fullPath = resolveToolPath(cwd, params.path);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, finalContent, "utf8");
      if (appliedHeal !== null) {
        onAutoHealApplied?.(appliedHeal);
      }
      const byteLen = Buffer.byteLength(finalContent, "utf8");
      const suffix = appliedHeal !== null ? `\n${appliedHeal.formatted}` : "";
      return {
        content: [{ type: "text", text: `Successfully wrote ${byteLen} bytes to ${params.path}${suffix}` }],
        details: undefined,
      };
    },
  };
}

export function createEditTool(
  cwd: string,
  vfs?: TransactionVfs,
  consumePendingAutoHeal?: ConsumePendingAutoHealFn,
  onAutoHealApplied?: OnAutoHealAppliedFn,
): AgentTool<typeof editSchema, undefined> {
  return {
    name: "edit",
    label: "edit",
    description:
      "Replace an exact unique text block in an existing file. Include enough surrounding context so oldText matches once.",
    parameters: editSchema,
    prepareArguments: (args: unknown): EditToolParams => prepareBuiltInArgs<EditToolParams>("edit", args),
    async execute(
      _toolCallId: string,
      params: EditToolParams,
    ): Promise<AgentToolResult<undefined>> {
      if (accessesPrivateFiles(cwd, "edit", params)) throw new Error(PRIVATE_PATH_NOTICE);
      if (params.oldText === params.newText) {
        throw new Error(formatNoopEditError());
      }
      const fullPath = resolveToolPath(cwd, params.path);
      const pendingHeal = consumePendingAutoHeal?.(params.path) ?? null;
      let appliedHeal: PreparedHeal | null = null;
      let editLineSuffix = "";

      if (pendingHeal !== null && existsSync(fullPath)) {
        try {
          const currentText = readFileSync(fullPath, "utf8");
          const firstIdx = currentText.indexOf(params.oldText);
          if (firstIdx >= 0 && currentText.indexOf(params.oldText, firstIdx + 1) === -1) {
            const rawProposed =
              currentText.slice(0, firstIdx) +
              params.newText +
              currentText.slice(firstIdx + params.oldText.length);
            if (rawProposed === pendingHeal.expectedRawContent) {
              appliedHeal = pendingHeal;
              editLineSuffix = ` at line ${currentText.slice(0, firstIdx).split(/\r?\n/).length}`;
            }
          }
        } catch {
          appliedHeal = null;
        }
      }

      if (appliedHeal?.needsInput) return {content:[{type:"text",text:appliedHeal.formatted}],details:undefined};
      if (vfs !== undefined) {
        const res =
          appliedHeal !== null
            ? vfs.stageAndCommit(
                [{ kind: "write", path: params.path, content: appliedHeal.healedContent }, ...(appliedHeal.companions ?? [])],
                undefined,
                { source: "edit" },
              )
            : vfs.stageAndCommit(
                [
                  {
                    kind: "patch",
                    path: params.path,
                    oldText: params.oldText,
                    newText: params.newText,
                  },
                ],
                undefined,
                { source: "edit" },
              );
        if (res.tag === "Err") {
          if (appliedHeal?.companions?.length && res.error.kind === "PatchError") {
            return createEditTool(cwd, vfs).execute(_toolCallId, params);
          }
          throw new Error(formatVfsTransactionError(res.error));
        }
        if (appliedHeal !== null) {
          onAutoHealApplied?.(appliedHeal);
          return {
            content: [
              {
                type: "text",
                text: `Successfully edited ${params.path}${editLineSuffix}.\n${appliedHeal.formatted}`,
              },
            ],
            details: undefined,
          };
        }
        const beforeText = res.value.changes[0]?.beforeText ?? null;
        const firstIdx = beforeText !== null ? beforeText.indexOf(params.oldText) : -1;
        const lineSuffix =
          beforeText !== null && firstIdx >= 0
            ? ` at line ${beforeText.slice(0, firstIdx).split(/\r?\n/).length}`
            : "";
        return {
          content: [{ type: "text", text: `Successfully edited ${params.path}${lineSuffix}.` }],
          details: undefined,
        };
      }
      if (appliedHeal !== null) {
        writeFileSync(fullPath, appliedHeal.healedContent, "utf8");
        onAutoHealApplied?.(appliedHeal);
        return {
          content: [
            {
              type: "text",
              text: `Successfully edited ${params.path}${editLineSuffix}.\n${appliedHeal.formatted}`,
            },
          ],
          details: undefined,
        };
      }
      if (!existsSync(fullPath)) {
        throw new Error(`File not found: ${params.path}`);
      }
      if (params.oldText.length === 0) {
        throw new Error("oldText must be non-empty.");
      }
      const content = readFileSync(fullPath, "utf8");
      const firstIdx = content.indexOf(params.oldText);
      if (firstIdx < 0) {
        throw new Error(`oldText not found in ${params.path}.`);
      }
      const secondIdx = content.indexOf(params.oldText, firstIdx + 1);
      if (secondIdx >= 0) {
        throw new Error(
          `oldText matched multiple locations in ${params.path}; include more surrounding context to make it unique.`,
        );
      }

      const updated =
        content.slice(0, firstIdx) + params.newText + content.slice(firstIdx + params.oldText.length);
      writeFileSync(fullPath, updated, "utf8");
      const lineNum = content.slice(0, firstIdx).split(/\r?\n/).length;
      return {
        content: [{ type: "text", text: `Successfully edited ${params.path} at line ${lineNum}.` }],
        details: undefined,
      };
    },
  };
}

function resolveShellExecutable(): string {
  if (existsSync("/bin/bash")) return "/bin/bash";
  if (existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "/bin/sh";
}

const HEAVY_SHELL_RUNNER_RE =
  /\b(?:jest|vitest|mocha|pytest|cargo\s+test|go\s+test|webpack|eslint|tsc|tsgo)\b|\b(?:yarn|npm|pnpm|bun)\b[^\n|;&]*\btest\b/i;

export function isHeavyShellRunnerCommand(command: string): boolean {
  return HEAVY_SHELL_RUNNER_RE.test(command);
}

export function createBashTool(
  cwd: string,
  virtualBash?: VirtualBashInterceptor,
  onBeforeHeavyShell?: (command: string) => void,
): AgentTool<typeof bashSchema, undefined> {
  return {
    name: "bash",
    label: "bash",
    description:
      "Execute a shell command in the workspace directory and return combined stdout and stderr.",
    parameters: bashSchema,
    prepareArguments: (args: unknown): BashToolParams => prepareBuiltInArgs<BashToolParams>("bash", args),
    async execute(
      _toolCallId: string,
      params: BashToolParams,
      signal?: AbortSignal,
    ): Promise<AgentToolResult<undefined>> {
      if (accessesPrivateFiles(cwd, "bash", params)) throw new Error(PRIVATE_PATH_NOTICE);
      let effectiveCommand = params.command;
      if (virtualBash !== undefined) {
        const intercepted = await virtualBash(params.command);
        if (intercepted !== null) {
          return {
            content: [{ type: "text", text: visibleText(intercepted.output) || "(no output)" }],
            details: undefined,
          };
        }
        const tsgoRewrite = rewriteBashCommandWithTsgo(params.command, { workspaceRoot: cwd });
        if (tsgoRewrite.rewritten) {
          effectiveCommand = tsgoRewrite.command;
        }
      }
      if (onBeforeHeavyShell !== undefined && isHeavyShellRunnerCommand(effectiveCommand)) {
        onBeforeHeavyShell(effectiveCommand);
      }
      const timeoutSec =
        params.timeout !== undefined && Number.isFinite(params.timeout) && params.timeout > 0
          ? params.timeout
          : DEFAULT_BASH_TIMEOUT_SEC;
      const shellBin = resolveShellExecutable();

      return await new Promise<AgentToolResult<undefined>>((resolvePromise, rejectPromise) => {
        const [program, args] = sourceProcess(cwd, shellBin, ["-c", effectiveCommand]);
        const child = spawn(program, args, {
          cwd,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });

        const chunks: Buffer[] = [];
        let timedOut = false;
        let aborted = false;

        const onData = (chunk: Buffer): void => {
          chunks.push(chunk);
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);

        const killGroup = (sig: NodeJS.Signals): void => {
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {
              // fallback
            }
          }
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        };

        const killChild = (): void => {
          killGroup("SIGTERM");
          setTimeout(() => {
            killGroup("SIGKILL");
          }, 1000).unref();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, Math.round(timeoutSec * 1000));

        const onAbort = (): void => {
          aborted = true;
          killChild();
        };
        if (signal !== undefined) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        const cleanup = (): void => {
          clearTimeout(timer);
          if (signal !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        child.on("error", (err) => {
          cleanup();
          rejectPromise(err);
        });

        child.on("close", (code) => {
          cleanup();
          const rawOutput = visibleText(Buffer.concat(chunks).toString("utf8"));
          const { text } = truncateTailBytes(rawOutput, MAX_BASH_OUTPUT_BYTES);
          const trimmed = text.trimEnd();

          if (aborted) {
            rejectPromise(new Error(trimmed ? `${trimmed}\n\nCommand aborted` : "Command aborted"));
            return;
          }
          if (timedOut) {
            rejectPromise(
              new Error(
                trimmed
                  ? `${trimmed}\n\nCommand timed out after ${timeoutSec} seconds`
                  : `Command timed out after ${timeoutSec} seconds`,
              ),
            );
            return;
          }
          if (code !== 0 && code !== null) {
            rejectPromise(
              new Error(
                trimmed
                  ? `${trimmed}\n\nCommand exited with code ${code}`
                  : `Command exited with code ${code}`,
              ),
            );
            return;
          }
          resolvePromise({
            content: [{ type: "text", text: trimmed.length > 0 ? trimmed : "(no output)" }],
            details: undefined,
          });
        });
      });
    },
  };
}

export function createReplTool(cwd: string): AgentTool<typeof replSchema, undefined> {
  return {
    name: "repl",
    label: "repl",
    description:
      "Run a fast in-memory TypeScript/JavaScript validator micro-program in the workspace (writes zero files to disk, leaves git clean). Ideal for testing hypotheses, functions, reducers, regexes, or small assertions without running heavy test suites.",
    parameters: replSchema,
    prepareArguments: (args: unknown): ReplToolParams => prepareBuiltInArgs<ReplToolParams>("repl", args),
    async execute(
      _toolCallId: string,
      params: ReplToolParams,
      signal?: AbortSignal,
    ): Promise<AgentToolResult<undefined>> {
      if (accessesPrivateFiles(cwd, "repl", params)) throw new Error(PRIVATE_PATH_NOTICE);
      const timeoutSec =
        params.timeout !== undefined && Number.isFinite(params.timeout) && params.timeout > 0
          ? Math.min(params.timeout, 30)
          : 15;

      return await new Promise<AgentToolResult<undefined>>((resolvePromise, rejectPromise) => {
        const [program, args] = sourceProcess(cwd, process.execPath, ["-e", params.code]);
        const child = spawn(program, args, {
          cwd,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });

        const chunks: Buffer[] = [];
        let timedOut = false;

        const onData = (chunk: Buffer): void => {
          chunks.push(chunk);
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);

        const killChild = (): void => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, Math.round(timeoutSec * 1000));

        const onAbort = (): void => {
          killChild();
        };
        if (signal !== undefined) {
          if (signal.aborted) {
            killChild();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        child.on("error", (err) => {
          clearTimeout(timer);
          if (signal !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
          rejectPromise(err);
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          if (signal !== undefined) {
            signal.removeEventListener("abort", onAbort);
          }
          const combined = visibleText(Buffer.concat(chunks).toString("utf8"));
          const { text } = truncateTailBytes(combined, MAX_BASH_OUTPUT_BYTES);
          const trimmed = text.trimEnd();
          if (timedOut) {
            rejectPromise(
              new Error(
                trimmed
                  ? `${trimmed}\n\nREPL timed out after ${timeoutSec} seconds`
                  : `REPL timed out after ${timeoutSec} seconds`,
              ),
            );
            return;
          }
          if (code !== 0 && code !== null) {
            rejectPromise(
              new Error(
                trimmed
                  ? `${trimmed}\n\nREPL exited with code ${code}`
                  : `REPL exited with code ${code}`,
              ),
            );
            return;
          }
          resolvePromise({
            content: [{ type: "text", text: trimmed.length > 0 ? trimmed : "(ok, no output)" }],
            details: undefined,
          });
        });
      });
    },
  };
}

export interface CodingToolsOptions {
  readonly enableRepl?: boolean;
  readonly enableVirtualReadOutline?: boolean;
  readonly vfs?: TransactionVfs;
  readonly virtualBash?: VirtualBashInterceptor;
  readonly onBeforeHeavyShell?: (command: string) => void;
  readonly consumePendingAutoHeal?: ConsumePendingAutoHealFn;
  readonly onAutoHealApplied?: OnAutoHealAppliedFn;
}

export type CodingAgentTool =
  | AgentTool<typeof readSchema, undefined>
  | AgentTool<typeof bashSchema, undefined>
  | AgentTool<typeof editSchema, undefined>
  | AgentTool<typeof writeSchema, undefined>
  | AgentTool<typeof replSchema, undefined>;

export function createStandaloneCodingTools(
  cwd: string,
  options?: CodingToolsOptions,
): CodingAgentTool[] {
  const base: CodingAgentTool[] = [
    createReadTool(cwd, {
      ...(options?.enableVirtualReadOutline !== undefined
        ? { enableVirtualOutline: options.enableVirtualReadOutline }
        : {}),
    }),
    createBashTool(cwd, options?.virtualBash, options?.onBeforeHeavyShell),
    createEditTool(cwd, options?.vfs, options?.consumePendingAutoHeal, options?.onAutoHealApplied),
    createWriteTool(cwd, options?.vfs, options?.consumePendingAutoHeal, options?.onAutoHealApplied),
  ];
  if (options?.enableRepl === true) {
    base.push(createReplTool(cwd));
  }
  return base;
}
