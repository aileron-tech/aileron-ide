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
} from "@mariozechner/pi-ai";
import { Err, Ok, type Result } from "../../aileron-ide/src/result.ts";

export const DEFAULT_STREAM_TTFT_TIMEOUT_MS = 180_000;
export const DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS;
export const DEFAULT_STREAM_MAX_RETRIES = 2;
export const DEFAULT_STREAM_BACKOFF_SCHEDULE_MS: readonly number[] = [1000, 3000];
export const DEFAULT_MAX_BACKOFF_DELAY_MS = 120_000;
export const DEFAULT_RATE_LIMIT_JITTER_RATIO = 0.1;
const MIN_REMAINING_ATTEMPT_BUDGET_MS = 1000;

export type StreamRetryReason = "idle_timeout" | "transient_error";
export type StreamTimeoutPhase = "ttft" | "chunk_idle";

export type RateLimitHeaderSource =
  | "retry-after"
  | "x-ratelimit-reset-requests"
  | "x-ratelimit-reset-tokens";

export type RateLimitHeaderParseError =
  | { readonly kind: "MissingHeaders" }
  | {
      readonly kind: "InvalidHeaderValue";
      readonly header: RateLimitHeaderSource;
      readonly raw: string;
    };

export interface RateLimitResetHint {
  readonly delayMs: number;
  readonly source: RateLimitHeaderSource;
  readonly rawValue: string;
}

export type HeaderBag =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface AdaptiveBackoffOptions {
  readonly maxBackoffMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

export interface StreamStallRetryEvent {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly reason: StreamRetryReason;
  readonly timeoutPhase?: StreamTimeoutPhase;
  readonly detail: string;
  readonly backoffMs: number;
  readonly idleTimeoutMs: number;
  readonly receivedEvents: number;
  readonly statusCode?: number;
  readonly rateLimitSource?: RateLimitHeaderSource;
  readonly retryAfterMs?: number;
}

export interface StreamBackoffEvent {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly reason: StreamRetryReason;
  readonly statusCode?: number;
  readonly plannedMs: number;
  readonly sleepMs: number;
  readonly cumulativeBackoffWaitMs: number;
  readonly aborted: boolean;
}

export interface AdjustableDeadlineState {
  readonly startedAtMs: number;
  readonly baseTimeoutMs: number;
  readonly maxExtensionMs: number;
  readonly accumulatedBackoffMs: number;
  readonly inFlightBackoffMs: number;
}

export interface AdjustableDeadlineController {
  readonly getState: () => AdjustableDeadlineState;
  readonly getRemainingBudgetMs: (nowMs?: number) => number;
  readonly getRemainingExtensionMs: () => number;
  readonly getAccumulatedBackoffMs: () => number;
  readonly beginBackoff: (plannedSleepMs: number) => void;
  readonly completeBackoff: (actualSleepMs: number) => void;
  readonly cancelInFlightBackoff: () => void;
  readonly isExpired: () => boolean;
  readonly dispose: () => void;
}

export interface StreamResilienceOptions {
  readonly streamTtftTimeoutMs?: number;
  readonly streamChunkIdleTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly backoffScheduleMs?: readonly number[];
  readonly maxBackoffMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
  readonly getRemainingBudgetMs?: () => number;
  readonly getRemainingBackoffExtensionMs?: () => number;
  readonly onToolDelta?: (name:string, args:Readonly<{path?:unknown;oldText?:unknown;newText?:unknown;content?:unknown}>, id:string) => void;
  readonly onRetry?: (event: StreamStallRetryEvent) => void;
  readonly onBackoffStart?: (plannedSleepMs: number, event: StreamStallRetryEvent) => void;
  readonly onBackoffComplete?: (event: StreamBackoffEvent) => void;
  readonly now?: () => number;
}

const MAX_SET_TIMEOUT_MS = 2_147_483_647;

/**
 * Create an immutable wall-clock deadline tracker that can exclude retry backoff
 * sleep from the agent's execution budget up to `maxExtensionMs` (default: `baseTimeoutMs`,
 * capping total wall-clock time at 2x `baseTimeoutMs`).
 */
export function createAdjustableDeadline(
  startedAtMs: number,
  baseTimeoutMs: number,
  maxExtensionMs: number = baseTimeoutMs,
): AdjustableDeadlineState {
  const safeBaseMs = Number.isFinite(baseTimeoutMs) ? Math.max(0, Math.floor(baseTimeoutMs)) : 0;
  const safeMaxExtMs = Number.isFinite(maxExtensionMs)
    ? Math.max(0, Math.floor(maxExtensionMs))
    : safeBaseMs;
  return {
    startedAtMs,
    baseTimeoutMs: safeBaseMs,
    maxExtensionMs: safeMaxExtMs,
    accumulatedBackoffMs: 0,
    inFlightBackoffMs: 0,
  };
}

export function getEffectiveExtensionMs(state: AdjustableDeadlineState): number {
  return Math.min(state.accumulatedBackoffMs + state.inFlightBackoffMs, state.maxExtensionMs);
}

export function getCommittedExtensionMs(state: AdjustableDeadlineState): number {
  return Math.min(state.accumulatedBackoffMs, state.maxExtensionMs);
}

export function getRemainingExtensionMs(state: AdjustableDeadlineState): number {
  return Math.max(0, state.maxExtensionMs - state.accumulatedBackoffMs);
}

export function getDeadlineMs(state: AdjustableDeadlineState): number {
  return state.startedAtMs + state.baseTimeoutMs + getEffectiveExtensionMs(state);
}

export function getRemainingBudgetMs(state: AdjustableDeadlineState, nowMs: number): number {
  return Math.max(0, getDeadlineMs(state) - nowMs);
}

export function beginBackoffWait(
  state: AdjustableDeadlineState,
  plannedSleepMs: number,
): AdjustableDeadlineState {
  const safePlanned = Number.isFinite(plannedSleepMs) ? Math.max(0, Math.floor(plannedSleepMs)) : 0;
  return {
    ...state,
    inFlightBackoffMs: safePlanned,
  };
}

export function completeBackoffWait(
  state: AdjustableDeadlineState,
  actualSleepMs: number,
): AdjustableDeadlineState {
  const safeActual = Number.isFinite(actualSleepMs) ? Math.max(0, Math.floor(actualSleepMs)) : 0;
  return {
    ...state,
    accumulatedBackoffMs: state.accumulatedBackoffMs + safeActual,
    inFlightBackoffMs: 0,
  };
}

export function cancelInFlightBackoff(state: AdjustableDeadlineState): AdjustableDeadlineState {
  if (state.inFlightBackoffMs === 0) {
    return state;
  }
  return {
    ...state,
    inFlightBackoffMs: 0,
  };
}

export function createAdjustableDeadlineController(params: {
  readonly baseTimeoutMs: number;
  readonly maxExtensionMs?: number;
  readonly startedAtMs?: number;
  readonly now?: () => number;
  readonly onTimeout: () => void;
}): AdjustableDeadlineController {
  const nowFn = params.now ?? Date.now;
  const startedAtMs = params.startedAtMs ?? nowFn();
  let state = createAdjustableDeadline(startedAtMs, params.baseTimeoutMs, params.maxExtensionMs);
  let expired = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearCurrentTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = (): void => {
    clearCurrentTimer();
    if (disposed || expired) {
      return;
    }
    const remainingMs = getDeadlineMs(state) - nowFn();
    if (remainingMs <= 0) {
      expired = true;
      params.onTimeout();
      return;
    }
    const delayMs = Math.min(remainingMs, MAX_SET_TIMEOUT_MS);
    timer = setTimeout(() => {
      timer = null;
      if (disposed || expired) {
        return;
      }
      if (getDeadlineMs(state) - nowFn() > 0) {
        arm();
        return;
      }
      expired = true;
      params.onTimeout();
    }, delayMs);
  };

  arm();

  return {
    getState: () => state,
    getRemainingBudgetMs: (nowMs?: number) => getRemainingBudgetMs(state, nowMs ?? nowFn()),
    getRemainingExtensionMs: () => getRemainingExtensionMs(state),
    getAccumulatedBackoffMs: () => state.accumulatedBackoffMs,
    beginBackoff: (plannedSleepMs: number) => {
      state = beginBackoffWait(state, plannedSleepMs);
      arm();
    },
    completeBackoff: (actualSleepMs: number) => {
      state = completeBackoffWait(state, actualSleepMs);
      arm();
    },
    cancelInFlightBackoff: () => {
      state = cancelInFlightBackoff(state);
      arm();
    },
    isExpired: () => expired,
    dispose: () => {
      disposed = true;
      clearCurrentTimer();
    },
  };
}

type AttemptOutcome =
  | {
      readonly tag: "Done";
      readonly events: readonly AssistantMessageEvent[];
      readonly message: AssistantMessage;
    }
  | {
      readonly tag: "StallTimeout";
      readonly phase: StreamTimeoutPhase;
      readonly idleMs: number;
      readonly receivedEvents: number;
    }
  | {
      readonly tag: "OuterAborted";
    }
  | {
      readonly tag: "StreamError";
      readonly errorMessage: string;
      readonly statusCode?: number;
      readonly rateLimitHint?: RateLimitResetHint;
      readonly receivedEvents: number;
      readonly errorEvent?: Extract<AssistantMessageEvent, { readonly type: "error" }>;
    };

const NON_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
  400, 401, 402, 403, 404, 405, 422,
]);

const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set<number>([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529,
]);

const NON_RETRYABLE_MESSAGE_RE =
  /\b(?:invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|authentication\s+failed|permission\s+denied|insufficient[_\s-]?(?:quota|balance|credits|funds)|budget[_\s-]?exhausted|credit[_\s-]?(?:limit|balance|exhausted)|out\s+of\s+credits|billing|payment[_\s-]?required|bad\s+request|context[_\s-]?length|maximum\s+context\s+length|invalid\s+request|model\s+not\s+found)\b/i;

const TRANSIENT_ERROR_MESSAGE_RE =
  /\b(?:econnreset|etimedout|epipe|eai_again|enotfound|econnrefused|ehostunreach|enetunreach|und_err_socket|und_err_body_timeout|und_err_headers_timeout|und_err_connect_timeout|fetch\s+failed|network\s+error|socket\s+hang\s+up|terminated|premature\s+close|unexpected\s+end|stream\s+(?:closed|ended|aborted|stalled|timeout)|connection\s+(?:reset|closed|refused|timed\s+out)|timed?\s*out|overloaded|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|server\s+error|rate\s+limit|too\s+many\s+requests|temporarily\s+unavailable|try\s+again|unable\s+to\s+process\s+request|repeat\s+the\s+request\s+later)\b/i;

const STATUS_CODE_RE =
  /(?:\bstatus(?:\s*code)?\s*[:=]\s*|\bhttp(?:\/\d(?:\.\d)?)?\s+|\berror\s+|\b)([45]\d\d)\b/i;

function resolveTimeoutEnv(rawEnv: string | undefined, defaultMs: number): number {
  if (rawEnv === undefined) {
    return defaultMs;
  }
  const trimmed = rawEnv.trim();
  if (trimmed.length === 0) {
    return defaultMs;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultMs;
  }
  return Math.max(1000, Math.floor(parsed));
}

/**
 * Resolve per-turn TTFT (time-to-first-token) timeout from `AILERON_STREAM_TTFT_TIMEOUT_MS`
 * (default 180_000 ms so slow reasoning models do not false-stall before token 1).
 */
export function resolveStreamTtftTimeoutMs(
  rawEnv: string | undefined = process.env["AILERON_STREAM_TTFT_TIMEOUT_MS"],
): number {
  return resolveTimeoutEnv(rawEnv, DEFAULT_STREAM_TTFT_TIMEOUT_MS);
}

/**
 * Resolve inter-chunk idle timeout after token 1 from `AILERON_STREAM_IDLE_TIMEOUT_MS`
 * (default 60_000 ms).
 */
export function resolveStreamChunkIdleTimeoutMs(
  rawEnv: string | undefined = process.env["AILERON_STREAM_IDLE_TIMEOUT_MS"],
): number {
  return resolveTimeoutEnv(rawEnv, DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS);
}

/**
 * Resolve per-chunk stream idle timeout from `AILERON_STREAM_IDLE_TIMEOUT_MS` (default 60_000 ms).
 */
export function resolveStreamIdleTimeoutMs(
  rawEnv: string | undefined = process.env["AILERON_STREAM_IDLE_TIMEOUT_MS"],
): number {
  return resolveStreamChunkIdleTimeoutMs(rawEnv);
}

const PURE_NUMBER_RE = /^\d+(?:\.\d+)?$/;
const DURATION_FULL_RE = /^(?:\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h|d))+$/i;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
const HTTP_DATE_PREFIX_RE =
  /^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT/i;

/**
 * Parse a `Retry-After`, `x-ratelimit-reset-requests`, or `x-ratelimit-reset-tokens`
 * header value into milliseconds (seconds, duration strings like `1m30s` / `500ms`,
 * Unix epoch seconds, or RFC 7231 HTTP-date).
 */
export function parseRateLimitResetDurationMs(
  raw: string,
  nowMs: number = Date.now(),
): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (PURE_NUMBER_RE.test(trimmed)) {
    const parsed = Number.parseFloat(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return null;
    }
    if (parsed >= 1_000_000_000) {
      return Math.max(0, Math.ceil(parsed * 1000 - nowMs));
    }
    return Math.ceil(parsed * 1000);
  }

  if (DURATION_FULL_RE.test(trimmed)) {
    let totalMs = 0;
    DURATION_PART_RE.lastIndex = 0;
    let match = DURATION_PART_RE.exec(trimmed);
    while (match !== null) {
      const amount = Number.parseFloat(match[1] ?? "");
      const unit = (match[2] ?? "").toLowerCase();
      if (!Number.isFinite(amount) || amount < 0) {
        return null;
      }
      switch (unit) {
        case "ms":
          totalMs += amount;
          break;
        case "s":
          totalMs += amount * 1000;
          break;
        case "m":
          totalMs += amount * 60_000;
          break;
        case "h":
          totalMs += amount * 3_600_000;
          break;
        case "d":
          totalMs += amount * 86_400_000;
          break;
        default:
          return null;
      }
      match = DURATION_PART_RE.exec(trimmed);
    }
    return Math.ceil(totalMs);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil(dateMs - nowMs));
  }

  return null;
}

function readHeaderCaseInsensitive(headers: HeaderBag, name: string): string | undefined {
  if (headers instanceof Headers) {
    const val = headers.get(name);
    return val !== null ? val : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (typeof val === "string") {
      return val;
    }
    if (Array.isArray(val) && typeof val[0] === "string") {
      return val[0];
    }
  }
  return undefined;
}

/**
 * Parse provider rate-limit reset headers (`Retry-After`, `x-ratelimit-reset-requests`,
 * `x-ratelimit-reset-tokens`) into a typed `Result`.
 */
export function parseRateLimitResetHint(
  headers: HeaderBag | undefined,
  nowMs: number = Date.now(),
): Result<RateLimitHeaderParseError, RateLimitResetHint> {
  if (headers === undefined) {
    return Err({ kind: "MissingHeaders" });
  }

  let firstInvalid: { readonly header: RateLimitHeaderSource; readonly raw: string } | undefined;

  const retryAfterRaw = readHeaderCaseInsensitive(headers, "retry-after");
  if (retryAfterRaw !== undefined && retryAfterRaw.trim().length > 0) {
    const delayMs = parseRateLimitResetDurationMs(retryAfterRaw, nowMs);
    if (delayMs !== null) {
      return Ok({
        delayMs,
        source: "retry-after",
        rawValue: retryAfterRaw.trim(),
      });
    }
    firstInvalid = { header: "retry-after", raw: retryAfterRaw.trim() };
  }

  const resetHeaders: readonly RateLimitHeaderSource[] = [
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
  ];
  let bestResetHint: RateLimitResetHint | undefined;
  for (const headerName of resetHeaders) {
    const raw = readHeaderCaseInsensitive(headers, headerName);
    if (raw === undefined || raw.trim().length === 0) {
      continue;
    }
    const delayMs = parseRateLimitResetDurationMs(raw, nowMs);
    if (delayMs === null) {
      if (firstInvalid === undefined) {
        firstInvalid = { header: headerName, raw: raw.trim() };
      }
      continue;
    }
    if (bestResetHint === undefined || delayMs > bestResetHint.delayMs) {
      bestResetHint = {
        delayMs,
        source: headerName,
        rawValue: raw.trim(),
      };
    }
  }

  if (bestResetHint !== undefined) {
    return Ok(bestResetHint);
  }
  if (firstInvalid !== undefined) {
    return Err({
      kind: "InvalidHeaderValue",
      header: firstInvalid.header,
      raw: firstInvalid.raw,
    });
  }
  return Err({ kind: "MissingHeaders" });
}

function cleanHeaderFragmentFromMessage(raw: string): string {
  const trimmed = raw.trim();
  const dateMatch = HTTP_DATE_PREFIX_RE.exec(trimmed);
  if (dateMatch !== null) {
    return dateMatch[0];
  }
  const commaIdx = trimmed.indexOf(",");
  return (commaIdx >= 0 ? trimmed.slice(0, commaIdx) : trimmed).trim();
}

export function extractRateLimitHintFromErrorMessage(
  message: string,
  nowMs: number = Date.now(),
): Result<RateLimitHeaderParseError, RateLimitResetHint> {
  const extracted: Record<string, string> = {};
  const patterns: readonly (readonly [RateLimitHeaderSource, RegExp])[] = [
    ["retry-after", /\bretry-after\s*[:=]\s*([^\r\n;)]+)/i],
    ["x-ratelimit-reset-requests", /\bx-ratelimit-reset-requests\s*[:=]\s*([^\r\n;)]+)/i],
    ["x-ratelimit-reset-tokens", /\bx-ratelimit-reset-tokens\s*[:=]\s*([^\r\n;)]+)/i],
  ];
  let foundAny = false;
  for (const [headerName, regex] of patterns) {
    const match = regex.exec(message);
    if (match?.[1] !== undefined) {
      const cleaned = cleanHeaderFragmentFromMessage(match[1]);
      if (cleaned.length > 0) {
        extracted[headerName] = cleaned;
        foundAny = true;
      }
    }
  }
  if (!foundAny) {
    return Err({ kind: "MissingHeaders" });
  }
  return parseRateLimitResetHint(extracted, nowMs);
}

function isHeaderBagCandidate(value: unknown): value is HeaderBag {
  if (value instanceof Headers) {
    return true;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractHeadersFromUnknown(err: unknown): HeaderBag | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const rec = err as Readonly<Record<string, unknown>>;
  if (isHeaderBagCandidate(rec["headers"])) {
    return rec["headers"];
  }
  const response = rec["response"];
  if (typeof response === "object" && response !== null) {
    const respRec = response as Readonly<Record<string, unknown>>;
    if (isHeaderBagCandidate(respRec["headers"])) {
      return respRec["headers"];
    }
  }
  const cause = rec["cause"];
  if (typeof cause === "object" && cause !== null && cause !== err) {
    const causeRec = cause as Readonly<Record<string, unknown>>;
    if (isHeaderBagCandidate(causeRec["headers"])) {
      return causeRec["headers"];
    }
  }
  return undefined;
}

/**
 * Compute adaptive retry backoff honoring provider rate-limit reset hints with bounded
 * positive jitter and a safe upper cap (`DEFAULT_MAX_BACKOFF_DELAY_MS`).
 */
export function computeAdaptiveBackoffMs(
  scheduledBackoffMs: number,
  rateLimitHint: RateLimitResetHint | undefined,
  options: AdaptiveBackoffOptions = {},
): number {
  const maxBackoffMs = Math.max(
    0,
    Math.floor(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_DELAY_MS),
  );
  const randFn = options.random ?? Math.random;
  const clampedRand = (): number => {
    const r = randFn();
    if (!Number.isFinite(r)) {
      return 0;
    }
    return Math.min(1, Math.max(0, r));
  };

  if (rateLimitHint !== undefined) {
    const baseMs = Math.max(0, Math.floor(rateLimitHint.delayMs));
    const jitterRatio = Math.max(0, options.jitterRatio ?? DEFAULT_RATE_LIMIT_JITTER_RATIO);
    const jitterWindowMs =
      jitterRatio > 0 ? Math.min(1000, Math.ceil(Math.max(baseMs, 100) * jitterRatio)) : 0;
    const jitterMs = jitterWindowMs > 0 ? Math.round(clampedRand() * jitterWindowMs) : 0;
    return Math.min(maxBackoffMs, baseMs + jitterMs);
  }

  const baseScheduledMs = Math.max(0, Math.floor(scheduledBackoffMs));
  if (options.jitterRatio !== undefined && options.jitterRatio > 0) {
    const jitterWindowMs = Math.ceil(baseScheduledMs * options.jitterRatio);
    const jitterMs = Math.round(clampedRand() * jitterWindowMs);
    return Math.min(maxBackoffMs, baseScheduledMs + jitterMs);
  }
  return Math.min(maxBackoffMs, baseScheduledMs);
}

function extractStatusCodeFromUnknown(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null) {
    const rec = err as Readonly<Record<string, unknown>>;
    for (const key of ["status", "statusCode", "code"]) {
      const val = rec[key];
      if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) {
        return val;
      }
    }
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const match = STATUS_CODE_RE.exec(msg);
  if (match?.[1] !== undefined) {
    const code = Number(match[1]);
    if (Number.isInteger(code)) {
      return code;
    }
  }
  return undefined;
}

/**
 * Pure classifier distinguishing transient stream/network/5xx/429 errors (retryable)
 * from client/auth/billing 4xx errors (400/401/402/403/404/422 - NEVER retried).
 */
export function isTransientStreamError(errorMessage: string, statusCode?: number): boolean {
  const effectiveStatus = statusCode ?? extractStatusCodeFromUnknown(errorMessage);
  if (effectiveStatus !== undefined) {
    if (NON_RETRYABLE_STATUS_CODES.has(effectiveStatus)) {
      return false;
    }
    if (RETRYABLE_STATUS_CODES.has(effectiveStatus) || (effectiveStatus >= 500 && effectiveStatus <= 599)) {
      return true;
    }
    if (effectiveStatus >= 400 && effectiveStatus < 500) {
      return false;
    }
  }

  if (NON_RETRYABLE_MESSAGE_RE.test(errorMessage)) {
    return false;
  }
  return TRANSIENT_ERROR_MESSAGE_RE.test(errorMessage);
}

function buildErrorAssistantMessage(
  model: Model<Api>,
  stopReason: "error" | "aborted",
  errorMessage: string,
): AssistantMessage {
  return {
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
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * Non-blocking sleep that resolves `true` when the timer completes or `false`
 * immediately if `signal` aborts.
 */
export function sleep(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (delayMs <= 0) {
    return Promise.resolve(!(signal?.aborted ?? false));
  }
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wrap a `StreamFn` with non-blocking minimum-interval request pacing that honors
 * `AbortSignal` cancellation without blocking the JS event loop.
 */
export function createMinIntervalStreamFn(
  innerStreamFn: StreamFn,
  minIntervalMs: number,
  nowFn: () => number = Date.now,
): StreamFn {
  const safeIntervalMs = Number.isFinite(minIntervalMs)
    ? Math.max(0, Math.floor(minIntervalMs))
    : 0;
  if (safeIntervalMs <= 0) {
    return innerStreamFn;
  }
  let lastApiRequestAt = 0;
  return async (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): Promise<AssistantMessageEventStream> => {
    const now = nowFn();
    const waitMs = Math.max(0, lastApiRequestAt + safeIntervalMs - now);
    lastApiRequestAt = now + waitMs;
    if (waitMs > 0) {
      const completed = await sleep(waitMs, options?.signal);
      if (!completed) {
        throw new Error("Request was aborted");
      }
    }
    return innerStreamFn(model, context, options);
  };
}

type NextRaceResult =
  | { readonly tag: "Item"; readonly result: IteratorResult<AssistantMessageEvent, unknown> }
  | { readonly tag: "IdleTimeout" }
  | { readonly tag: "OuterAborted" }
  | { readonly tag: "Throw"; readonly error: unknown };

function raceWithIdleTimeout<T>(
  operation: Promise<T>,
  idleTimeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<
  | { readonly tag: "Ok"; readonly value: T }
  | { readonly tag: "IdleTimeout" }
  | { readonly tag: "OuterAborted" }
  | { readonly tag: "Throw"; readonly error: unknown }
> {
  if (outerSignal?.aborted) {
    return Promise.resolve({ tag: "OuterAborted" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    };
    const onOuterAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tag: "OuterAborted" });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tag: "IdleTimeout" });
    }, idleTimeoutMs);
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ tag: "Ok", value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ tag: "Throw", error });
      },
    );
  });
}

function isFirstTokenContentEvent(event: AssistantMessageEvent): boolean {
  return (
    event.type === "text_start" ||
    event.type === "text_delta" ||
    event.type === "text_end" ||
    event.type === "thinking_start" ||
    event.type === "thinking_delta" ||
    event.type === "thinking_end" ||
    event.type === "toolcall_start" ||
    event.type === "toolcall_delta" ||
    event.type === "toolcall_end"
  );
}

function resolveRateLimitHintForFailure(
  err: unknown,
  capturedHeaders: HeaderBag | undefined,
  errorMessage: string,
  nowMs: number,
): RateLimitResetHint | undefined {
  const errHeaders = extractHeadersFromUnknown(err);
  if (errHeaders !== undefined) {
    const parsed = parseRateLimitResetHint(errHeaders, nowMs);
    if (parsed.tag === "Ok") {
      return parsed.value;
    }
  }
  if (capturedHeaders !== undefined) {
    const parsed = parseRateLimitResetHint(capturedHeaders, nowMs);
    if (parsed.tag === "Ok") {
      return parsed.value;
    }
  }
  const fromMsg = extractRateLimitHintFromErrorMessage(errorMessage, nowMs);
  return fromMsg.tag === "Ok" ? fromMsg.value : undefined;
}

async function runSingleAttempt(
  innerStreamFn: StreamFn,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  attemptTtftTimeoutMs: number,
  attemptChunkIdleTimeoutMs: number,
  onToolDelta: StreamResilienceOptions["onToolDelta"],
  nowFn: () => number,
): Promise<AttemptOutcome> {
  const outerSignal = options?.signal;
  if (outerSignal?.aborted) {
    return { tag: "OuterAborted" };
  }

  const attemptController = new AbortController();
  const forwardOuterAbort = (): void => {
    if (!attemptController.signal.aborted) {
      attemptController.abort(outerSignal?.reason);
    }
  };
  outerSignal?.addEventListener("abort", forwardOuterAbort, { once: true });

  let receivedEvents = 0;
  let hasReceivedFirstToken = false;
  let capturedResponseStatus: number | undefined;
  let capturedResponseHeaders: Readonly<Record<string, string>> | undefined;
  let iterator: AsyncIterator<AssistantMessageEvent> | null = null;
  const ttftDeadlineMs = nowFn() + attemptTtftTimeoutMs;

  try {
    const userOnResponse = options?.onResponse;
    const attemptOptions: SimpleStreamOptions = {
      ...(options ?? {}),
      signal: attemptController.signal,
      onResponse: async (response, m) => {
        capturedResponseStatus = response.status;
        capturedResponseHeaders = response.headers;
        if (userOnResponse !== undefined) {
          await userOnResponse(response, m);
        }
      },
    };

    const openRace = await raceWithIdleTimeout(
      Promise.resolve(innerStreamFn(model, context, attemptOptions)),
      attemptTtftTimeoutMs,
      outerSignal,
    );

    if (openRace.tag === "OuterAborted") {
      forwardOuterAbort();
      return { tag: "OuterAborted" };
    }
    if (openRace.tag === "IdleTimeout") {
      attemptController.abort(new Error(`stream_ttft_timeout:${attemptTtftTimeoutMs}ms`));
      return {
        tag: "StallTimeout",
        phase: "ttft",
        idleMs: attemptTtftTimeoutMs,
        receivedEvents,
      };
    }
    if (openRace.tag === "Throw") {
      const err = openRace.error;
      if (outerSignal?.aborted) {
        return { tag: "OuterAborted" };
      }
      const msg = err instanceof Error ? err.message : String(err);
      const statusCode =
        extractStatusCodeFromUnknown(err) ??
        (capturedResponseStatus !== undefined && capturedResponseStatus >= 400
          ? capturedResponseStatus
          : undefined);
      const rateLimitHint = resolveRateLimitHintForFailure(
        err,
        capturedResponseHeaders,
        msg,
        nowFn(),
      );
      return {
        tag: "StreamError",
        errorMessage: msg,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(rateLimitHint !== undefined ? { rateLimitHint } : {}),
        receivedEvents,
      };
    }

    const innerStream = openRace.value;
    iterator = innerStream[Symbol.asyncIterator]();
    const bufferedEvents: AssistantMessageEvent[] = [];

    while (true) {
      const activePhase: StreamTimeoutPhase = hasReceivedFirstToken ? "chunk_idle" : "ttft";
      let stepTimeoutMs: number;
      if (hasReceivedFirstToken) {
        stepTimeoutMs = attemptChunkIdleTimeoutMs;
      } else {
        const remainingTtftMs = ttftDeadlineMs - nowFn();
        if (remainingTtftMs <= 0) {
          attemptController.abort(new Error(`stream_ttft_timeout:${attemptTtftTimeoutMs}ms`));
          void iterator.return?.().catch(() => {});
          return {
            tag: "StallTimeout",
            phase: "ttft",
            idleMs: attemptTtftTimeoutMs,
            receivedEvents,
          };
        }
        stepTimeoutMs = remainingTtftMs;
      }

      const nextRace = await raceWithIdleTimeout(
        iterator.next(),
        stepTimeoutMs,
        outerSignal,
      );

      const mapped: NextRaceResult =
        nextRace.tag === "Ok"
          ? { tag: "Item", result: nextRace.value }
          : nextRace.tag === "IdleTimeout"
            ? { tag: "IdleTimeout" }
            : nextRace.tag === "OuterAborted"
              ? { tag: "OuterAborted" }
              : { tag: "Throw", error: nextRace.error };

      if (mapped.tag === "OuterAborted") {
        forwardOuterAbort();
        void iterator.return?.().catch(() => {});
        return { tag: "OuterAborted" };
      }

      if (mapped.tag === "IdleTimeout") {
        const reportedTimeoutMs =
          activePhase === "ttft" ? attemptTtftTimeoutMs : attemptChunkIdleTimeoutMs;
        attemptController.abort(
          new Error(`stream_${activePhase}_timeout:${reportedTimeoutMs}ms`),
        );
        void iterator.return?.().catch(() => {});
        return {
          tag: "StallTimeout",
          phase: activePhase,
          idleMs: reportedTimeoutMs,
          receivedEvents,
        };
      }

      if (mapped.tag === "Throw") {
        const err = mapped.error;
        if (outerSignal?.aborted) {
          return { tag: "OuterAborted" };
        }
        const msg = err instanceof Error ? err.message : String(err);
        const statusCode =
          extractStatusCodeFromUnknown(err) ??
          (capturedResponseStatus !== undefined && capturedResponseStatus >= 400
            ? capturedResponseStatus
            : undefined);
        const rateLimitHint = resolveRateLimitHintForFailure(
          err,
          capturedResponseHeaders,
          msg,
          nowFn(),
        );
        return {
          tag: "StreamError",
          errorMessage: msg,
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(rateLimitHint !== undefined ? { rateLimitHint } : {}),
          receivedEvents,
        };
      }

      if (mapped.result.done) {
        break;
      }

      const event = mapped.result.value;
      receivedEvents += 1;
      if (!hasReceivedFirstToken && isFirstTokenContentEvent(event)) {
        hasReceivedFirstToken = true;
      }
      // Give the editor a read-only preview. Retried tool calls stay in the attempt buffer.
      if(onToolDelta && event.type==="toolcall_delta"){
        const tool=event.partial.content[event.contentIndex];
        if(tool?.type==="toolCall" && (tool.name==="edit"||tool.name==="write")){
          try {onToolDelta(tool.name,tool.arguments,tool.id);}
          catch(error){process.stderr.write("IDE preview skipped: "+String(error)+"\n");}
        }
      }

      if (event.type === "done") {
        bufferedEvents.push(event);
        return { tag: "Done", events: bufferedEvents, message: event.message };
      }

      if (event.type === "error") {
        if (outerSignal?.aborted) {
          return { tag: "OuterAborted" };
        }
        const errMsg = event.error.errorMessage ?? `Stream terminated with reason '${event.reason}'`;
        const statusCode =
          extractStatusCodeFromUnknown(event.error) ??
          extractStatusCodeFromUnknown(errMsg) ??
          (capturedResponseStatus !== undefined && capturedResponseStatus >= 400
            ? capturedResponseStatus
            : undefined);
        const rateLimitHint = resolveRateLimitHintForFailure(
          event.error,
          capturedResponseHeaders,
          errMsg,
          nowFn(),
        );
        return {
          tag: "StreamError",
          errorMessage: errMsg,
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(rateLimitHint !== undefined ? { rateLimitHint } : {}),
          receivedEvents,
          errorEvent: event,
        };
      }

      bufferedEvents.push(event);
    }

    // Stream closed cleanly without emitting a `done` or `error` event -> check result() or treat as transient EOF
    const finalRace = await raceWithIdleTimeout(
      innerStream.result(),
      Math.min(attemptChunkIdleTimeoutMs, 5000),
      outerSignal,
    );
    if (finalRace.tag === "Ok") {
      const msg = finalRace.value;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        if (outerSignal?.aborted) {
          return { tag: "OuterAborted" };
        }
        const errMsg = msg.errorMessage ?? `Stream ended with stopReason '${msg.stopReason}'`;
        const statusCode =
          extractStatusCodeFromUnknown(msg) ??
          extractStatusCodeFromUnknown(errMsg) ??
          (capturedResponseStatus !== undefined && capturedResponseStatus >= 400
            ? capturedResponseStatus
            : undefined);
        const rateLimitHint = resolveRateLimitHintForFailure(
          msg,
          capturedResponseHeaders,
          errMsg,
          nowFn(),
        );
        return {
          tag: "StreamError",
          errorMessage: errMsg,
          ...(statusCode !== undefined ? { statusCode } : {}),
          ...(rateLimitHint !== undefined ? { rateLimitHint } : {}),
          receivedEvents,
        };
      }
      const nextReason: "stop" | "length" | "toolUse" =
        msg.stopReason === "toolUse"
          ? "toolUse"
          : msg.stopReason === "length"
            ? "length"
            : "stop";
      bufferedEvents.push({ type: "done", reason: nextReason, message: msg });
      return { tag: "Done", events: bufferedEvents, message: msg };
    }
    if (finalRace.tag === "OuterAborted") {
      return { tag: "OuterAborted" };
    }
    return {
      tag: "StreamError",
      errorMessage: "Stream ended unexpectedly without a terminal 'done' event",
      receivedEvents,
    };
  } finally {
    outerSignal?.removeEventListener("abort", forwardOuterAbort);
  }
}

/**
 * Wrap `streamSimple` (or any `StreamFn`) with a per-attempt `AbortController` linked to
 * the outer session `AbortSignal`, split TTFT (`AILERON_STREAM_TTFT_TIMEOUT_MS`, default 180_000 ms)
 * and post-first-token chunk-idle (`AILERON_STREAM_IDLE_TIMEOUT_MS`, default 60_000 ms) watchdog timers,
 * and bounded retries with adaptive `Retry-After` / `x-ratelimit-reset-*` backoff on stalls or
 * transient network/5xx/429 errors (failing immediately with 0 retries on 400/401/402/403).
 * Buffers attempt events until `done` so retries never corrupt downstream tool-call state.
 */
export function createResilientStreamFn(
  innerStreamFn: StreamFn,
  config: StreamResilienceOptions = {},
): StreamFn {
  const configuredChunkIdleTimeoutMs = Math.max(
    10,
    Math.floor(
      config.streamChunkIdleTimeoutMs ??
        config.idleTimeoutMs ??
        resolveStreamChunkIdleTimeoutMs(),
    ),
  );
  const configuredTtftTimeoutMs = Math.max(
    10,
    Math.floor(
      config.streamTtftTimeoutMs ??
        (config.idleTimeoutMs !== undefined && config.streamChunkIdleTimeoutMs === undefined
          ? config.idleTimeoutMs
          : resolveStreamTtftTimeoutMs()),
    ),
  );
  const maxRetries = Math.max(0, Math.floor(config.maxRetries ?? DEFAULT_STREAM_MAX_RETRIES));
  const backoffScheduleMs =
    config.backoffScheduleMs !== undefined && config.backoffScheduleMs.length > 0
      ? config.backoffScheduleMs
      : DEFAULT_STREAM_BACKOFF_SCHEDULE_MS;
  const maxBackoffMs = Math.max(
    0,
    Math.floor(config.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_DELAY_MS),
  );
  const nowFn = config.now ?? Date.now;
  let cumulativeBackoffWaitMs = 0;

  return async (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): Promise<AssistantMessageEventStream> => {
    const wrapped = new EventStream<AssistantMessageEvent, AssistantMessage>(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") return event.message;
        if (event.type === "error") return event.error;
        throw new Error(`Unexpected terminal event type: ${event.type}`);
      },
    );

    const outerSignal = options?.signal;

    void (async () => {
      let lastFailureMessage = "Stream failed";
      let lastErrorEvent: Extract<AssistantMessageEvent, { readonly type: "error" }> | undefined;

      for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
        if (outerSignal?.aborted) {
          const abortedMsg = buildErrorAssistantMessage(model, "aborted", "Request was aborted");
          wrapped.push({ type: "error", reason: "aborted", error: abortedMsg });
          wrapped.end(abortedMsg);
          return;
        }

        const remainingBeforeAttempt = config.getRemainingBudgetMs?.();
        if (remainingBeforeAttempt !== undefined && remainingBeforeAttempt <= 0) {
          const abortedMsg = buildErrorAssistantMessage(
            model,
            "aborted",
            "Session timeout budget exhausted",
          );
          wrapped.push({ type: "error", reason: "aborted", error: abortedMsg });
          wrapped.end(abortedMsg);
          return;
        }

        const attemptTtftTimeoutMs =
          remainingBeforeAttempt !== undefined
            ? Math.max(10, Math.min(configuredTtftTimeoutMs, remainingBeforeAttempt))
            : configuredTtftTimeoutMs;
        const attemptChunkIdleTimeoutMs =
          remainingBeforeAttempt !== undefined
            ? Math.max(10, Math.min(configuredChunkIdleTimeoutMs, remainingBeforeAttempt))
            : configuredChunkIdleTimeoutMs;

        const outcome = await runSingleAttempt(
          innerStreamFn,
          model,
          context,
          options,
          attemptTtftTimeoutMs,
          attemptChunkIdleTimeoutMs,
          config.onToolDelta,
          nowFn,
        );

        if (outcome.tag === "Done") {
          for (const ev of outcome.events) {
            wrapped.push(ev);
          }
          wrapped.end(outcome.message);
          return;
        }

        if (outcome.tag === "OuterAborted") {
          const abortedMsg = buildErrorAssistantMessage(model, "aborted", "Request was aborted");
          wrapped.push({ type: "error", reason: "aborted", error: abortedMsg });
          wrapped.end(abortedMsg);
          return;
        }

        let retryReason: StreamRetryReason | null = null;
        let timeoutPhase: StreamTimeoutPhase | undefined;
        let detail = "";
        let receivedEvents = 0;
        let retryStatusCode: number | undefined;
        let rateLimitHint: RateLimitResetHint | undefined;
        let reportedIdleTimeoutMs = attemptChunkIdleTimeoutMs;

        if (outcome.tag === "StallTimeout") {
          retryReason = "idle_timeout";
          timeoutPhase = outcome.phase;
          reportedIdleTimeoutMs = outcome.idleMs;
          detail =
            outcome.phase === "ttft"
              ? `No first stream token received for ${outcome.idleMs}ms`
              : `No stream chunks received for ${outcome.idleMs}ms`;
          receivedEvents = outcome.receivedEvents;
          lastFailureMessage = `Stream stalled (${detail})`;
          lastErrorEvent = undefined;
        } else {
          receivedEvents = outcome.receivedEvents;
          lastFailureMessage = outcome.errorMessage;
          lastErrorEvent = outcome.errorEvent;
          retryStatusCode = outcome.statusCode;
          if (isTransientStreamError(outcome.errorMessage, outcome.statusCode)) {
            retryReason = "transient_error";
            detail = outcome.errorMessage;
            rateLimitHint = outcome.rateLimitHint;
          }
        }

        const hasRetriesLeft = attempt <= maxRetries;
        if (retryReason === null || !hasRetriesLeft) {
          break;
        }

        const backoffIdx = Math.min(attempt - 1, backoffScheduleMs.length - 1);
        const scheduledBackoffMs = Math.max(0, backoffScheduleMs[backoffIdx] ?? 1000);
        const backoffMs = computeAdaptiveBackoffMs(scheduledBackoffMs, rateLimitHint, {
          maxBackoffMs,
          ...(config.jitterRatio !== undefined ? { jitterRatio: config.jitterRatio } : {}),
          ...(config.random !== undefined ? { random: config.random } : {}),
        });
        const availableExtensionMs = Math.max(0, config.getRemainingBackoffExtensionMs?.() ?? 0);
        const budgetCostOfBackoffMs = Math.max(0, backoffMs - availableExtensionMs);
        const remainingAfterAttempt = config.getRemainingBudgetMs?.();
        if (
          remainingAfterAttempt !== undefined &&
          remainingAfterAttempt <= budgetCostOfBackoffMs + MIN_REMAINING_ATTEMPT_BUDGET_MS
        ) {
          break;
        }

        const retryEvent: StreamStallRetryEvent = {
          attempt,
          maxRetries,
          reason: retryReason,
          ...(timeoutPhase !== undefined ? { timeoutPhase } : {}),
          detail,
          backoffMs,
          idleTimeoutMs: reportedIdleTimeoutMs,
          receivedEvents,
          ...(retryStatusCode !== undefined ? { statusCode: retryStatusCode } : {}),
          ...(rateLimitHint !== undefined
            ? {
                rateLimitSource: rateLimitHint.source,
                retryAfterMs: rateLimitHint.delayMs,
              }
            : {}),
        };

        config.onRetry?.(retryEvent);
        config.onBackoffStart?.(backoffMs, retryEvent);

        const sleepStartedAtMs = nowFn();
        const slept = await sleep(backoffMs, outerSignal);
        const rawElapsedMs = Math.max(0, Math.round(nowFn() - sleepStartedAtMs));
        const sleepMs = slept ? backoffMs : Math.min(backoffMs, rawElapsedMs);
        if (sleepMs > 0) {
          cumulativeBackoffWaitMs += sleepMs;
        }
        config.onBackoffComplete?.({
          attempt,
          maxRetries,
          reason: retryReason,
          ...(retryStatusCode !== undefined ? { statusCode: retryStatusCode } : {}),
          plannedMs: backoffMs,
          sleepMs,
          cumulativeBackoffWaitMs,
          aborted: !slept,
        });

        if (!slept) {
          const abortedMsg = buildErrorAssistantMessage(model, "aborted", "Request was aborted");
          wrapped.push({ type: "error", reason: "aborted", error: abortedMsg });
          wrapped.end(abortedMsg);
          return;
        }
      }

      if (lastErrorEvent !== undefined) {
        wrapped.push(lastErrorEvent);
        wrapped.end(lastErrorEvent.error);
        return;
      }

      const finalErr = buildErrorAssistantMessage(model, "error", lastFailureMessage);
      wrapped.push({ type: "error", reason: "error", error: finalErr });
      wrapped.end(finalErr);
    })();

    return wrapped;
  };
}
