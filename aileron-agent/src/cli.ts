// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { accessesPrivateFiles, PRIVATE_PATH_NOTICE, visibleContext } from "./workspace-visibility.ts";
import { WingboxMemoryGraph } from "../../aileron-ide/src/wingbox-memory.ts";
import { closeSync, existsSync, readFileSync, writeSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type AgentEvent,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
} from "@mariozechner/pi-agent-core";
import {
  getModel,
  registerBuiltInApiProviders,
  streamSimple,
  type AssistantMessage,
  type ImageContent,
  type Model,
  type TextContent,
} from "@mariozechner/pi-ai";
import { readIdeEnv } from "../../aileron-ide/src/env.ts";
import { createInlineCompletion } from "../../aileron-ide/src/inline-completion.ts";
import { previewTurn } from "./turn-preview.ts";
import { describeContract, reconcileContractEdit } from "./contract-sync.ts";
import { createQuickChecks } from "./quickjs-checks.ts";
import { DRAFT_NEEDS_INPUT } from "../../aileron-ide/src/vfs-auto-heal.ts";
import { EDIT_WRITE_BLOCK_PREFIX, evaluatePreEditWriteInWorkspace, parseArchConfigYaml, resolveBehavioralGateMode } from "../../aileron-ide/src/pre-tool-gate.ts";
import { isVirtualReadOutlineEnabled } from "../../aileron-ide/src/quick-outline.ts";
import { createOssNormalizedStreamFn } from "./oss-tool-normalizer.ts";
import {
  createAdjustableDeadlineController,
  createMinIntervalStreamFn,
  createResilientStreamFn,
  resolveStreamChunkIdleTimeoutMs,
  resolveStreamTtftTimeoutMs,
} from "./stream-resilience.ts";
import {
  createStandaloneCodingTools,
  type CodingAgentTool,
  type ConsumePendingAutoHealFn,
  type OnAutoHealAppliedFn,
} from "./tools.ts";
import {
  createIdeCommandTools,
  isVfsAutoMaterializeEnabled,
  tryAutoMaterializeAfterEdit,
  type IdeCommandAgentTool,
  type IdeCommandsContext,
} from "./ide-commands.ts";
import {
  createPreemptiveReadNavTracker,
  createVirtualBashInterceptor,
  type VirtualBashInterceptor,
} from "./virtual-tools.ts";
import { LspBackendManager } from "../../aileron-ide/src/lsp-backend.ts";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";
import {
  DEFAULT_MAX_ERROR_NUDGES,
  DEFAULT_MAX_WARNING_NUDGES,
  type PreStopNudgeSeverity,
} from "../../aileron-ide/src/session-history-index.ts";
import { hasPositiveTestPassEvidence } from "../../aileron-ide/src/wingbox-inspect.ts";
import {
  TransactionVfsFileSystemProvider,
  createBooleanComplexityValidator,
  createTransactionVfs,
  createTsSyntaxValidator,
  createWingboxArchValidator,
  type BashTransaction,
  type ProposedFileChange,
  type TransactionVfs,
  type TransactionSource,
  type VfsValidator,
} from "./vfs/index.ts";
import {
  ALL_IDE_MODULES,
  EMPTY_HINT_RESULT,
  IdeBus,
  parseModulesFlag,
  type IdeHintResult,
  type IdeModule,
} from "./ide-bus.ts";
import {
  buildPreBlockKey,
  clearReadHistoryForPaths,
  createLoopGuardState,
  evaluateLoopGuard,
  formatCoalescedReadResult,
  recordBlockedAttempt,
  recordLoopGuardMutation,
  resetVerificationCallsForNudge,
} from "./loop-guard.ts";
import {
  buildCanonicalRepoPrefix,
  checkAndUpdateReadCache,
  compactVerboseBashOutput,
  countWorkspaceSourceFiles,
  createFileReadCache,
  invalidateReadCacheForPath,
  markBlockedWriteForPath,
} from "./context-cache.ts";
import {
  formatDeltaCheckpointTelemetry,
  formatDeltaStopReadinessTelemetry,
  initializeDeltaSessionForCli,
  type DeltaCliMode,
} from "./delta-cli.ts";

export type ProviderKind = "nebius" | "openai" | "nim";
type ArchAdmission = "warn" | "enforce";
export interface ArchAdmissionEvent {
  readonly mode: ArchAdmission;
  readonly source: TransactionSource;
  readonly diagnostic: string;
}

export interface CliOptions {
  readonly cwd: string;
  readonly model: string;
  readonly provider: ProviderKind;
  readonly baseUrl?: string;
  readonly modules: ReadonlySet<IdeModule>;
  readonly archAdmission?: ArchAdmission;
  readonly autofix?: boolean;
  readonly respect_gitignore?: boolean;
  readonly promptFile?: string;
  readonly promptText?: string;
  readonly timeoutSec: number;
  readonly maxTurns: number;
  readonly contextCache: boolean;
  readonly deltaSpecPath?: string;
  readonly deltaAuto: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

export interface AgentRunMetrics {
  readonly toolCalls: number;
  readonly editCalls: number;
  readonly shellCalls: number;
  readonly pushHints: number;
  readonly tsHints: number;
  readonly impactHints: number;
  readonly archHints: number;
  readonly shellHints: number;
  readonly mapHints: number;
  readonly inspectHints: number;
  readonly preBlockedCalls: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheHitRatePct: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly compactedBashCalls: number;
  readonly compactedBytesSaved: number;
  readonly dedupedReads: number;
  readonly readCacheBytesSaved: number;
  readonly wallSec: number;
  readonly backoffWaitMs: number;
  readonly backoffWaitSec: number;
  readonly backoffRetryCount: number;
  readonly turns: number;
  readonly stopReason: string;
  readonly deltaMode: DeltaCliMode;
  readonly deltaAllowedFiles: number;
  readonly deltaReqCount: number;
  readonly deltaCheckpoints: number;
  readonly deltaPreStopNudges: number;
  readonly deltaInitialPotential: number | null;
  readonly deltaFinalPotential: number | null;
  readonly deltaFinalTrend: string | null;
  readonly deltaConverged: boolean | null;
}

const DEFAULT_MODEL = "zai-org/GLM-5.3-Flash";
const DEFAULT_PROVIDER: ProviderKind = "nebius";
const DEFAULT_NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_NIM_BASE_URL = "https://integrate.api.nvidia.com/v1";
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_MAX_TURNS = 500;

export const CLI_USAGE = `Usage: aileron-agent [options] [prompt]

Options:
  --cwd <dir>            Working directory (default: current directory)
  --model <id>           Model ID (default: ${DEFAULT_MODEL})
  --provider <name>      Provider: nebius | openai | nim (default: ${DEFAULT_PROVIDER})
  --base-url <url>       Optional OpenAI-compatible base URL override
  --modules <csv>        IDE modules: none | all | subset of ts,shell,impact,arch,inspect,refactor (default: all)
  --arch-admission <mode> Add a transaction check: warn or enforce (requires shell without arch/refactor)
  --autofix <true|false> Complete verified edits before admission (default false)
                          With --arch-admission warn, preview streaming edits and infer contracts.
                          With impact enabled, include the Wingbox task map (AILERON_IDE_INITIAL_MAP=0 to skip).
                          Use ___ for delegated TypeScript expressions, types and return bodies.
  --respect_gitignore <true|false> Exclude ignored paths from autofix (default true)
  --prompt-file <path>   Read task prompt from file
  --timeout <sec>        Hard wall-clock timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})
  --max-turns <n>        Maximum agent turns (default: ${DEFAULT_MAX_TURNS})
  --context-cache        Force-enable context compaction, read dedup, and canonical repo prefix
  --no-context-cache     Disable context cache optimizations
  --delta-spec <path>    Load explicit BehaviorIR BehavioralDeltaSpec JSON for DeltaSession tracking
  --delta-auto           Auto-derive BehavioralDeltaSpec on turn 0 via Wingbox BehaviorIR + initialTaskMap
  --json                 Emit JSONL events and final metrics event to stdout
  -h, --help             Show this help message
`;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveNumber(raw: string, flagName: string): Result<string, number> {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return Err(`Invalid value for ${flagName}: "${raw}". Expected a positive number.`);
  }
  return Ok(n);
}

export function parseCliArgs(argv: readonly string[]): Result<string, CliOptions> {
  let cwd = process.cwd();
  let model = DEFAULT_MODEL;
  let provider: ProviderKind = DEFAULT_PROVIDER;
  let baseUrl: string | undefined;
  let modules: ReadonlySet<IdeModule> = new Set<IdeModule>(ALL_IDE_MODULES);
  let archAdmission: ArchAdmission | undefined;
  let autofix = false;
  let respectGitignore = true;
  let promptFile: string | undefined;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let maxTurns = DEFAULT_MAX_TURNS;
  let contextCacheOverride: boolean | undefined;
  let deltaSpecPath: string | undefined;
  let deltaAuto = false;
  let json = false;
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--context-cache") {
      contextCacheOverride = true;
      continue;
    }
    if (arg === "--no-context-cache") {
      contextCacheOverride = false;
      continue;
    }
    if (arg === "--delta-auto") {
      deltaAuto = true;
      continue;
    }

    const nextValue = (flag: string): Result<string, string> => {
      const val = argv[i + 1];
      if (val === undefined) {
        return Err(`Missing value for ${flag}`);
      }
      i += 1;
      return Ok(val);
    };

    if (arg === "--cwd") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      cwd = resolve(res.value);
      continue;
    }
    if (arg === "--model") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      model = res.value.trim();
      continue;
    }
    if (arg === "--provider") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      const p = res.value.trim().toLowerCase();
      if (p !== "nebius" && p !== "openai" && p !== "nim") {
        return Err(`Unknown provider "${res.value}". Expected "nebius", "openai", or "nim".`);
      }
      provider = p;
      continue;
    }
    if (arg === "--base-url") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      baseUrl = res.value.trim();
      continue;
    }
    if (arg === "--modules" || arg === "--ide-modules") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      const parsed = parseModulesFlag(res.value);
      if (parsed.tag === "Err") return parsed;
      modules = parsed.value;
      continue;
    }
    if (arg === "--respect_gitignore" || arg === "--autofix") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      if (res.value !== "true" && res.value !== "false") {
        return Err(`Expected true or false for ${arg}.`);
      }
      if (arg === "--autofix") autofix = res.value === "true";
      else respectGitignore = res.value === "true";
      continue;
    }
    if (arg === "--arch-admission") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      if (res.value !== "warn" && res.value !== "enforce") {
        return Err("Expected warn or enforce for --arch-admission.");
      }
      archAdmission = res.value;
      continue;
    }
    if (arg === "--prompt-file") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      promptFile = resolve(res.value);
      continue;
    }
    if (arg === "--timeout") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      const num = parsePositiveNumber(res.value, arg);
      if (num.tag === "Err") return num;
      timeoutSec = num.value;
      continue;
    }
    if (arg === "--max-turns") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      const num = parsePositiveNumber(res.value, arg);
      if (num.tag === "Err") return num;
      maxTurns = Math.floor(num.value);
      continue;
    }
    if (arg === "--delta-spec") {
      const res = nextValue(arg);
      if (res.tag === "Err") return res;
      deltaSpecPath = resolve(res.value);
      continue;
    }
    if (arg.startsWith("-")) {
      return Err(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (deltaSpecPath !== undefined && deltaAuto) {
    return Err("--delta-spec and --delta-auto are mutually exclusive.");
  }
  if (archAdmission && (!modules.has("shell") || modules.has("arch") || modules.has("refactor"))) {
    return Err("--arch-admission requires shell and cannot override arch or refactor gates.");
  }
  if (autofix && (!modules.has("ts") || (!modules.has("arch") && archAdmission === undefined))) {
    return Err("--autofix true requires ts with arch or --arch-admission warn or enforce.");
  }
  const promptText = positional.length > 0 ? positional.join(" ").trim() : undefined;
  return Ok({
    cwd,
    model,
    provider,
    ...(baseUrl !== undefined && baseUrl.length > 0 ? { baseUrl } : {}),
    modules,
    ...(archAdmission ? { archAdmission } : {}),
    autofix,
    respect_gitignore: respectGitignore,
    ...(promptFile !== undefined ? { promptFile } : {}),
    ...(promptText !== undefined && promptText.length > 0 ? { promptText } : {}),
    timeoutSec,
    maxTurns,
    contextCache: contextCacheOverride ?? modules.size > 0,
    ...(deltaSpecPath !== undefined ? { deltaSpecPath } : {}),
    deltaAuto,
    json,
    help,
  });
}

export function resolveApiKey(provider: ProviderKind): Result<string, string> {
  if (provider === "nebius") {
    const key = process.env["NEBIUS_API_KEY"]?.trim() || process.env["OPENAI_API_KEY"]?.trim();
    if (!key) {
      return Err("Missing API key: set NEBIUS_API_KEY or OPENAI_API_KEY.");
    }
    return Ok(key);
  }
  if (provider === "nim") {
    const key = process.env["NVIDIA_API_KEY"]?.trim() || process.env["OPENAI_API_KEY"]?.trim();
    if (!key) {
      return Err("Missing API key: set NVIDIA_API_KEY or OPENAI_API_KEY.");
    }
    return Ok(key);
  }
  const key = process.env["OPENAI_API_KEY"]?.trim();
  if (!key) {
    return Err("Missing API key: set OPENAI_API_KEY.");
  }
  return Ok(key);
}

export function buildModelConfig(options: CliOptions): Model<"openai-completions"> {
  if (options.provider === "openai" && options.baseUrl === undefined) {
    const known = getModel("openai", options.model as never);
    if (known !== undefined && known.api === "openai-completions") {
      return known as Model<"openai-completions">;
    }
  }

  const baseUrl =
    options.baseUrl ??
    (options.provider === "nebius"
      ? process.env["NEBIUS_BASE_URL"]?.trim() || DEFAULT_NEBIUS_BASE_URL
      : options.provider === "nim"
        ? process.env["NVIDIA_BASE_URL"]?.trim() || DEFAULT_NIM_BASE_URL
        : process.env["OPENAI_BASE_URL"]?.trim() || DEFAULT_OPENAI_BASE_URL);

  return {
    id: options.model,
    name: options.model,
    api: "openai-completions",
    provider: options.provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: 131_072,
    maxTokens: 16_384,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: options.provider === "openai",
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
    },
  };
}

export function parseBashExitCode(outputText: string, isError: boolean): number {
  if (!isError) return 0;
  const codeMatch = /Command exited with code (\d+)/.exec(outputText);
  if (codeMatch?.[1] !== undefined) {
    return Number(codeMatch[1]);
  }
  if (/Command timed out after \d+ seconds/.test(outputText)) {
    return 124;
  }
  return 1;
}

function extractTextFromContent(content: readonly (TextContent | ImageContent)[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function extractAssistantText(msg: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export function buildSystemPrompt(
  cwd: string,
  hasRepl: boolean,
  hasRefactor = false,
): string {
  const toolSentence = hasRefactor
    ? hasRepl
      ? "Use the available tools (read, edit, write, bash, repl, ide_navigate, ide_refactor) to inspect the repository, navigate symbols/usages/completions, perform atomic multi-file refactors, implement the required changes, and verify them with tests."
      : "Use the available tools (read, edit, write, bash, ide_navigate, ide_refactor) to inspect the repository, navigate symbols/usages/completions, perform atomic multi-file refactors, implement the required changes, and verify them with tests."
    : hasRepl
      ? "Use the available tools (read, edit, write, bash, repl) to inspect the repository, verify logic quickly with in-memory repl micro-program validators (no scratch files), implement the required changes, and verify them with tests."
      : "Use the available tools (read, edit, write, bash) to inspect the repository, implement the required changes, and verify them with tests.";
  return [
    `You are a coding agent working in ${cwd}.`,
    toolSentence,
    "Make minimal, accurate edits. After editing, inspect any diagnostics or hints returned by the tools and fix issues immediately.",
    "When finished, summarize the changes you made and the verification results.",
  ].join("\n");
}

function resolvePrompt(options: CliOptions): Result<string, string> {
  if (options.promptFile !== undefined) {
    if (!existsSync(options.promptFile)) {
      return Err(`Prompt file not found: ${options.promptFile}`);
    }
    try {
      const content = readFileSync(options.promptFile, "utf8").trim();
      if (content.length === 0) {
        return Err(`Prompt file is empty: ${options.promptFile}`);
      }
      return Ok(content);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Err(`Failed reading prompt file ${options.promptFile}: ${msg}`);
    }
  }
  if (options.promptText !== undefined && options.promptText.length > 0) {
    return Ok(options.promptText);
  }
  return Err("No prompt provided. Pass --prompt-file <path> or a positional prompt string.");
}

function emitJsonLine(payload: Readonly<Record<string, unknown>>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function createBackoffSideChannelWriter(
  rawFd: string | undefined = process.env["AILERON_BACKOFF_FD"],
): (payload: Readonly<Record<string, unknown>>) => void {
  if (rawFd === undefined) {
    return () => {};
  }
  const trimmed = rawFd.trim();
  if (!/^\d+$/.test(trimmed)) {
    return () => {};
  }
  const fd = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(fd) || fd < 3) {
    return () => {};
  }
  return (payload: Readonly<Record<string, unknown>>): void => {
    try {
      writeSync(fd, `${JSON.stringify(payload)}\n`);
    } catch {
      // Side-channel is best-effort; never interrupt agent execution if closed.
    }
  };
}

export type PreStopAction =
  | { readonly tag: "Done" }
  | {
      readonly tag: "OpenProblemsNudge";
      readonly panel: string;
      readonly problemFiles: readonly string[];
      readonly severity: PreStopNudgeSeverity;
    }
  | { readonly tag: "ZeroEditAfterPreBlockNudge"; readonly prompt: string }
  | { readonly tag: "EmptyStopContinue"; readonly prompt: string };

export interface PreStopContext {
  readonly stopReason: string;
  readonly hitTimeout: boolean;
  readonly hitMaxTurns: boolean;
  readonly hitLoopGuard: boolean;
  readonly ideModulesEnabled: boolean;
  readonly preStopProblemNudges: number;
  readonly maxPreStopProblemNudges: number;
  readonly preStopWarningNudges?: number;
  readonly maxPreStopWarningNudges?: number;
  readonly preStopErrorNudges?: number;
  readonly maxPreStopErrorNudges?: number;
  readonly openProblemsSeverity?: PreStopNudgeSeverity;
  readonly zeroEditPreBlockNudges: number;
  readonly maxZeroEditPreBlockNudges: number;
  readonly emptyStopRetries: number;
  readonly maxEmptyStopRetries: number;
  readonly preBlockedCalls: number;
  readonly hasCommittedChanges: boolean;
  readonly lastTurnText: string;
  readonly lastTurnToolCalls: number;
  readonly openProblemsPanel: string | null;
  readonly openProblemFiles: readonly string[];
}

export function normalizeEditTargetRelPath(
  cwd: string,
  toolName: string,
  args: unknown,
): string | null {
  if (toolName !== "edit" && toolName !== "write") {
    return null;
  }
  if (!isRecord(args) || typeof args["path"] !== "string" || args["path"].trim().length === 0) {
    return null;
  }
  return relative(cwd, resolve(cwd, args["path"])).replaceAll("\\", "/");
}

export function buildSameTurnFollowUpBlockReason(relPath: string): string {
  return `Skipped follow-up edit to ${relPath} in this turn because an earlier edit to ${relPath} was pre-blocked; revise the edit plan first.`;
}

export function decidePreStopAction(ctx: PreStopContext): PreStopAction {
  if (ctx.stopReason !== "stop" || ctx.hitTimeout || ctx.hitMaxTurns || ctx.hitLoopGuard) {
    return { tag: "Done" };
  }
  if (ctx.ideModulesEnabled && ctx.openProblemsPanel !== null) {
    const severity: PreStopNudgeSeverity = ctx.openProblemsSeverity ?? "error";
    const usesSplitBudgets =
      ctx.preStopWarningNudges !== undefined ||
      ctx.preStopErrorNudges !== undefined ||
      ctx.maxPreStopWarningNudges !== undefined ||
      ctx.maxPreStopErrorNudges !== undefined;
    const withinBudget = usesSplitBudgets
      ? severity === "error"
        ? (ctx.preStopErrorNudges ?? 0) <
          (ctx.maxPreStopErrorNudges ?? DEFAULT_MAX_ERROR_NUDGES)
        : (ctx.preStopWarningNudges ?? 0) <
          (ctx.maxPreStopWarningNudges ?? DEFAULT_MAX_WARNING_NUDGES)
      : ctx.preStopProblemNudges < ctx.maxPreStopProblemNudges;
    if (withinBudget) {
      return {
        tag: "OpenProblemsNudge",
        panel: ctx.openProblemsPanel,
        problemFiles: ctx.openProblemFiles,
        severity,
      };
    }
  }
  if (
    ctx.ideModulesEnabled &&
    ctx.zeroEditPreBlockNudges < ctx.maxZeroEditPreBlockNudges &&
    ctx.preBlockedCalls > 0 &&
    !ctx.hasCommittedChanges
  ) {
    return {
      tag: "ZeroEditAfterPreBlockNudge",
      prompt:
        "BLOCKED (FILE NOT MODIFIED): Your earlier edit attempt(s) were pre-blocked and 0 files have been modified on disk. Do NOT report the task as complete yet. Implement a compliant solution that satisfies the architecture rules, run the relevant tests to verify it passes, and then summarize your changes.",
    };
  }
  if (
    ctx.emptyStopRetries < ctx.maxEmptyStopRetries &&
    ctx.lastTurnText.trim().length === 0 &&
    ctx.lastTurnToolCalls === 0 &&
    (ctx.hasCommittedChanges || ctx.preBlockedCalls > 0)
  ) {
    return {
      tag: "EmptyStopContinue",
      prompt:
        "Your previous response stopped with empty output and no tool calls. Verify your changes by running the relevant tests, fix any remaining issues, and then provide a concise final summary.",
    };
  }
  return { tag: "Done" };
}

export function collectBashVfsEditHints(
  ideBus: IdeBus,
  changes: readonly ProposedFileChange[],
): IdeHintResult {
  const formattedLines: string[] = [];
  let tsCount = 0;
  let impactCount = 0;
  let archCount = 0;
  let inspectCount = 0;

  for (const change of changes) {
    if (change.kind === "deleted") {
      const delHint = ideBus.recordDeltaFileDeleted(change.path);
      if (delHint !== null && delHint.length > 0) {
        formattedLines.push(delHint);
        inspectCount += 1;
      }
      continue;
    }
    const res = ideBus.afterEdit(change.path, {
      isNewFile: change.kind === "added",
      ...(change.beforeText !== null ? { beforeContent: change.beforeText } : {}),
    });
    if (res.formatted.length > 0) {
      formattedLines.push(res.formatted);
    }
    tsCount += res.counts.ts;
    impactCount += res.counts.impact;
    archCount += res.counts.arch;
    inspectCount += res.counts.inspect;
  }

  const total = tsCount + impactCount + archCount + inspectCount;
  if (formattedLines.length === 0 && total === 0) {
    return EMPTY_HINT_RESULT;
  }

  return {
    formatted: formattedLines.join("\n"),
    counts: {
      total,
      ts: tsCount,
      impact: impactCount,
      arch: archCount,
      shell: 0,
      map: 0,
      inspect: inspectCount,
    },
  };
}

export function buildVfsForSession(
  cwd: string,
  modules: ReadonlySet<IdeModule>,
  admission?: {
    readonly mode: ArchAdmission;
    readonly report: (event: ArchAdmissionEvent) => void;
    readonly onCodeWarning?: (message: string) => void;
    readonly observe?: NonNullable<Parameters<typeof createWingboxArchValidator>[1]>;
  },
): TransactionVfs | undefined {
  if (modules.size === 0) {
    return undefined;
  }
  const validators: VfsValidator[] = [];
  // Only E turns code diagnostics into feedback. Policy and path checks stay mandatory.
  const warn = admission?.mode === "warn" ? admission.onCodeWarning : undefined;
  function codeCheck(check: VfsValidator): VfsValidator {
    if (!warn) return check;
    return tx => {
      const result = check(tx);
      if (result.tag === "Err") warn(result.error.summary.replaceAll(EDIT_WRITE_BLOCK_PREFIX, ""));
      return Ok(undefined);
    };
  }
  if (modules.has("ts") || modules.has("inspect") || modules.has("refactor")) {
    validators.push(codeCheck(createTsSyntaxValidator()));
  }
  if (modules.has("arch") || modules.has("refactor")) {
    validators.push(createWingboxArchValidator(cwd));
  }
  if (modules.has("inspect")) {
    validators.push(codeCheck(createBooleanComplexityValidator()));
  }
  // This check is additive. Existing architecture and safety gates run first.
  if (admission) {
    const policy = readFileSync(resolve(cwd, ".wingbox/config.yaml"), "utf8");
    const parsed = parseArchConfigYaml(policy);
    if (parsed.tag === "Err" || parsed.value.modules.length === 0) {
      throw new Error("Transaction admission requires a valid Wingbox module policy.");
    }
    const validate = createWingboxArchValidator(cwd, admission.observe);
    validators.push((tx) => {
      const result = validate(tx);
      if (result.tag === "Ok") return result;
      const diagnostic = result.error.summary.replaceAll(EDIT_WRITE_BLOCK_PREFIX, "");
      admission.report({ source: tx.source, mode: admission.mode, diagnostic });
      if (admission.mode === "warn") return Ok(undefined);
      return Err({ ...result.error, summary: `Rejected change. ${diagnostic}` });
    });
  }
  return createTransactionVfs(cwd, {
    seedMode: "auto",
    defaultValidators: validators,
  });
}

export type SessionAgentTool = CodingAgentTool | IdeCommandAgentTool | ReturnType<typeof createQuickChecks>["tool"];

export function buildSessionTools(params: {
  readonly cwd: string;
  readonly modules: ReadonlySet<IdeModule>;
  readonly enableRepl?: boolean;
  readonly vfs?: TransactionVfs;
  readonly ideCommandsContext?: IdeCommandsContext;
  readonly virtualBash?: VirtualBashInterceptor;
  readonly onBeforeHeavyShell?: (command: string) => void;
  readonly consumePendingAutoHeal?: ConsumePendingAutoHealFn;
  readonly onAutoHealApplied?: OnAutoHealAppliedFn;
}): SessionAgentTool[] {
  const baseTools: SessionAgentTool[] = createStandaloneCodingTools(params.cwd, {
    enableRepl: params.enableRepl ?? false,
    enableVirtualReadOutline: params.modules.size > 0 && isVirtualReadOutlineEnabled(),
    ...(params.vfs !== undefined ? { vfs: params.vfs } : {}),
    ...(params.virtualBash !== undefined ? { virtualBash: params.virtualBash } : {}),
    ...(params.onBeforeHeavyShell !== undefined
      ? { onBeforeHeavyShell: params.onBeforeHeavyShell }
      : {}),
    ...(params.consumePendingAutoHeal !== undefined
      ? { consumePendingAutoHeal: params.consumePendingAutoHeal }
      : {}),
    ...(params.onAutoHealApplied !== undefined
      ? { onAutoHealApplied: params.onAutoHealApplied }
      : {}),
  });
  if (params.modules.has("refactor") && params.ideCommandsContext !== undefined) {
    baseTools.push(...createIdeCommandTools(params.ideCommandsContext));
  }
  return baseTools;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.tag === "Err") {
    process.stderr.write(`Error: ${parsed.error}\n\n${CLI_USAGE}`);
    return 2;
  }
  const options = parsed.value;
  if (options.help) {
    process.stdout.write(CLI_USAGE);
    return 0;
  }

  const promptRes = resolvePrompt(options);
  if (promptRes.tag === "Err") {
    process.stderr.write(`Error: ${promptRes.error}\n\n${CLI_USAGE}`);
    return 2;
  }

  const keyRes = resolveApiKey(options.provider);
  if (keyRes.tag === "Err") {
    process.stderr.write(`Error: ${keyRes.error}\n`);
    return 2;
  }

  if (!existsSync(options.cwd)) {
    process.stderr.write(`Error: Working directory does not exist: ${options.cwd}\n`);
    return 2;
  }

  // Private index descriptors are inherited only by the agent. Close both before any tool starts.
  let releaseGraph: (() => void) | undefined;
  if (process.env["AILERON_IDE_INDEX_FDS"] === "4,5") {
    delete process.env["AILERON_IDE_INDEX_FDS"];
    try {
      const index = readFileSync(4, "utf8");
      const uses = readFileSync(5, "utf8");
      if (!index.includes("(paths")) throw new Error("Missing graph paths");
      releaseGraph = WingboxMemoryGraph.pinWorkspace(options.cwd, index, uses);
      if (options.json) emitJsonLine({ type: "private_index", loaded: true });
    } finally {
      closeSync(4);
      closeSync(5);
    }
  }

  registerBuiltInApiProviders();

  const apiKey = keyRes.value;
  const model = buildModelConfig(options);
  const hasRepl = false;
  const hasRefactor = options.modules.has("refactor");
  // Tools run sequentially. Drain the warning into this tool's result, including bash.
  const admissionWarnings: string[] = [];
  const advisory = options.archAdmission === "warn" && options.autofix === true;
  const previews = new Map<string, Extract<AssistantMessage["content"][number], {type:"toolCall"}>[]>();
  const codeWarnings: string[] = [];
  const vfs = buildVfsForSession(options.cwd, options.modules, options.archAdmission ? {
    mode: options.archAdmission,
    ...(advisory ? { onCodeWarning: (message: string) => codeWarnings.push(message) } : {}),
    observe: (event) => {
      if (options.json) emitJsonLine({ type: "arch_check", ...event });
    },
    report: (event) => {
      if (event.mode === "warn") admissionWarnings.push(event.diagnostic);
      if (options.json) emitJsonLine({ type: "arch_admission", ...event });
    },
  } : undefined);
  const fsProvider = vfs !== undefined ? new TransactionVfsFileSystemProvider(vfs) : undefined;
  const deltaMode: DeltaCliMode =
    options.deltaSpecPath !== undefined ? "spec" : options.deltaAuto ? "auto" : "off";
  let deltaAllowedFiles = 0;
  let deltaReqCount = 0;
  let deltaCheckpoints = 0;
  let deltaPreStopNudges = 0;
  let deltaInitialPotential: number | null = null;
  const ideBus = new IdeBus(options.cwd, options.modules, {
    ...(fsProvider !== undefined ? { fsProvider } : {}),
    onDeltaCheckpoint: (checkpoint) => {
      deltaCheckpoints += 1;
      if (options.json) {
        emitJsonLine(formatDeltaCheckpointTelemetry(checkpoint));
      }
    },
  });
  const lspManager = hasRefactor ? new LspBackendManager(options.cwd) : undefined;
  const startedAtMs = Date.now();
  const baseTimeoutMs = Math.round(options.timeoutSec * 1000);
  let backoffWaitMs = 0;
  let backoffRetryCount = 0;

  let toolCalls = 0;
  let editCalls = 0;
  let shellCalls = 0;
  let pushHints = 0;
  let tsHints = 0;
  let impactHints = 0;
  let archHints = 0;
  let shellHints = 0;
  let mapHints = 0;
  let inspectHints = 0;
  let preBlockedCalls = 0;
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let compactedBashCalls = 0;
  let compactedBytesSaved = 0;
  let readCacheState = createFileReadCache();
  let turns = 0;
  let stopReason = "stop";
  let lastAssistantText = "";
  let lastTurnText = "";
  let lastTurnToolCalls = 0;
  let hitTimeout = false;
  let hitMaxTurns = false;
  let hitLoopGuard = false;
  const workspaceSourceFileCount = countWorkspaceSourceFiles(options.cwd, 101);
  const ideCommandsContext: IdeCommandsContext | undefined =
    vfs !== undefined
      ? {
          workspaceRoot: options.cwd,
          ideBus,
          vfs,
          ...(lspManager !== undefined ? { lspManager } : {}),
          onFilesMutated: (changedRelPaths) => {
            loopGuardState = recordLoopGuardMutation(loopGuardState, changedRelPaths);
            if (options.contextCache) {
              for (const relPath of changedRelPaths) {
                readCacheState = invalidateReadCacheForPath(readCacheState, options.cwd, relPath);
              }
            }
          },
        }
      : undefined;
  const virtualToolsCtx =
    options.modules.size > 0
      ? {
          workspaceRoot: options.cwd,
          ideBus,
          onVirtualEvent: (ev: {
            readonly tool: "bash" | "read";
            readonly intent: string;
            readonly durationMs: number;
            readonly filesChecked?: number;
            readonly errorCount?: number;
            readonly matchCount?: number;
            readonly detail?: string;
          }) => {
            if (options.json) {
              emitJsonLine({
                type: "ide_virtual_tool",
                ...ev,
              });
            }
          },
        }
      : undefined;
  const virtualBash =
    virtualToolsCtx !== undefined ? createVirtualBashInterceptor(virtualToolsCtx) : undefined;
  const preemptiveReadNav =
    virtualToolsCtx !== undefined ? createPreemptiveReadNavTracker(virtualToolsCtx) : undefined;
  const onBeforeHeavyShell =
    options.modules.size > 0
      ? (command: string): void => {
          const statsBefore = ideBus.getTsEngineMemoryStats();
          const rssBeforeMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
          const released = ideBus.releaseTsEngines();
          if (released > 0) {
            if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
              Bun.gc(true);
            }
            const rssAfterMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
            if (options.json) {
              emitJsonLine({
                type: "ide_memory_relief",
                releasedTsEngines: released,
                rssBeforeMb,
                rssAfterMb,
                engines: statsBefore.map((s) => ({
                  fsScheme: s.fsScheme,
                  scoped: s.scopedWorkingSet,
                  allFiles: s.allProjectFileCount,
                  workingSet: s.workingSetCount,
                  cleanCacheKb: Math.round(s.cleanCache.bytes / 1024),
                  immutableCacheKb: Math.round(s.immutableCache.bytes / 1024),
                })),
                command: command.slice(0, 120),
              });
            }
          }
        }
      : undefined;
  const contractRules = advisory && existsSync(resolve(options.cwd, ".wingbox/config.yaml"))
    ? parseArchConfigYaml(readFileSync(resolve(options.cwd, ".wingbox/config.yaml"), "utf8"))
    : undefined;
  let lastContractWarning = "";
  let prepared: ReturnType<ConsumePendingAutoHealFn> = null;
  const completedFiles = new Map<string, Parameters<typeof reconcileContractEdit>[0]>();
  const tools = buildSessionTools({
    cwd: options.cwd,
    modules: options.modules,
    enableRepl: hasRepl,
    ...(vfs !== undefined ? { vfs } : {}),
    ...(ideCommandsContext !== undefined ? { ideCommandsContext } : {}),
    ...(virtualBash !== undefined ? { virtualBash } : {}),
    ...(onBeforeHeavyShell !== undefined ? { onBeforeHeavyShell } : {}),
    ...(options.modules.size > 0
      ? {
          consumePendingAutoHeal: (filePath: string) => {
            const plan = prepared;
            prepared = null;
            return plan && plan.absFile === resolve(options.cwd,filePath) ? plan : ideBus.consumePendingAutoHeal(filePath);
          },
          onAutoHealApplied: (plan) => {
            completedFiles.delete(plan.relPath);
            for (const patch of plan.companions ?? []) {
              if (patch.path.endsWith(".ts")) completedFiles.set(patch.path, patch);
              const abs = resolve(options.cwd, patch.path);
              ideBus.getTsEngineForFile(abs)?.syncFiles([abs]);
              if (options.contextCache) readCacheState = invalidateReadCacheForPath(readCacheState,options.cwd,patch.path);
              if (!bufferedTurnEdits.has(patch.path)) bufferedTurnEdits.set(patch.path, {
                path: patch.path, isNewFile: false, beforeContent: patch.oldText,
              });
            }
            if (options.json && plan.companions) emitJsonLine({
              type: "ide_contract", paths: plan.companions.map(p => p.path),
            });
            ideBus.getTsEngineForFile(plan.absFile)?.syncFiles([plan.absFile]);
            if (options.contextCache) {
              readCacheState = invalidateReadCacheForPath(
                readCacheState,
                options.cwd,
                plan.relPath,
              );
            }
            if (options.json) {
              emitJsonLine({
                type: "ide_vfs_auto_heal",
                path: plan.relPath,
                fixes: plan.fixes,
                formatted: plan.formatted,
              });
            }
          },
        }
      : {}),
  });
  const examples = advisory && fsProvider ? createQuickChecks(
    options.cwd, path => fsProvider.readFile(path), options.respect_gitignore ?? true,
    (phase, toolCallId, result) => {
      if (options.json) emitJsonLine({ type: "ide_examples", phase, toolCallId, ...result });
    },
  ) : undefined;
  if (examples) tools.push(examples.tool);
  const draftChecks = new Map<string, { id: string; code: string }>();
  let loopGuardState = createLoopGuardState(options.cwd, {
    workspaceSourceFileCount,
    knownTools: tools.map((t) => t.name),
  });
  let pendingLoopGuardWarning: string | null = null;
  const pendingCoalescedReadById = new Map<string, string>();
  const pendingSoftWarnById = new Map<string, string>();
  const pendingBashTxById = new Map<string, BashTransaction>();
  const newlyCreatedToolCallIds = new Set<string>();
  const preEditContentByToolCallId = new Map<string, string>();
  const preBlockedPathsThisTurn = new Set<string>();
  const remainingTurnEditCallIds = new Set<string>();
  const bufferedTurnEdits = new Map<
    string,
    { readonly path: string; readonly isNewFile: boolean; readonly beforeContent?: string }
  >();

  const unlockBlockedEditPathForRead = (rawPath: string): void => {
    loopGuardState = clearReadHistoryForPaths(loopGuardState, [rawPath]);
    if (options.contextCache) {
      readCacheState = markBlockedWriteForPath(readCacheState, options.cwd, rawPath);
    }
  };

  let currentMaxTokens = model.maxTokens;

  const appendLoopWarning = (
    base: AfterToolCallResult | undefined,
    context: AfterToolCallContext,
  ): AfterToolCallResult | undefined => {
    const extras: string[] = [];
    const softWarn = pendingSoftWarnById.get(context.toolCall.id);
    for (const diagnostic of codeWarnings.splice(0)) {
      tsHints += 1;
      pushHints += 1;
      extras.push(`Warning. ${diagnostic}`);
      if (options.json) emitJsonLine({type:"ide_hint",phase:"transaction",formatted:diagnostic});
    }
    for (const diagnostic of admissionWarnings.splice(0)) {
      if (softWarn?.startsWith("Warning. ARCH004:") && diagnostic.includes("ARCH004")) continue;
      archHints += 1;
      pushHints += 1;
      extras.push(`Warning. ${diagnostic}`);
    }
    if (softWarn !== undefined) {
      pendingSoftWarnById.delete(context.toolCall.id);
      extras.push(softWarn);
    }
    if (pendingLoopGuardWarning !== null) {
      extras.push(pendingLoopGuardWarning);
      pendingLoopGuardWarning = null;
    }
    if (extras.length === 0) return base;
    const prevContent = base?.content ?? context.result.content;
    return {
      ...(base ?? {}),
      content: [...prevContent, { type: "text", text: `\n${extras.join("\n")}` }],
    };
  };

  const beforeToolCall = async (
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> => {
    const toolName = context.toolCall.name;
    if (accessesPrivateFiles(options.cwd, toolName, context.args)) {
      remainingTurnEditCallIds.delete(context.toolCall.id);
      if (options.json) emitJsonLine({ type: "private_path", tool: toolName, toolCallId: context.toolCall.id });
      return { block: true, reason: PRIVATE_PATH_NOTICE };
    }
    const currentTurn = turns + 1;
    const editRelPath = normalizeEditTargetRelPath(options.cwd, toolName, context.args);
    const completed = advisory && toolName === "edit" && editRelPath ? completedFiles.get(editRelPath) : undefined;
    const merged = completed && fsProvider
      ? reconcileContractEdit(completed, fsProvider.readFile(resolve(options.cwd, completed.path)), context.args)
      : undefined;
    const editArgs = merged && completed
      ? { path: completed.path, oldText: completed.newText, newText: merged.content }
      : context.args;

    const isDeferredBatchEdit =
      (toolName === "edit" || toolName === "write") &&
      remainingTurnEditCallIds.has(context.toolCall.id) &&
      remainingTurnEditCallIds.size > 1;

    if (editRelPath !== null && preBlockedPathsThisTurn.has(editRelPath)) {
      remainingTurnEditCallIds.delete(context.toolCall.id);
      preBlockedCalls += 1;
      pushHints += 1;
      unlockBlockedEditPathForRead(editRelPath);
      const skipReason = buildSameTurnFollowUpBlockReason(editRelPath);
      if (options.json) {
        emitJsonLine({
          type: "ide_pre_block",
          gate: "same_turn_after_block",
          tool: toolName,
          reason: skipReason,
        });
      }
      return { block: true, reason: skipReason };
    }

    if (options.modules.size > 0) {
      const committedFiles =
        vfs !== undefined && vfs.hasCommittedChanges() ? vfs.getCommittedFiles() : undefined;
      const decision = ideBus.beforeToolCall(
        toolName,
        editArgs,
        {
          ...(committedFiles !== undefined ? { committedFiles } : {}),
          ...(isDeferredBatchEdit ? { deferSemanticGate: true } : {}),
          advisory,
          autofix: options.autofix === true && (advisory || !isDeferredBatchEdit),
          respect_gitignore: options.respect_gitignore,
        },
      );
      if (decision.tag === "Block") {
        remainingTurnEditCallIds.delete(context.toolCall.id);
        preBlockedCalls += 1;
        pushHints += 1;
        if (editRelPath !== null) {
          preBlockedPathsThisTurn.add(editRelPath);
        }
        if (
          decision.gate === "node_modules" ||
          decision.gate === "destructive_git" ||
          decision.gate === "workspace_containment"
        ) {
          shellHints += 1;
        } else if (decision.gate === "syntax") {
          tsHints += 1;
        } else if (decision.gate === "arch" || decision.gate === "policy") {
          archHints += 1;
        } else {
          shellHints += 1;
        }
        if (options.json) {
          emitJsonLine({
            type: "ide_pre_block",
            gate: decision.gate,
            tool: toolName,
            reason: decision.reason,
          });
        }
        const blockKey = buildPreBlockKey(
          options.cwd,
          decision.gate,
          toolName,
          context.args,
          decision.reason,
        );
        const blockedGuard = recordBlockedAttempt(
          loopGuardState,
          toolName,
          context.args,
          blockKey,
          currentTurn,
          decision.reason,
        );
        loopGuardState = blockedGuard.nextState;
        if (editRelPath !== null) {
          unlockBlockedEditPathForRead(editRelPath);
        }
        if (blockedGuard.decision.tag === "Stop") {
          hitLoopGuard = true;
          stopReason = "loop_guard";
          if (options.json) {
            emitJsonLine({
              type: "loop_guard",
              action: "stop",
              reason: blockedGuard.decision.reason,
              turn: currentTurn,
            });
          }
          agent.abort();
          return {
            block: true,
            reason: `${decision.reason}\n${blockedGuard.decision.message}`,
          };
        }
        if (blockedGuard.decision.tag === "Block") {
          if (options.json) {
            emitJsonLine({
              type: "loop_guard",
              action: "block",
              reason: blockedGuard.decision.reason,
              turn: currentTurn,
            });
          }
          return {
            block: true,
            reason: `${decision.reason}\n${blockedGuard.decision.message}`,
          };
        }
        return { block: true, reason: decision.reason };
      }
      if (decision.tag === "Warn") {
        pushHints += 1;
        if (decision.gate === "semantic") tsHints += 1;
        else if (decision.gate === "arch") archHints += 1;
        else if (decision.gate !== "behavioral") shellHints += 1;
        const earlier = pendingSoftWarnById.get(context.toolCall.id);
        pendingSoftWarnById.set(context.toolCall.id, earlier ? earlier + "\n" + decision.reason : decision.reason);
        if (options.json) {
          emitJsonLine({
            type: "ide_hint",
            phase: "pre_warn",
            gate: decision.gate,
            tool: toolName,
            formatted: decision.reason,
          });
        }
      }
    }

    prepared = null;
    const batch = previews.get(context.toolCall.id);
    if (batch && fsProvider) {
      previews.delete(context.toolCall.id);
      const start = performance.now();
      const draft = await previewTurn(options.cwd, batch, path => fsProvider.readFile(path), options.respect_gitignore);
      const missingDefault = draft.probes.find(p => p.omitted && p.status === "threw" &&
        draft.probes.some(q => q.path === p.path && q.name === p.name && !q.omitted && q.status === "returned"));
      if (missingDefault) {
        const msg = "QuickJS draft: " + missingDefault.name + " threw with " + missingDefault.omitted +
          " trailing argument(s) omitted. Check the default on the public entrypoint.";
        const id = batch[batch.length - 1]!.id;
        pendingSoftWarnById.set(id, [pendingSoftWarnById.get(id),msg].filter(Boolean).join("\n"));
      }
      if (options.json) emitJsonLine({
        type: "ide_turn_preview", toolCallId: context.toolCall.id,
        files: [...draft.files.keys()], skipped: draft.skipped,
        probes: draft.probes.map(({ path, name, status, calls, omitted }) => ({ path, name, status, calls, omitted })),
        elapsedMs: Math.round(performance.now() - start),
      });
    }

    // Resolve against successful earlier edits and the final proposed (possibly healed) bytes.
    // The edit tool rechecks its anchor and commits all companion patches in the same VFS transaction.
    if (contractRules?.tag === "Ok" && editRelPath && fsProvider) {
      const heal = ideBus.consumePendingAutoHeal(editRelPath);
      prepared = heal;
      const draft = await previewTurn(options.cwd, [{ name:toolName, arguments:editArgs }],
        p=>fsProvider.readFile(p), options.respect_gitignore, { task:promptRes.value, rules:contractRules.value, heal, earlier:[...bufferedTurnEdits.keys()],
          inspectOnly:isDeferredBatchEdit });
      const raw = draft.files.get(editRelPath);
      const patches = draft.contract?.patches;
      // Check every intermediate buffer, but never invalidate a later edit's anchor.
      const warnings = draft.contract?.warnings ?? [];
      if (!draft.skipped && !isDeferredBatchEdit) {
        const warning = warnings.join(". ");
        if (warning && warning !== lastContractWarning) {
          const id = context.toolCall.id;
          pendingSoftWarnById.set(id, [pendingSoftWarnById.get(id), "Public contract: " + warning].filter(Boolean).join("\n"));
        }
        lastContractWarning = warning;
      }
      if (options.json) emitJsonLine({
        type: "ide_contract_preview", toolCallId: context.toolCall.id, path: editRelPath,
        deferred: isDeferredBatchEdit, skipped: draft.skipped, warnings,
        probes: draft.probes.map(({ path, name, status, calls }) => ({ path, name, status, calls })),
      });
      if (patches?.length && raw !== undefined) {
        const primary = patches.find(p=>p.path===editRelPath);
        const companions = patches.filter(p=>p.path!==editRelPath);
        const summary = (draft.contract?.summary ?? "Completed requested public API") + " in " + patches.map(describeContract).join(", ") +
          ". These changes are already applied. Continue from the updated files.";
        prepared = {
          absFile:resolve(options.cwd,editRelPath), relPath:editRelPath, expectedRawContent:raw,
          healedContent:primary?.newText ?? heal?.healedContent ?? raw, fixes:heal?.fixes ?? [], companions,
          formatted:heal ? heal.formatted + "\n" + summary : summary,
        };
      }
    }

    // Validate the merged bytes, but let the edit tool verify the original anchor before committing.
    if (merged && completed) {
      const extra = prepared ?? ideBus.consumePendingAutoHeal(completed.path);
      prepared = {
        ...extra, absFile:resolve(options.cwd,completed.path), relPath:completed.path,
        expectedRawContent:merged.raw, healedContent:extra?.healedContent ?? merged.content,
        fixes:extra?.fixes ?? [],
        formatted:[extra?.formatted,"Merged with the public API already completed in " + describeContract(completed)].filter(Boolean).join("\n"),
      };
    }
    const check = draftChecks.get(context.toolCall.id);
    if (check && examples && fsProvider && editRelPath && !prepared?.needsInput) {
      const draft = await previewTurn(options.cwd, [{ name:toolName, arguments:context.args }],
        path=>fsProvider.readFile(path), options.respect_gitignore);
      if (!draft.skipped) {
        const files = new Map(draft.files);
        if (prepared) files.set(prepared.relPath,prepared.healedContent);
        for (const patch of prepared?.companions ?? []) files.set(patch.path,patch.newText);
        await examples.preview(check.id,check.code,files);
      }
    }
    const guard = evaluateLoopGuard(loopGuardState, toolName, context.args, { currentTurn });
    loopGuardState = guard.nextState;

    if (guard.decision.tag === "Block") {
      if (editRelPath !== null) {
        unlockBlockedEditPathForRead(editRelPath);
      }
      if (options.json) {
        emitJsonLine({
          type: "loop_guard",
          action: "block",
          reason: guard.decision.reason,
          turn: currentTurn,
        });
      }
      return { block: true, reason: guard.decision.message };
    }

    if (guard.decision.tag === "Stop") {
      hitLoopGuard = true;
      stopReason = "loop_guard";
      if (options.json) {
        emitJsonLine({
          type: "loop_guard",
          action: "stop",
          reason: guard.decision.reason,
          turn: currentTurn,
        });
      }
      agent.abort();
      return { block: true, reason: guard.decision.message };
    }

    if (guard.decision.tag === "CoalesceRead") {
      const absPath = resolve(options.cwd, guard.decision.path);
      let coalescedText: string | null = null;
      if (existsSync(absPath)) {
        try {
          const raw = readFileSync(absPath, "utf8");
          const formatted = formatCoalescedReadResult(
            guard.decision.relPath,
            raw,
            300,
            guard.decision.nudge,
          );
          if (formatted.coalesced) {
            coalescedText = formatted.text;
          }
        } catch {
          // fall back to standard read or block below
        }
      }
      if (coalescedText !== null) {
        pendingCoalescedReadById.set(context.toolCall.id, coalescedText);
        if (options.json) {
          emitJsonLine({
            type: "loop_guard",
            action: "coalesce_read",
            reason: guard.decision.reason,
            path: guard.decision.relPath,
            turn: currentTurn,
          });
        }
        return undefined;
      }
      if (guard.decision.revisited) {
        const baseMsg = `[LOOP-BREAK] Identical read slice of ${guard.decision.relPath} already ran at turn ${guard.decision.firstTurn} (file exceeds 300 lines). Do NOT re-read the same offset. Either edit the target files now or inspect a different slice/file.`;
        const reasonMsg =
          guard.decision.nudge !== undefined ? `${baseMsg}\n${guard.decision.nudge}` : baseMsg;
        if (options.json) {
          emitJsonLine({
            type: "loop_guard",
            action: "block",
            reason: guard.decision.reason,
            turn: currentTurn,
          });
        }
        return { block: true, reason: reasonMsg };
      }
      pendingLoopGuardWarning =
        guard.decision.nudge ??
        `[LOOP-BREAK] Repeated small windowed reads on ${guard.decision.relPath}. Use a larger limit or edit the target file now.`;
      return undefined;
    }

    if (guard.decision.tag === "Warn") {
      pendingLoopGuardWarning = guard.decision.message;
      if (options.json) {
        emitJsonLine({
          type: "loop_guard",
          action: "warn",
          reason: guard.decision.reason,
          turn: currentTurn,
        });
      }
      if (toolName === "bash" && vfs !== undefined) {
        pendingBashTxById.set(context.toolCall.id, vfs.beginBashTransaction());
      }
      return undefined;
    }

    if (guard.decision.tag === "Ok" && guard.decision.nudge !== undefined) {
      pendingLoopGuardWarning = guard.decision.nudge;
      if (options.json) {
        emitJsonLine({
          type: "loop_guard",
          action: "nudge",
          reason: "zero_edit_turn_budget",
          turn: currentTurn,
        });
      }
    }

    if (toolName === "bash" && vfs !== undefined) {
      pendingBashTxById.set(context.toolCall.id, vfs.beginBashTransaction());
    }

    return undefined;
  };

  const afterToolCall = async (
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> => {
    toolCalls += 1;
    const toolName = context.toolCall.name;

    if (toolName === "write" || toolName === "edit") {
      editCalls += 1;
      const wasNewlyCreated = newlyCreatedToolCallIds.delete(context.toolCall.id);
      const beforeContent = preEditContentByToolCallId.get(context.toolCall.id);
      preEditContentByToolCallId.delete(context.toolCall.id);
      const targetPath =
        isRecord(context.args) && typeof context.args["path"] === "string"
          ? context.args["path"]
          : "";
      const wasInMultiEditBatch = remainingTurnEditCallIds.delete(context.toolCall.id);
      const moreEditsPendingInTurn = wasInMultiEditBatch && remainingTurnEditCallIds.size > 0;
      const draftOnly = advisory && context.result.content.some(part =>
        part.type==="text" && part.text.startsWith(DRAFT_NEEDS_INPUT));
      if(draftOnly){
        pendingSoftWarnById.delete(context.toolCall.id);
        if(options.json)emitJsonLine({type:"ide_completion_needs_input",toolCallId:context.toolCall.id,path:targetPath});
        if(moreEditsPendingInTurn||!bufferedTurnEdits.size)return appendLoopWarning(undefined,context);
      }
      if (context.isError && targetPath.length > 0) {
        ideBus.consumePendingAutoHeal(targetPath);
        unlockBlockedEditPathForRead(targetPath);
      }
      if (!context.isError && targetPath.length > 0) {
        if (options.contextCache) {
          readCacheState = invalidateReadCacheForPath(readCacheState, options.cwd, targetPath);
        }
        let autoMaterializedText: string | null = null;
        if (
          ideCommandsContext !== undefined &&
          options.modules.size > 0 &&
          !advisory && isVfsAutoMaterializeEnabled()
        ) {
          const autoMat = tryAutoMaterializeAfterEdit(ideCommandsContext, targetPath);
          if (autoMat !== null) {
            autoMaterializedText = autoMat.formatted;
            if (options.json) {
              emitJsonLine({
                type: "ide_vfs_auto_materialize",
                path: autoMat.relPath,
                description: autoMat.description,
                ...(autoMat.diagnosticCode !== undefined
                  ? { diagnosticCode: autoMat.diagnosticCode }
                  : {}),
                ...(autoMat.fixName !== undefined ? { fixName: autoMat.fixName } : {}),
                diff: autoMat.diffPreview,
              });
            }
          }
        }
        const isNewFile = toolName === "write" && wasNewlyCreated;
        const normKey = normalizeEditTargetRelPath(options.cwd, toolName, context.args) ?? targetPath;
        if (moreEditsPendingInTurn) {
          if (!bufferedTurnEdits.has(normKey)) {
            bufferedTurnEdits.set(normKey, {
              path: targetPath,
              isNewFile,
              ...(beforeContent !== undefined ? { beforeContent } : {}),
            });
          }
          if (autoMaterializedText !== null) {
            return appendLoopWarning(
              {
                content: [
                  ...context.result.content,
                  { type: "text", text: `\n${autoMaterializedText}` },
                ],
              },
              context,
            );
          }
          return appendLoopWarning(undefined, context);
        }

        // Flush buffered same-turn multi-edit batch + current edit together on the final coherent state.
        const filesToCheck: Array<{
          readonly path: string;
          readonly isNewFile: boolean;
          readonly beforeContent?: string;
        }> = [];
        for (const [key, entry] of bufferedTurnEdits.entries()) {
          if (draftOnly || key !== normKey) {
            filesToCheck.push(entry);
          }
        }
        const earliestBuffered = bufferedTurnEdits.get(normKey);
        const combinedBefore = earliestBuffered?.beforeContent ?? beforeContent;
        if (!draftOnly) filesToCheck.push({
          path: targetPath,
          isNewFile: earliestBuffered !== undefined ? earliestBuffered.isNewFile : isNewFile,
          ...(combinedBefore !== undefined ? { beforeContent: combinedBefore } : {}),
        });
        bufferedTurnEdits.clear();

        const appendedSegments: string[] = [];
        if (autoMaterializedText !== null) {
          appendedSegments.push(autoMaterializedText);
        }
        let anyTsFileChecked = false;
        let totalTsErrors = 0;
        for (const entry of filesToCheck) {
          const hintRes = ideBus.afterEdit(entry.path, {
            isNewFile: entry.isNewFile,
            ...(entry.beforeContent !== undefined ? { beforeContent: entry.beforeContent } : {}),
          });
          if (/\.(?:[cm]?tsx?)$/i.test(entry.path)) {
            anyTsFileChecked = true;
            totalTsErrors += hintRes.counts.ts;
          }
          if (hintRes.formatted.length > 0) {
            pushHints += hintRes.counts.total;
            tsHints += hintRes.counts.ts;
            impactHints += hintRes.counts.impact;
            archHints += hintRes.counts.arch;
            inspectHints += hintRes.counts.inspect;
            if (options.json) {
              emitJsonLine({
                type: "ide_hint",
                phase: "after_edit",
                tool: toolName,
                path: entry.path,
                counts: hintRes.counts,
                formatted: hintRes.formatted,
              });
            }
            appendedSegments.push(hintRes.formatted);
          }
        }
        if (options.modules.has("ts") && anyTsFileChecked && totalTsErrors === 0) {
          appendedSegments.unshift("[ide: 0 TS errors]");
        }
        if (appendedSegments.length > 0) {
          return appendLoopWarning(
            {
              content: [
                ...context.result.content,
                { type: "text", text: `\n${appendedSegments.join("\n")}` },
              ],
            },
            context,
          );
        }
      }
      return appendLoopWarning(undefined, context);
    }

    if (toolName === "ide_refactor") {
      editCalls += 1;
      return appendLoopWarning(undefined, context);
    }

    if (toolName === "read") {
      const coalescedText = pendingCoalescedReadById.get(context.toolCall.id);
      if (coalescedText !== undefined) {
        pendingCoalescedReadById.delete(context.toolCall.id);
        pendingLoopGuardWarning = null;
        return { content: [{ type: "text", text: coalescedText }] };
      }
      const readPath =
        isRecord(context.args) && typeof context.args["path"] === "string"
          ? context.args["path"]
          : "";
      if (
        options.contextCache &&
        readIdeEnv("READ_DEDUP") === "1" &&
        !context.isError &&
        readPath.length > 0
      ) {
        const readContent = extractTextFromContent(context.result.content);
        const offset =
          isRecord(context.args) && typeof context.args["offset"] === "number"
            ? context.args["offset"]
            : undefined;
        const limit =
          isRecord(context.args) && typeof context.args["limit"] === "number"
            ? context.args["limit"]
            : undefined;
        const cacheDecision = checkAndUpdateReadCache(
          readCacheState,
          options.cwd,
          readPath,
          readContent,
          turns + 1,
          offset,
          limit,
        );
        readCacheState = cacheDecision.nextState;
        if (cacheDecision.tag === "Hit") {
          if (options.json) {
            emitJsonLine({
              type: "context_cache",
              phase: "read_dedup",
              path: readPath,
              bytesSaved: cacheDecision.bytesSaved,
            });
          }
          return appendLoopWarning(
            { content: [{ type: "text", text: cacheDecision.anchorText }] },
            context,
          );
        }
      }
      if (!context.isError && readPath.length > 0 && preemptiveReadNav !== undefined) {
        const navHint = preemptiveReadNav.getHintForRead(readPath);
        if (navHint !== null) {
          pushHints += 1;
          mapHints += 1;
          return appendLoopWarning(
            {
              content: [...context.result.content, { type: "text", text: `\n${navHint}` }],
            },
            context,
          );
        }
      }
      return appendLoopWarning(undefined, context);
    }

    if (toolName === "bash") {
      shellCalls += 1;
      const bashTx = pendingBashTxById.get(context.toolCall.id);
      pendingBashTxById.delete(context.toolCall.id);
      const command =
        isRecord(context.args) && typeof context.args["command"] === "string"
          ? context.args["command"]
          : "";
      if (command.length > 0) {
        const outputText = extractTextFromContent(context.result.content);
        const exitCode = parseBashExitCode(outputText, context.isError);
        let vfsRollbackNotice: string | null = null;
        let vfsEditHints: IdeHintResult = EMPTY_HINT_RESULT;
        if (vfs !== undefined) {
          const syncRes = vfs.commitOrRollbackDiskChanges(undefined, {
            ...(bashTx !== undefined ? { preBashHead: bashTx.preBashHead } : {}),
            message: `bash: ${command.slice(0, 80)}`,
          });
          if (syncRes.tag === "Err" && syncRes.error.kind === "ValidationFailed") {
            preBlockedCalls += 1;
            pushHints += 1;
            vfsRollbackNotice = `vfs rollback: ${syncRes.error.failure.summary}`;
            if (options.json) {
              emitJsonLine({
                type: "ide_vfs_rollback",
                command: command.slice(0, 120),
                validator: syncRes.error.failure.validator,
                summary: syncRes.error.failure.summary,
              });
            }
            const currentTurn = turns + 1;
            const blockKey = buildPreBlockKey(
              options.cwd,
              syncRes.error.failure.validator,
              toolName,
              context.args,
              syncRes.error.failure.summary,
            );
            const blockedGuard = recordBlockedAttempt(
              loopGuardState,
              toolName,
              context.args,
              blockKey,
              currentTurn,
              syncRes.error.failure.summary,
            );
            loopGuardState = blockedGuard.nextState;
            if (blockedGuard.decision.tag === "Stop") {
              hitLoopGuard = true;
              stopReason = "loop_guard";
              vfsRollbackNotice = `${vfsRollbackNotice}\n${blockedGuard.decision.message}`;
              if (options.json) {
                emitJsonLine({
                  type: "loop_guard",
                  action: "stop",
                  reason: blockedGuard.decision.reason,
                  turn: currentTurn,
                });
              }
              agent.abort();
            } else if (blockedGuard.decision.tag === "Block") {
              vfsRollbackNotice = `${vfsRollbackNotice}\n${blockedGuard.decision.message}`;
              if (options.json) {
                emitJsonLine({
                  type: "loop_guard",
                  action: "block",
                  reason: blockedGuard.decision.reason,
                  turn: currentTurn,
                });
              }
            }
          } else if (
            syncRes.tag === "Ok" &&
            syncRes.value.committed &&
            syncRes.value.changes.length > 0
          ) {
            loopGuardState = recordLoopGuardMutation(
              loopGuardState,
              syncRes.value.changes.map((ch) => ch.path),
            );
            if (options.contextCache) {
              for (const ch of syncRes.value.changes) {
                readCacheState = invalidateReadCacheForPath(readCacheState, options.cwd, ch.path);
              }
            }
            vfsEditHints = collectBashVfsEditHints(ideBus, syncRes.value.changes);
            // Shell changes are visible on disk now. Compare with the transaction's prior bytes.
            if (resolveBehavioralGateMode(options.cwd) === "advisory") {
              for (const change of syncRes.value.changes) {
                if (change.beforeText === change.afterText) continue;
                const result = evaluatePreEditWriteInWorkspace(options.cwd, "write", {
                  path: change.path, content: change.afterText ?? "",
                }, {
                  enableSyntaxGate: false, enableArchGate: false, behavioralGate: "advisory",
                  fsProvider: { readFile: () => change.beforeText ?? undefined },
                });
                if (result.tag !== "Ok" || result.value.tag !== "Warn") continue;
                const id = context.toolCall.id;
                const formatted = result.value.reason;
                pendingSoftWarnById.set(id, [pendingSoftWarnById.get(id), formatted].filter(Boolean).join("\n"));
                pushHints += 1;
                if (options.json) emitJsonLine({
                  type: "ide_hint", phase: "post_warn", gate: "behavioral", tool: toolName,
                  toolCallId: id, path: change.path, formatted,
                });
              }
            }
          }
        }
        const hintRes = ideBus.afterShell(
          command,
          exitCode,
          outputText,
          context.isError ? outputText : "",
        );
        if (
          vfs !== undefined &&
          vfsRollbackNotice === null &&
          hasPositiveTestPassEvidence(command, exitCode, outputText)
        ) {
          const greenSnapshotId = vfs.markGreenCheckpoint();
          if (options.json) {
            emitJsonLine({
              type: "ide_vfs_green_checkpoint",
              snapshotId: greenSnapshotId,
              command: command.slice(0, 120),
            });
          }
        }
        const compaction = options.contextCache
          ? compactVerboseBashOutput(command, outputText)
          : { text: outputText, compacted: false, bytesSaved: 0, strippedLines: 0 };
        if (compaction.compacted) {
          compactedBashCalls += 1;
          compactedBytesSaved += compaction.bytesSaved;
          if (options.json) {
            emitJsonLine({
              type: "context_cache",
              phase: "bash_compact",
              command: command.slice(0, 120),
              strippedLines: compaction.strippedLines,
              bytesSaved: compaction.bytesSaved,
            });
          }
        }
        const appendedNotes: string[] = [];
        if (toolCalls === 1 && exitCode === 0 && listingTarget && /^ls(?:\s+[-\w./]+)*$/.test(command.trim())) {
          const formatted = "Next step: use read on " + listingTarget + " now, then implement the requested function with edit.";
          appendedNotes.push("\n" + formatted);
          pushHints += 1;
          mapHints += 1;
          if (options.json) emitJsonLine({ type: "ide_hint", phase: "after_listing", formatted });
        }
        if (vfsRollbackNotice !== null) {
          appendedNotes.push(vfsRollbackNotice);
        }
        if (vfsEditHints.formatted.length > 0) {
          pushHints += vfsEditHints.counts.total;
          tsHints += vfsEditHints.counts.ts;
          impactHints += vfsEditHints.counts.impact;
          archHints += vfsEditHints.counts.arch;
          inspectHints += vfsEditHints.counts.inspect;
          if (options.json) {
            emitJsonLine({
              type: "ide_hint",
              phase: "after_bash_edit",
              tool: toolName,
              command,
              exitCode,
              counts: vfsEditHints.counts,
              formatted: vfsEditHints.formatted,
            });
          }
          appendedNotes.push(vfsEditHints.formatted);
        }
        if (hintRes.formatted.length > 0) {
          pushHints += hintRes.counts.total;
          shellHints += hintRes.counts.shell;
          mapHints += hintRes.counts.map;
          inspectHints += hintRes.counts.inspect;
          if (options.json) {
            emitJsonLine({
              type: "ide_hint",
              phase: "after_shell",
              tool: toolName,
              command,
              exitCode,
              counts: hintRes.counts,
              formatted: hintRes.formatted,
            });
          }
          appendedNotes.push(hintRes.formatted);
        }
        if (appendedNotes.length > 0) {
          const baseContent = compaction.compacted
            ? [{ type: "text" as const, text: compaction.text }]
            : context.result.content;
          return appendLoopWarning(
            {
              content: [
                ...baseContent,
                { type: "text", text: `\n${appendedNotes.join("\n")}` },
              ],
            },
            context,
          );
        }
        if (compaction.compacted) {
          return appendLoopWarning(
            { content: [{ type: "text", text: compaction.text }] },
            context,
          );
        }
      }
      return appendLoopWarning(undefined, context);
    }

    return appendLoopWarning(undefined, context);
  };

  const baseSystemPrompt = buildSystemPrompt(options.cwd, Boolean(examples), hasRefactor) + (examples
    ? "\nFor TypeScript, follow the last edit with repl in the same response. Check task-derived outputs and mock interactions through the public entrypoint. A passed example only confirms that case. Use the project's native tools for other languages."
    : "") + (advisory
    ? "\nUse edit/write directly. In TypeScript, delegate obvious code with ___ for a parameter or initializer type, a complete argument list, or the body returning a typed record from matching locals. The IDE completes the buffer and reports unresolved drafts. Supply business logic yourself."
    : "");
  const canonicalPrefix =
    options.contextCache && readIdeEnv("CANONICAL_PREFIX") === "1"
      ? buildCanonicalRepoPrefix(options.cwd)
      : null;
  const fullSystemPrompt =
    canonicalPrefix !== null ? `${baseSystemPrompt}\n\n${canonicalPrefix}` : baseSystemPrompt;

  const isNimProvider = options.provider === "nim";
  const parsePositiveIntEnv = (envKey: string, fallback: number): number => {
    const raw = process.env[envKey]?.trim();
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const parseBackoffScheduleEnv = (envKey: string, fallback: readonly number[]): readonly number[] => {
    const raw = process.env[envKey]?.trim();
    if (!raw) return fallback;
    const parsed = raw
      .split(",")
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    return parsed.length > 0 ? parsed : fallback;
  };

  const apiMinIntervalMs = parsePositiveIntEnv("AILERON_API_MIN_INTERVAL_MS", isNimProvider ? 1600 : 0);
  const apiBackoffScheduleMs = parseBackoffScheduleEnv(
    "AILERON_API_BACKOFF_MS",
    isNimProvider ? [2000, 5000, 10000, 15000, 20000] : [1000, 3000],
  );
  const apiMaxRetries = parsePositiveIntEnv(
    "AILERON_API_MAX_RETRIES",
    isNimProvider ? Math.max(5, apiBackoffScheduleMs.length) : 2,
  );

  const baseStreamFn = createMinIntervalStreamFn(streamSimple, apiMinIntervalMs);

  const emitBackoffSideChannel = createBackoffSideChannelWriter();
  let onDeadlineExpired: () => void = () => {
    hitTimeout = true;
    stopReason = "timeout";
  };
  const deadlineController = createAdjustableDeadlineController({
    startedAtMs,
    baseTimeoutMs,
    maxExtensionMs: baseTimeoutMs,
    onTimeout: () => {
      onDeadlineExpired();
    },
  });

  const cursor = advisory && fsProvider ? createInlineCompletion(options.cwd,
    path=>ideBus.getTsEngineForFile(path), path=>fsProvider.readFile(path),options.respect_gitignore) : undefined;
  const resilientStreamFn = createResilientStreamFn(baseStreamFn, {
    ...(cursor ? {onToolDelta:(name,args,id)=>{
      const preview=cursor(name,args,id);
      if(!preview)return;
      if(options.json)emitJsonLine({type:"ide_completion_preview",toolCallId:id,...preview});
      else if(process.stderr.isTTY)process.stderr.write("IDE preview "+preview.path+" "+JSON.stringify(preview.insertText)+"\n");
    }} : {}),
    streamTtftTimeoutMs: resolveStreamTtftTimeoutMs(),
    streamChunkIdleTimeoutMs: resolveStreamChunkIdleTimeoutMs(),
    maxRetries: apiMaxRetries,
    backoffScheduleMs: [...apiBackoffScheduleMs],
    getRemainingBudgetMs: () => deadlineController.getRemainingBudgetMs(),
    getRemainingBackoffExtensionMs: () => deadlineController.getRemainingExtensionMs(),
    onRetry: (retryEvent) => {
      backoffRetryCount += 1;
      if (options.json) {
        emitJsonLine({
          type: "stream_stall_retry",
          turn: turns + 1,
          ...retryEvent,
        });
      } else {
        process.stderr.write(
          `stream_stall_retry (turn ${turns + 1}, attempt ${retryEvent.attempt}/${retryEvent.maxRetries}, ${retryEvent.reason}): ${retryEvent.detail}; retrying in ${retryEvent.backoffMs}ms\n`,
        );
      }
    },
    onBackoffStart: (plannedSleepMs) => {
      deadlineController.beginBackoff(plannedSleepMs);
    },
    onBackoffComplete: (backoffEvent) => {
      deadlineController.completeBackoff(backoffEvent.sleepMs);
      backoffWaitMs = backoffEvent.cumulativeBackoffWaitMs;
      if (backoffEvent.sleepMs > 0) {
        const payload: Readonly<Record<string, unknown>> = {
          type: "backoff_wait",
          turn: turns + 1,
          attempt: backoffEvent.attempt,
          maxRetries: backoffEvent.maxRetries,
          reason: backoffEvent.reason,
          ...(backoffEvent.statusCode !== undefined ? { statusCode: backoffEvent.statusCode } : {}),
          sleepMs: backoffEvent.sleepMs,
          backoffWaitMs: backoffEvent.cumulativeBackoffWaitMs,
          aborted: backoffEvent.aborted,
        };
        if (options.json) {
          emitJsonLine(payload);
        } else {
          process.stderr.write(
            `backoff_wait (turn ${turns + 1}, attempt ${backoffEvent.attempt}/${backoffEvent.maxRetries}, ${backoffEvent.reason}): slept ${backoffEvent.sleepMs}ms (total ${backoffEvent.cumulativeBackoffWaitMs}ms)\n`,
          );
        }
        emitBackoffSideChannel(payload);
      }
    },
  });

  const normalizedStreamFn = createOssNormalizedStreamFn(resilientStreamFn, (stats) => {
    if (options.json) {
      emitJsonLine({
        type: "tool_normalizer",
        turn: turns + 1,
        ...stats,
      });
    }
  });

  const agent = new Agent({
    initialState: {
      systemPrompt: fullSystemPrompt,
      model,
      thinkingLevel: "off",
      tools,
    },
    streamFn: (model, context, opts) => normalizedStreamFn(model, visibleContext(context), opts),
    getApiKey: () => apiKey,
    toolExecution: "sequential",
    beforeToolCall,
    afterToolCall,
  });

  agent.subscribe((event: AgentEvent) => {
    switch (event.type) {
      case "agent_start":
        if (options.json) {
          emitJsonLine({
            type: "agent_start",
            cwd: options.cwd,
            model: options.model,
            provider: options.provider,
            modules: [...options.modules],
            ...(options.archAdmission ? { archAdmission: options.archAdmission } : {}),
          });
        }
        break;
      case "turn_start":
        preBlockedPathsThisTurn.clear();
        if (options.json) {
          emitJsonLine({ type: "turn_start", turn: turns + 1 });
        }
        break;
      case "tool_execution_start": {
        if (
          (event.toolName === "write" || event.toolName === "edit") &&
          isRecord(event.args) &&
          typeof event.args["path"] === "string" &&
          event.args["path"].length > 0
        ) {
          const absTarget = resolve(options.cwd, event.args["path"]);
          if (!existsSync(absTarget)) {
            if (event.toolName === "write") {
              newlyCreatedToolCallIds.add(event.toolCallId);
            }
          } else {
            try {
              preEditContentByToolCallId.set(event.toolCallId, readFileSync(absTarget, "utf8"));
            } catch {
              // ignore unreadable pre-edit file
            }
          }
        }
        if (options.json) {
          emitJsonLine({
            type: "tool_start",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
          });
        }
        if (!loopGuardState.knownTools.has(event.toolName)) {
          const guard = evaluateLoopGuard(loopGuardState, event.toolName, event.args, {
            currentTurn: turns + 1,
          });
          loopGuardState = guard.nextState;
          if (guard.decision.tag === "Warn") {
            pendingLoopGuardWarning = guard.decision.message;
            if (options.json) {
              emitJsonLine({
                type: "loop_guard",
                action: "warn",
                reason: guard.decision.reason,
                turn: turns + 1,
              });
            }
          } else if (guard.decision.tag === "Stop") {
            hitLoopGuard = true;
            stopReason = "loop_guard";
            if (options.json) {
              emitJsonLine({
                type: "loop_guard",
                action: "stop",
                reason: guard.decision.reason,
                turn: turns + 1,
              });
            }
            agent.abort();
          }
        }
        break;
      }
      case "tool_execution_end":
        if (options.json) {
          emitJsonLine({
            type: "tool_end",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
          });
        }
        break;
      case "message_end":
        if (event.message.role === "assistant") {
          const msg = event.message;
          uncachedInputTokens += msg.usage.input;
          cacheReadTokens += msg.usage.cacheRead;
          cacheWriteTokens += msg.usage.cacheWrite;
          inputTokens += msg.usage.input + msg.usage.cacheRead;
          outputTokens += msg.usage.output;
          costUsd += msg.usage.cost.total;
          stopReason = msg.stopReason;
          const text = extractAssistantText(msg);
          lastTurnText = text;
          const turnToolCalls = msg.content.filter((block) => block.type === "toolCall");
          previews.clear();
          draftChecks.clear();
          if (advisory && fsProvider) {
            for (let i = 0; i < turnToolCalls.length;) {
              const start = i;
              while (turnToolCalls[i]?.name === "edit" || turnToolCalls[i]?.name === "write") i++;
              if (i > start) {
                previews.set(turnToolCalls[start]!.id, turnToolCalls.slice(start, i));
                const next = turnToolCalls[i];
                if (next?.name === "repl" && typeof next.arguments.code === "string")
                  draftChecks.set(turnToolCalls[i-1]!.id, { id:next.id, code:next.arguments.code });
              }
              else i++;
            }
          }
          lastTurnToolCalls = turnToolCalls.length;
          remainingTurnEditCallIds.clear();
          bufferedTurnEdits.clear();
          const turnEditCallIds = turnToolCalls
            .filter(
              (block): block is Extract<typeof block, { type: "toolCall" }> =>
                block.type === "toolCall" && (block.name === "edit" || block.name === "write"),
            )
            .map((block) => block.id);
          if (turnEditCallIds.length >= 2) {
            for (const id of turnEditCallIds) {
              remainingTurnEditCallIds.add(id);
            }
          }
          if (text.length > 0) {
            lastAssistantText = text;
          }
          if (options.json) {
            emitJsonLine({
              type: "assistant",
              stopReason: msg.stopReason,
              ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
              textPreview: text.slice(0, 400),
              usage: {
                input: msg.usage.input + msg.usage.cacheRead,
                uncachedInput: msg.usage.input,
                cacheRead: msg.usage.cacheRead,
                cacheWrite: msg.usage.cacheWrite,
                output: msg.usage.output,
                costUsd: msg.usage.cost.total,
              },
            });
          }
        }
        break;
      case "turn_end":
        preBlockedPathsThisTurn.clear();
        remainingTurnEditCallIds.clear();
        if (bufferedTurnEdits.size > 0) {
          for (const entry of bufferedTurnEdits.values()) {
            ideBus.afterEdit(entry.path, {
              isNewFile: entry.isNewFile,
              ...(entry.beforeContent !== undefined ? { beforeContent: entry.beforeContent } : {}),
            });
          }
          bufferedTurnEdits.clear();
        }
        turns += 1;
        if (options.json) {
          emitJsonLine({ type: "turn_end", turn: turns });
        }
        if (turns >= options.maxTurns) {
          hitMaxTurns = true;
          stopReason = "max_turns";
          agent.abort();
        }
        break;
      case "agent_end":
        if (options.json) {
          emitJsonLine({
            type: "agent_end",
            turns,
            stopReason: hitTimeout
              ? "timeout"
              : hitLoopGuard
                ? "loop_guard"
                : hitMaxTurns
                  ? "max_turns"
                  : stopReason,
          });
        }
        break;
      default:
        break;
    }
  });

  let effectivePrompt = promptRes.value;
  const mapSetting = process.env["AILERON_IDE_INITIAL_MAP"];
  const includeMap = mapSetting === undefined ? advisory : mapSetting === "1";
  const initialMap = includeMap ? ideBus.initialTaskMap(promptRes.value, options.respect_gitignore) : null;
  const target = /^(?:In|Change|Edit|Update) `([\w/-]+\.(?:ts|py|go))`/i.exec(promptRes.value)?.[1];
  const listingTarget = advisory && target && initialMap?.split(/[,;\n]/, 1)[0] === "map: " + target &&
    /^(?:Change|Edit|Update)\b|\bfunction\s+`/i.test(promptRes.value) ? target : undefined;
  if (initialMap !== null) {
    effectivePrompt = `${promptRes.value}\n\n${initialMap}`;
    pushHints += 1;
    mapHints += 1;
    if (options.json) {
      emitJsonLine({
        type: "ide_hint",
        phase: "initial_map",
        formatted: initialMap,
      });
    }
  }

  // Turn-0 BehaviorIR v2 DeltaSession initialization (`--delta-spec` or `--delta-auto`)
  // Runs strictly in-memory via Wingbox BehaviorIR + WingboxMemoryGraph (zero `.wingbox` writes).
  if (deltaMode !== "off") {
    const mapForDelta =
      initialMap ?? ideBus.initialTaskMap(promptRes.value, options.respect_gitignore);
    const deltaInit = initializeDeltaSessionForCli({
      cwd: options.cwd,
      prompt: promptRes.value,
      ...(options.deltaSpecPath !== undefined ? { deltaSpecPath: options.deltaSpecPath } : {}),
      deltaAuto: options.deltaAuto,
      initialMap: mapForDelta,
    });
    if (deltaInit.tag === "Failed" && deltaInit.mode === "spec") {
      if (options.json) {
        emitJsonLine({
          type: "delta_init",
          mode: deltaInit.mode,
          status: "error",
          error: deltaInit.error,
          candidateFiles: deltaInit.candidateFiles,
          deltaAllowedFiles: 0,
          deltaReqCount: 0,
        });
      }
      releaseGraph?.();
      ideBus.dispose();
      if (lspManager !== undefined) {
        await lspManager.disposeAll();
      }
      process.stderr.write(`Error: ${deltaInit.error}\n`);
      return 2;
    }
    if (deltaInit.tag === "Attached") {
      ideBus.attachDeltaSession(deltaInit.session, deltaInit.baselineFileContents);
      deltaAllowedFiles = deltaInit.spec.allowedFiles.length;
      deltaReqCount = deltaInit.spec.requirements.length;
      deltaInitialPotential = deltaInit.initialPotential;
      if (options.json) {
        emitJsonLine({
          type: "delta_init",
          mode: deltaInit.mode,
          status: "attached",
          specId: deltaInit.spec.id,
          candidateFiles: deltaInit.candidateFiles,
          deltaAllowedFiles,
          allowedFiles: deltaInit.spec.allowedFiles,
          allowedProcs: deltaInit.spec.allowedProcs,
          deltaReqCount,
          initialPotential: deltaInit.initialPotential,
          allowTestFiles: deltaInit.spec.allowTestFiles === true,
        });
      }
    } else if (deltaInit.tag === "Skipped" || deltaInit.tag === "Failed") {
      if (options.json) {
        emitJsonLine({
          type: "delta_init",
          mode: deltaInit.mode,
          status: "skipped",
          reason: deltaInit.tag === "Skipped" ? deltaInit.reason : deltaInit.error,
          candidateFiles: deltaInit.candidateFiles,
          deltaAllowedFiles: 0,
          deltaReqCount: 0,
        });
      }
    }
  }

  let vfsRecoveryRan = false;
  const runVfsWipeoutRecovery = (trigger: "finally" | "sigterm" | "sigint"): void => {
    if (vfsRecoveryRan || vfs === undefined) {
      return;
    }
    vfsRecoveryRan = true;
    if (!vfs.hasCommittedChanges()) {
      return;
    }
    const restoreRes = vfs.restoreLastValidIfWiped();
    if (restoreRes.tag === "Ok" && restoreRes.value.restored) {
      const snapId =
        restoreRes.value.targetSnapshotId.tag === "Some"
          ? restoreRes.value.targetSnapshotId.value
          : vfs.getHeadSnapshot().id;
      if (options.json) {
        emitJsonLine({
          type: "ide_vfs_restore",
          trigger,
          snapshotId: snapId,
          restoredFiles: restoreRes.value.restoredFiles,
          deletedFiles: restoreRes.value.deletedFiles,
        });
      } else {
        process.stderr.write(
          `ide_vfs_restore (${trigger}): restored ${restoreRes.value.restoredFiles.length} file(s) from ${snapId}\n`,
        );
      }
    }
  };

  const onSigTerm = (): void => {
    hitTimeout = true;
    stopReason = "timeout";
    agent.abort();
    runVfsWipeoutRecovery("sigterm");
    if (lspManager !== undefined) {
      void lspManager.disposeAll();
    }
    setTimeout(() => {
      process.exit(143);
    }, 500).unref();
  };

  const onSigInt = (): void => {
    agent.abort();
    runVfsWipeoutRecovery("sigint");
    if (lspManager !== undefined) {
      void lspManager.disposeAll();
    }
    setTimeout(() => {
      process.exit(130);
    }, 500).unref();
  };

  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  onDeadlineExpired = () => {
    hitTimeout = true;
    stopReason = "timeout";
    agent.abort();
  };
  if (deadlineController.isExpired()) {
    onDeadlineExpired();
  }

  let exitCode = 0;
  try {
    await agent.prompt(effectivePrompt);

    // Post-turn continuation & pre-stop verification loop:
    // 1. Length-limit continuation (max 4 retries)
    // 2. Live OpenProblems pre-stop check with separate warning (max 1) and hard-error (max 2) budgets
    // 3. 1-shot zero-edit post-pre-block hallucination guard (max 1 nudge)
    // 4. Empty-assistant-stop auto-continue when dirty edits or blocked attempts exist (max 2 retries)
    let lengthRetries = 0;
    const MAX_LENGTH_RETRIES = 4;
    let preStopWarningNudges = 0;
    const MAX_PRE_STOP_WARNING_NUDGES = DEFAULT_MAX_WARNING_NUDGES;
    let preStopErrorNudges = 0;
    const MAX_PRE_STOP_ERROR_NUDGES = DEFAULT_MAX_ERROR_NUDGES;
    let zeroEditPreBlockNudges = 0;
    const MAX_ZERO_EDIT_PRE_BLOCK_NUDGES = 1;
    let emptyStopRetries = 0;
    const MAX_EMPTY_STOP_RETRIES = 2;

    while (!hitTimeout && !hitMaxTurns && !hitLoopGuard) {
      if (stopReason === "length" && lengthRetries < MAX_LENGTH_RETRIES) {
        lengthRetries += 1;
        // Bump maxTokens on continuation so the model cannot loop on the same ceiling
        const bumpedMaxTokens = Math.max(currentMaxTokens, 24_576);
        if (bumpedMaxTokens !== currentMaxTokens) {
          currentMaxTokens = bumpedMaxTokens;
          agent.state.model = { ...model, maxTokens: bumpedMaxTokens };
        }
        if (options.json) {
          emitJsonLine({
            type: "length_continue",
            attempt: lengthRetries,
            turns,
            bumpedMaxTokens,
          });
        }
        await agent.prompt(
          "Your previous response hit the output length limit before invoking a tool. Keep reasoning brief and immediately execute the next tool call or edit now.",
        );
        continue;
      }

      if (stopReason !== "stop") {
        break;
      }

      const hasCommittedChanges =
        vfs !== undefined ? vfs.hasCommittedChanges() : editCalls > 0;
      const hasActiveDeltaSession = ideBus.getDeltaSession() !== null;
      const canCheckProblems =
        (options.modules.size > 0 || hasActiveDeltaSession) &&
        (preStopWarningNudges < MAX_PRE_STOP_WARNING_NUDGES ||
          preStopErrorNudges < MAX_PRE_STOP_ERROR_NUDGES);
      const deltaReadiness = hasActiveDeltaSession ? ideBus.evaluateDeltaStopReadiness() : null;
      const preStopEval = canCheckProblems ? ideBus.evaluatePreStopProblems() : null;
      const openProblemsPanel = preStopEval?.panel ?? null;
      const openProblemFiles = preStopEval?.problemFiles ?? [];

      const action = decidePreStopAction({
        stopReason,
        hitTimeout,
        hitMaxTurns,
        hitLoopGuard,
        ideModulesEnabled: options.modules.size > 0 || hasActiveDeltaSession,
        preStopProblemNudges: preStopWarningNudges + preStopErrorNudges,
        maxPreStopProblemNudges: MAX_PRE_STOP_WARNING_NUDGES + MAX_PRE_STOP_ERROR_NUDGES,
        preStopWarningNudges,
        maxPreStopWarningNudges: MAX_PRE_STOP_WARNING_NUDGES,
        preStopErrorNudges,
        maxPreStopErrorNudges: MAX_PRE_STOP_ERROR_NUDGES,
        ...(preStopEval !== null ? { openProblemsSeverity: preStopEval.severity } : {}),
        zeroEditPreBlockNudges,
        maxZeroEditPreBlockNudges: MAX_ZERO_EDIT_PRE_BLOCK_NUDGES,
        emptyStopRetries,
        maxEmptyStopRetries: MAX_EMPTY_STOP_RETRIES,
        preBlockedCalls,
        hasCommittedChanges,
        lastTurnText,
        lastTurnToolCalls,
        openProblemsPanel,
        openProblemFiles,
      });

      const isDeltaNudge =
        action.tag === "OpenProblemsNudge" &&
        deltaReadiness !== null &&
        (!deltaReadiness.allowStop ||
          action.panel.includes("DELTA001") ||
          action.panel.includes("DELTA002"));
      if (isDeltaNudge) {
        deltaPreStopNudges += 1;
      }
      if (deltaReadiness !== null && options.json) {
        emitJsonLine(
          formatDeltaStopReadinessTelemetry(deltaReadiness, "pre_stop", deltaPreStopNudges),
        );
      }

      if (action.tag === "Done") {
        break;
      }
      if (action.tag === "OpenProblemsNudge") {
        if (action.severity === "error") {
          preStopErrorNudges += 1;
        } else {
          preStopWarningNudges += 1;
        }
        pushHints += 1;
        loopGuardState = clearReadHistoryForPaths(loopGuardState, action.problemFiles);
        loopGuardState = resetVerificationCallsForNudge(loopGuardState);
        if (options.json) {
          emitJsonLine({
            type: "ide_open_problems_nudge",
            attempt: preStopWarningNudges + preStopErrorNudges,
            severity: action.severity,
            warningNudges: preStopWarningNudges,
            errorNudges: preStopErrorNudges,
            unresolvedCount: preStopEval?.unresolvedCount ?? ideBus.getOpenProblemsCount(),
            formatted: action.panel,
          });
        }
        await agent.prompt(action.panel);
        continue;
      }
      if (action.tag === "ZeroEditAfterPreBlockNudge") {
        zeroEditPreBlockNudges += 1;
        pushHints += 1;
        loopGuardState = resetVerificationCallsForNudge(loopGuardState);
        if (options.json) {
          emitJsonLine({
            type: "ide_zero_edit_preblock_nudge",
            attempt: zeroEditPreBlockNudges,
            preBlockedCalls,
            formatted: action.prompt,
          });
        }
        await agent.prompt(action.prompt);
        continue;
      }
      if (action.tag === "EmptyStopContinue") {
        emptyStopRetries += 1;
        loopGuardState = resetVerificationCallsForNudge(loopGuardState);
        if (options.json) {
          emitJsonLine({
            type: "empty_stop_continue",
            attempt: emptyStopRetries,
            turns,
            hasCommittedChanges,
            preBlockedCalls,
          });
        }
        await agent.prompt(action.prompt);
        continue;
      }
    }

    if (hitTimeout) {
      exitCode = 124;
    } else if (hitLoopGuard) {
      exitCode = 0;
    } else if (stopReason === "error") {
      exitCode = 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stopReason = hitTimeout ? "timeout" : hitLoopGuard ? "loop_guard" : "error";
    exitCode = hitTimeout ? 124 : hitLoopGuard ? 0 : 1;
    if (!hitLoopGuard) {
      if (options.json) {
        emitJsonLine({ type: "error", message: msg });
      } else {
        process.stderr.write(`Error: ${msg}\n`);
      }
    }
  } finally {
    deadlineController.dispose();
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
    runVfsWipeoutRecovery("finally");
    const finalDeltaReadiness = ideBus.evaluateDeltaStopReadiness();
    if (finalDeltaReadiness !== null && options.json) {
      emitJsonLine(
        formatDeltaStopReadinessTelemetry(finalDeltaReadiness, "final", deltaPreStopNudges),
      );
    }
    const deltaFinalPotential =
      finalDeltaReadiness !== null
        ? finalDeltaReadiness.remainingRequirements.length +
          2 * finalDeltaReadiness.extraDivergences.length
        : null;
    const deltaFinalTrend = finalDeltaReadiness !== null ? finalDeltaReadiness.trend : null;
    const deltaConverged = finalDeltaReadiness !== null ? finalDeltaReadiness.allowStop : null;

    releaseGraph?.();
    ideBus.dispose();
    if (lspManager !== undefined) {
      await lspManager.disposeAll();
    }

    const wallSec = Number(((Date.now() - startedAtMs) / 1000).toFixed(3));
    const backoffWaitSec = Number((backoffWaitMs / 1000).toFixed(3));
    const finalStopReason = hitTimeout
      ? "timeout"
      : hitLoopGuard
        ? "loop_guard"
        : hitMaxTurns
          ? "max_turns"
          : stopReason;
    const cacheHitRatePct =
      inputTokens > 0 ? Number(((100 * cacheReadTokens) / inputTokens).toFixed(2)) : 0;
    const metrics: AgentRunMetrics = {
      toolCalls,
      editCalls,
      shellCalls,
      pushHints,
      tsHints,
      impactHints,
      archHints,
      shellHints,
      mapHints,
      inspectHints,
      preBlockedCalls,
      inputTokens,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRatePct,
      outputTokens,
      costUsd: Number(costUsd.toFixed(6)),
      compactedBashCalls,
      compactedBytesSaved,
      dedupedReads: readCacheState.dedupedCount,
      readCacheBytesSaved: readCacheState.bytesSaved,
      wallSec,
      backoffWaitMs,
      backoffWaitSec,
      backoffRetryCount,
      turns,
      stopReason: finalStopReason,
      deltaMode,
      deltaAllowedFiles,
      deltaReqCount,
      deltaCheckpoints,
      deltaPreStopNudges,
      deltaInitialPotential,
      deltaFinalPotential,
      deltaFinalTrend,
      deltaConverged,
    };

    if (options.json) {
      emitJsonLine({ type: "metrics", ...metrics });
    } else {
      if (lastAssistantText.length > 0) {
        process.stdout.write(`${lastAssistantText}\n`);
      }
      process.stderr.write(
        `Done (${finalStopReason}): turns=${turns} toolCalls=${toolCalls} pushHints=${pushHints} tokens=${inputTokens}+${outputTokens} wallSec=${wallSec} backoffWaitSec=${backoffWaitSec} backoffRetryCount=${backoffRetryCount}\n`,
      );
    }
  }

  return exitCode;
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("cli.ts") ||
    process.argv[1].endsWith("cli.mjs") ||
    (process.argv[1].includes("aileron-agent") && process.argv[1].endsWith(".mjs")));

if (isMain) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
