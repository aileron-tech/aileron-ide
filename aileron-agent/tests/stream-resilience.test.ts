import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  EventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@mariozechner/pi-ai";
import {
  beginBackoffWait,
  cancelInFlightBackoff,
  completeBackoffWait,
  computeAdaptiveBackoffMs,
  createAdjustableDeadline,
  createAdjustableDeadlineController,
  createMinIntervalStreamFn,
  createResilientStreamFn,
  DEFAULT_MAX_BACKOFF_DELAY_MS,
  DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_TTFT_TIMEOUT_MS,
  extractRateLimitHintFromErrorMessage,
  getCommittedExtensionMs,
  getDeadlineMs,
  getEffectiveExtensionMs,
  getRemainingBudgetMs,
  getRemainingExtensionMs,
  isTransientStreamError,
  parseRateLimitResetDurationMs,
  parseRateLimitResetHint,
  resolveStreamChunkIdleTimeoutMs,
  resolveStreamIdleTimeoutMs,
  resolveStreamTtftTimeoutMs,
  sleep,
  type StreamBackoffEvent,
  type StreamStallRetryEvent,
} from "../src/stream-resilience.ts";

const TEST_MODEL: Model<Api> = {
  id: "deepseek-ai/DeepSeek-V4.1-Flash",
  name: "deepseek-ai/DeepSeek-V4.1-Flash",
  api: "openai-completions",
  provider: "nebius",
  baseUrl: "https://api.tokenfactory.nebius.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131_072,
  maxTokens: 16_384,
};

const EMPTY_CONTEXT: Context = { messages: [] };

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function createMockEventStream(): EventStream<AssistantMessageEvent, AssistantMessage> {
  return new EventStream<AssistantMessageEvent, AssistantMessage>(
    (event) => event.type === "done" || event.type === "error",
    (event) => {
      if (event.type === "done") return event.message;
      if (event.type === "error") return event.error;
      throw new Error(`Unexpected event: ${event.type}`);
    },
  );
}

/* REQ-ARCH-P1: Inspect partial arguments while the provider still holds the response open. */
it("exposes a completion cursor before the attempt can commit",async()=>{
  const inner=createMockEventStream();
  let signal!:()=>void;
  const seen=new Promise<void>(resolve=>{signal=resolve;});
  let prefix="";
  const stream=createResilientStreamFn(()=>inner,{
    onToolDelta:(name,args)=>{
      if(name==="edit" && typeof args.newText==="string")prefix=args.newText;
      signal();
    },
  });
  const result=await stream(TEST_MODEL,EMPTY_CONTEXT);
  const partial=makeAssistantMessage("");
  partial.content=[{type:"toolCall",id:"edit-1",name:"edit",arguments:{newText:"return store.fet"}}];
  inner.push({type:"toolcall_delta",contentIndex:0,delta:"fet",partial});
  await Promise.race([seen,Bun.sleep(1000)]);
  inner.push({type:"done",message:partial,reason:"stop"});
  inner.end(partial);
  expect(prefix).toBe("return store.fet");
  expect(await result.result()).toBe(partial);
});
describe("stream-resilience", () => {
  it("resolves split TTFT (180_000ms) and chunk-idle (60_000ms) timeouts from env", () => {
    expect(DEFAULT_STREAM_TTFT_TIMEOUT_MS).toBe(180_000);
    expect(DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBe(60_000);

    expect(resolveStreamTtftTimeoutMs(undefined)).toBe(180_000);
    expect(resolveStreamTtftTimeoutMs("")).toBe(180_000);
    expect(resolveStreamTtftTimeoutMs("invalid")).toBe(180_000);
    expect(resolveStreamTtftTimeoutMs("0")).toBe(180_000);
    expect(resolveStreamTtftTimeoutMs("240000")).toBe(240_000);
    expect(resolveStreamTtftTimeoutMs("500")).toBe(1000);

    expect(resolveStreamChunkIdleTimeoutMs(undefined)).toBe(60_000);
    expect(resolveStreamIdleTimeoutMs(undefined)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    expect(resolveStreamIdleTimeoutMs("")).toBe(60_000);
    expect(resolveStreamIdleTimeoutMs("invalid")).toBe(60_000);
    expect(resolveStreamIdleTimeoutMs("0")).toBe(60_000);
    expect(resolveStreamIdleTimeoutMs("45000")).toBe(45_000);
    expect(resolveStreamIdleTimeoutMs("500")).toBe(1000);
  });

  it("classifies transient network/5xx/429 errors as retryable and 400/401/402/403 as non-retryable", () => {
    expect(isTransientStreamError("502 Bad Gateway")).toBe(true);
    expect(isTransientStreamError("503 Service Unavailable")).toBe(true);
    expect(isTransientStreamError("504 Gateway Timeout")).toBe(true);
    expect(isTransientStreamError("HTTP 500 internal server error")).toBe(true);
    expect(isTransientStreamError("429 Too Many Requests")).toBe(true);
    expect(isTransientStreamError("fetch failed: ECONNRESET")).toBe(true);
    expect(isTransientStreamError("socket hang up")).toBe(true);
    expect(isTransientStreamError("UND_ERR_BODY_TIMEOUT")).toBe(true);
    expect(isTransientStreamError("Unable to process request. Repeat the request later.")).toBe(true);
    expect(isTransientStreamError("Unable to process request")).toBe(true);
    expect(isTransientStreamError("Repeat the request later")).toBe(true);

    expect(isTransientStreamError("400 Bad Request", 400)).toBe(false);
    expect(isTransientStreamError("Unable to process request. Repeat the request later.", 400)).toBe(false);
    expect(isTransientStreamError("Unable to process request. Repeat the request later.", 401)).toBe(false);
    expect(isTransientStreamError("Unable to process request. Repeat the request later.", 402)).toBe(false);
    expect(isTransientStreamError("Unable to process request. Repeat the request later.", 403)).toBe(false);
    expect(isTransientStreamError("401 Unauthorized: invalid_api_key")).toBe(false);
    expect(isTransientStreamError("402 Payment Required: insufficient balance")).toBe(false);
    expect(isTransientStreamError("403 Forbidden")).toBe(false);
    expect(isTransientStreamError("422 Unprocessable Entity")).toBe(false);
    expect(isTransientStreamError("context_length_exceeded")).toBe(false);
  });

  it("aborts stalled attempt on idle timeout, emits stream_stall_retry, and succeeds on retry", async () => {
    let attempts = 0;
    let firstAttemptAborted = false;
    const retries: StreamStallRetryEvent[] = [];

    const inner: StreamFn = async (
      _model: Model<Api>,
      _context: Context,
      options?: SimpleStreamOptions,
    ) => {
      attempts += 1;
      const stream = createMockEventStream();
      if (attempts === 1) {
        options?.signal?.addEventListener("abort", () => {
          firstAttemptAborted = true;
        });
        // Never pushes any events -> simulates Nebius DeepSeek TTFT hang
        return stream;
      }

      const okMsg = makeAssistantMessage("recovered after stall");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: okMsg });
        stream.push({ type: "text_start", contentIndex: 0, partial: okMsg });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "recovered after stall", partial: okMsg });
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const resilient = createResilientStreamFn(inner, {
      idleTimeoutMs: 40,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      onRetry: (ev) => retries.push(ev),
    });

    const out = await resilient(TEST_MODEL, EMPTY_CONTEXT);
    const result = await out.result();

    expect(attempts).toBe(2);
    expect(firstAttemptAborted).toBe(true);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reason).toBe("idle_timeout");
    expect(retries[0]?.attempt).toBe(1);
    expect(retries[0]?.backoffMs).toBe(10);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "recovered after stall" }]);
  });

  it("resets idle watchdog on every chunk so long active streams complete on attempt 1", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("chunk1-chunk2-chunk3-chunk4");
      void (async () => {
        stream.push({ type: "start", partial: okMsg });
        for (const chunk of ["chunk1-", "chunk2-", "chunk3-", "chunk4"]) {
          await new Promise((r) => setTimeout(r, 20));
          stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: okMsg });
        }
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      })();
      return stream;
    };

    // Total stream duration ~80ms > idleTimeoutMs (50ms), but each chunk gap is 20ms < 50ms
    const resilient = createResilientStreamFn(inner, {
      idleTimeoutMs: 50,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      onRetry: (ev) => retries.push(ev),
    });

    const out = await resilient(TEST_MODEL, EMPTY_CONTEXT);
    const result = await out.result();
    expect(attempts).toBe(1);
    expect(retries).toHaveLength(0);
    expect(result.stopReason).toBe("stop");
  });

  it("retries mid-stream stalls cleanly without leaking partial chunks from the aborted attempt", async () => {
    let attempts = 0;
    const receivedDeltas: string[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      const stream = createMockEventStream();
      if (attempts === 1) {
        const partial = makeAssistantMessage("corrupt-partial");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "corrupt-partial", partial });
          // Stalls before done!
        });
        return stream;
      }
      const clean = makeAssistantMessage("clean-final");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: clean });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "clean-final", partial: clean });
        stream.push({ type: "done", reason: "stop", message: clean });
        stream.end(clean);
      });
      return stream;
    };

    const resilient = createResilientStreamFn(inner, {
      idleTimeoutMs: 40,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
    });

    const out = await resilient(TEST_MODEL, EMPTY_CONTEXT);
    for await (const ev of out) {
      if (ev.type === "text_delta") {
        receivedDeltas.push(ev.delta);
      }
    }
    const result = await out.result();
    expect(attempts).toBe(2);
    expect(receivedDeltas).toEqual(["clean-final"]);
    expect(result.content).toEqual([{ type: "text", text: "clean-final" }]);
  });

  it("retries transient 5xx errors and does NOT retry 401/403 client errors", async () => {
    let transientAttempts = 0;
    const transientRetries: StreamStallRetryEvent[] = [];
    const transientInner: StreamFn = async () => {
      transientAttempts += 1;
      if (transientAttempts <= 2) {
        throw new Error("502 Bad Gateway from upstream");
      }
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("ok after 502");
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const resilientTransient = createResilientStreamFn(transientInner, {
      idleTimeoutMs: 100,
      maxRetries: 2,
      backoffScheduleMs: [5, 10],
      onRetry: (ev) => transientRetries.push(ev),
    });

    const res1 = await (await resilientTransient(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(transientAttempts).toBe(3);
    expect(transientRetries.map((r) => r.backoffMs)).toEqual([5, 10]);
    expect(res1.stopReason).toBe("stop");

    // 401 Unauthorized must NEVER retry
    let authAttempts = 0;
    const authRetries: StreamStallRetryEvent[] = [];
    const authInner: StreamFn = async () => {
      authAttempts += 1;
      throw Object.assign(new Error("401 Unauthorized: invalid_api_key"), { status: 401 });
    };

    const resilientAuth = createResilientStreamFn(authInner, {
      idleTimeoutMs: 100,
      maxRetries: 2,
      backoffScheduleMs: [5, 10],
      onRetry: (ev) => authRetries.push(ev),
    });

    const res2 = await (await resilientAuth(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(authAttempts).toBe(1);
    expect(authRetries).toHaveLength(0);
    expect(res2.stopReason).toBe("error");
    expect(res2.errorMessage).toContain("401");
  });

  it("retries Nebius transient vLLM error 'Unable to process request. Repeat the request later.' and succeeds on retry", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      const stream = createMockEventStream();
      if (attempts === 1) {
        const errMsg: AssistantMessage = {
          ...makeAssistantMessage(""),
          content: [],
          stopReason: "error",
          errorMessage: "Unable to process request. Repeat the request later.",
        };
        queueMicrotask(() => {
          stream.push({ type: "error", reason: "error", error: errMsg });
          stream.end(errMsg);
        });
        return stream;
      }

      const okMsg = makeAssistantMessage("recovered after nebius vllm error");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: okMsg });
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: "recovered after nebius vllm error",
          partial: okMsg,
        });
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const resilient = createResilientStreamFn(inner, {
      idleTimeoutMs: 100,
      maxRetries: 2,
      backoffScheduleMs: [5, 10],
      onRetry: (ev) => retries.push(ev),
    });

    const out = await resilient(TEST_MODEL, EMPTY_CONTEXT);
    const result = await out.result();

    expect(attempts).toBe(2);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reason).toBe("transient_error");
    expect(retries[0]?.detail).toBe("Unable to process request. Repeat the request later.");
    expect(retries[0]?.backoffMs).toBe(5);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "recovered after nebius vllm error" }]);
  });

  it("respects outer AbortSignal and remaining outer session budget", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];
    const outerController = new AbortController();

    const inner: StreamFn = async () => {
      attempts += 1;
      return createMockEventStream(); // hangs
    };

    const resilient = createResilientStreamFn(inner, {
      idleTimeoutMs: 500,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      onRetry: (ev) => retries.push(ev),
    });

    const streamPromise = resilient(TEST_MODEL, EMPTY_CONTEXT, { signal: outerController.signal });
    setTimeout(() => outerController.abort(), 20);
    const out = await streamPromise;
    const result = await out.result();

    expect(attempts).toBe(1);
    expect(retries).toHaveLength(0);
    expect(result.stopReason).toBe("aborted");

    // Budget too small to retry after first stall
    let budgetAttempts = 0;
    const budgetRetries: StreamStallRetryEvent[] = [];
    const budgetResilient = createResilientStreamFn(
      async () => {
        budgetAttempts += 1;
        return createMockEventStream();
      },
      {
        idleTimeoutMs: 25,
        maxRetries: 2,
        backoffScheduleMs: [1000, 3000],
        getRemainingBudgetMs: () => 500, // less than backoff (1000) + min budget (1000)
        onRetry: (ev) => budgetRetries.push(ev),
      },
    );

    const budgetResult = await (await budgetResilient(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(budgetAttempts).toBe(1);
    expect(budgetRetries).toHaveLength(0);
    expect(budgetResult.stopReason).toBe("error");
  });

  it("computes adjustable deadline with zero backoff, 300s backoff, and 2x cap", () => {
    const startMs = 1_000_000;
    const baseTimeoutMs = 2_400_000; // 2400s
    let state = createAdjustableDeadline(startMs, baseTimeoutMs);

    // Zero backoff keeps exact original timeout
    expect(getEffectiveExtensionMs(state)).toBe(0);
    expect(getCommittedExtensionMs(state)).toBe(0);
    expect(getRemainingExtensionMs(state)).toBe(2_400_000);
    expect(getDeadlineMs(state)).toBe(startMs + 2_400_000);
    expect(getRemainingBudgetMs(state, startMs + 1_000_000)).toBe(1_400_000);

    // 300s of 429 backoff extends deadline by exact 300s
    state = beginBackoffWait(state, 100_000);
    expect(getDeadlineMs(state)).toBe(startMs + 2_500_000);
    state = completeBackoffWait(state, 100_000);
    state = completeBackoffWait(state, 200_000);
    expect(state.accumulatedBackoffMs).toBe(300_000);
    expect(getEffectiveExtensionMs(state)).toBe(300_000);
    expect(getDeadlineMs(state)).toBe(startMs + 2_700_000);
    expect(getRemainingExtensionMs(state)).toBe(2_100_000);

    // In-flight backoff cancellation restores committed deadline
    state = beginBackoffWait(state, 60_000);
    expect(getDeadlineMs(state)).toBe(startMs + 2_760_000);
    state = cancelInFlightBackoff(state);
    expect(getDeadlineMs(state)).toBe(startMs + 2_700_000);

    // Exceeding cap (e.g. 3000s total backoff) caps extension at maxExtensionMs (2400s -> 2x wall timeout)
    state = completeBackoffWait(state, 2_700_000);
    expect(state.accumulatedBackoffMs).toBe(3_000_000);
    expect(getEffectiveExtensionMs(state)).toBe(2_400_000);
    expect(getDeadlineMs(state)).toBe(startMs + 4_800_000);
    expect(getRemainingExtensionMs(state)).toBe(0);
  });

  it("tracks cumulative backoffWaitMs across 429 retries and multiple turns, excluding backoff from budget", async () => {
    let callIdx = 0;
    let attemptInCall = 0;
    const backoffStarts: number[] = [];
    const backoffCompletes: StreamBackoffEvent[] = [];

    const inner: StreamFn = async () => {
      attemptInCall += 1;
      if (callIdx === 0 && attemptInCall <= 2) {
        throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
      }
      if (callIdx === 1 && attemptInCall === 1) {
        throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
      }
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage(`turn-${callIdx}-ok`);
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const controller = createAdjustableDeadlineController({
      baseTimeoutMs: 5_000,
      maxExtensionMs: 5_000,
      onTimeout: () => {},
    });

    try {
      const resilient = createResilientStreamFn(inner, {
        idleTimeoutMs: 200,
        maxRetries: 3,
        backoffScheduleMs: [15, 25, 40],
        getRemainingBudgetMs: () => controller.getRemainingBudgetMs(),
        getRemainingBackoffExtensionMs: () => controller.getRemainingExtensionMs(),
        onBackoffStart: (plannedMs) => {
          backoffStarts.push(plannedMs);
          controller.beginBackoff(plannedMs);
        },
        onBackoffComplete: (ev) => {
          backoffCompletes.push(ev);
          controller.completeBackoff(ev.sleepMs);
        },
      });

      // Turn 1: two 429 retries (15ms + 25ms = 40ms)
      callIdx = 0;
      attemptInCall = 0;
      const res1 = await (await resilient(TEST_MODEL, EMPTY_CONTEXT)).result();
      expect(res1.stopReason).toBe("stop");

      // Turn 2: one 429 retry (15ms -> cumulative 55ms)
      callIdx = 1;
      attemptInCall = 0;
      const res2 = await (await resilient(TEST_MODEL, EMPTY_CONTEXT)).result();
      expect(res2.stopReason).toBe("stop");

      expect(backoffStarts).toEqual([15, 25, 15]);
      expect(backoffCompletes.map((e) => e.sleepMs)).toEqual([15, 25, 15]);
      expect(backoffCompletes.map((e) => e.cumulativeBackoffWaitMs)).toEqual([15, 40, 55]);
      expect(backoffCompletes.every((e) => e.statusCode === 429 && !e.aborted)).toBe(true);
      expect(controller.getAccumulatedBackoffMs()).toBe(55);
    } finally {
      controller.dispose();
    }
  });

  it("allows retry when remaining budget is below backoffMs+minBudget if extension room covers backoff, and stops once cap is exhausted", async () => {
    const makeRetryOnceInner = (counter: { attempts: number }): StreamFn => async () => {
      counter.attempts += 1;
      if (counter.attempts === 1) {
        throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
      }
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("recovered-near-deadline");
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    // Remaining budget is 1_100ms, backoff is 200ms (1100 <= 200 + 1000 without extension),
    // but extension room (1_000ms) covers the 200ms backoff -> retry proceeds!
    const withRoomCounter = { attempts: 0 };
    const resilientWithRoom = createResilientStreamFn(makeRetryOnceInner(withRoomCounter), {
      idleTimeoutMs: 200,
      maxRetries: 2,
      backoffScheduleMs: [200],
      getRemainingBudgetMs: () => 1_100,
      getRemainingBackoffExtensionMs: () => 1_000,
    });
    const okRes = await (await resilientWithRoom(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(okRes.stopReason).toBe("stop");
    expect(withRoomCounter.attempts).toBe(2);

    // Same remaining budget (1_100ms) and backoff (200ms), but extension cap exhausted (0ms) -> must break without sleeping
    const cappedCounter = { attempts: 0 };
    const cappedResilient = createResilientStreamFn(makeRetryOnceInner(cappedCounter), {
      idleTimeoutMs: 200,
      maxRetries: 2,
      backoffScheduleMs: [200],
      getRemainingBudgetMs: () => 1_100,
      getRemainingBackoffExtensionMs: () => 0,
    });
    const cappedRes = await (await cappedResilient(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(cappedCounter.attempts).toBe(1);
    expect(cappedRes.stopReason).toBe("error");
  });

  it("reschedules AdjustableDeadlineController live timer when backoff extends deadline", async () => {
    let timedOutAt: number | null = null;
    const start = Date.now();
    const controller = createAdjustableDeadlineController({
      baseTimeoutMs: 60,
      maxExtensionMs: 120,
      onTimeout: () => {
        timedOutAt = Date.now() - start;
      },
    });

    try {
      // Extend deadline by 80ms after 25ms -> should NOT fire at 60ms, should fire around ~140ms
      await new Promise((r) => setTimeout(r, 25));
      expect(controller.isExpired()).toBe(false);
      controller.beginBackoff(80);
      controller.completeBackoff(80);

      await new Promise((r) => setTimeout(r, 60)); // elapsed ~85ms > original 60ms
      expect(controller.isExpired()).toBe(false);
      expect(timedOutAt).toBeNull();

      await new Promise((r) => setTimeout(r, 90)); // elapsed ~175ms > extended 140ms
      expect(controller.isExpired()).toBe(true);
      expect(timedOutAt).not.toBeNull();
      expect(timedOutAt!).toBeGreaterThanOrEqual(120);
    } finally {
      controller.dispose();
    }
  });

  it("parses Retry-After, x-ratelimit-reset-requests, and x-ratelimit-reset-tokens headers with safe cap and jitter", () => {
    const fixedNow = Date.parse("Wed, 21 Oct 2026 07:28:00 GMT");

    expect(parseRateLimitResetDurationMs("2", fixedNow)).toBe(2000);
    expect(parseRateLimitResetDurationMs("1.5", fixedNow)).toBe(1500);
    expect(parseRateLimitResetDurationMs("500ms", fixedNow)).toBe(500);
    expect(parseRateLimitResetDurationMs("1m30s", fixedNow)).toBe(90_000);
    expect(parseRateLimitResetDurationMs("Wed, 21 Oct 2026 07:28:07 GMT", fixedNow)).toBe(7000);
    expect(parseRateLimitResetDurationMs("not-a-duration", fixedNow)).toBeNull();

    const retryAfterRes = parseRateLimitResetHint(
      new Headers({ "Retry-After": "2", "x-ratelimit-reset-tokens": "5s" }),
      fixedNow,
    );
    expect(retryAfterRes.tag).toBe("Ok");
    if (retryAfterRes.tag === "Ok") {
      expect(retryAfterRes.value.source).toBe("retry-after");
      expect(retryAfterRes.value.delayMs).toBe(2000);
    }

    const resetBothRes = parseRateLimitResetHint(
      {
        "X-RateLimit-Reset-Requests": "750ms",
        "X-RateLimit-Reset-Tokens": "2.5s",
      },
      fixedNow,
    );
    expect(resetBothRes.tag).toBe("Ok");
    if (resetBothRes.tag === "Ok") {
      expect(resetBothRes.value.source).toBe("x-ratelimit-reset-tokens");
      expect(resetBothRes.value.delayMs).toBe(2500);
    }

    const fromMsgRes = extractRateLimitHintFromErrorMessage(
      "429 Too Many Requests (x-ratelimit-reset-requests: 1m2s)",
      fixedNow,
    );
    expect(fromMsgRes.tag).toBe("Ok");
    if (fromMsgRes.tag === "Ok") {
      expect(fromMsgRes.value.source).toBe("x-ratelimit-reset-requests");
      expect(fromMsgRes.value.delayMs).toBe(62_000);
    }

    const missingRes = parseRateLimitResetHint({}, fixedNow);
    expect(missingRes.tag).toBe("Err");
    if (missingRes.tag === "Err") {
      expect(missingRes.error.kind).toBe("MissingHeaders");
    }

    const invalidRes = parseRateLimitResetHint({ "retry-after": "nonsense" }, fixedNow);
    expect(invalidRes.tag).toBe("Err");
    if (invalidRes.tag === "Err") {
      expect(invalidRes.error.kind).toBe("InvalidHeaderValue");
    }

    // Jitter adds bounded positive offset on provider hints and caps safely at DEFAULT_MAX_BACKOFF_DELAY_MS
    const withJitter = computeAdaptiveBackoffMs(
      1000,
      { delayMs: 2000, source: "retry-after", rawValue: "2" },
      { random: () => 0.5 },
    );
    expect(withJitter).toBe(2100);

    const capped = computeAdaptiveBackoffMs(
      1000,
      { delayMs: 999_000, source: "retry-after", rawValue: "999" },
      { random: () => 1 },
    );
    expect(capped).toBe(DEFAULT_MAX_BACKOFF_DELAY_MS);
  });

  it("honors HTTP 429 with Retry-After: 2 and x-ratelimit-reset-* headers", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];
    const backoffs: StreamBackoffEvent[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("429 Too Many Requests"), {
          status: 429,
          headers: new Headers({ "Retry-After": "2" }),
        });
      }
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("recovered after retry-after 2");
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const startMs = Date.now();
    const resilient = createResilientStreamFn(inner, {
      streamTtftTimeoutMs: 5_000,
      streamChunkIdleTimeoutMs: 1_000,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      random: () => 0.25,
      onRetry: (ev) => retries.push(ev),
      onBackoffComplete: (ev) => backoffs.push(ev),
    });

    const result = await (await resilient(TEST_MODEL, EMPTY_CONTEXT)).result();
    const elapsedMs = Date.now() - startMs;

    expect(attempts).toBe(2);
    expect(result.stopReason).toBe("stop");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.statusCode).toBe(429);
    expect(retries[0]?.rateLimitSource).toBe("retry-after");
    expect(retries[0]?.retryAfterMs).toBe(2000);
    expect(retries[0]?.backoffMs).toBe(2050);
    expect(backoffs).toHaveLength(1);
    expect(backoffs[0]?.sleepMs).toBe(2050);
    expect(elapsedMs).toBeGreaterThanOrEqual(1950);

    // Also verify x-ratelimit-reset-tokens / x-ratelimit-reset-requests via onResponse headers
    let headerAttempts = 0;
    const headerRetries: StreamStallRetryEvent[] = [];
    const headerInner: StreamFn = async (model, _ctx, opts) => {
      headerAttempts += 1;
      if (headerAttempts === 1) {
        await opts?.onResponse?.(
          {
            status: 429,
            headers: {
              "x-ratelimit-reset-requests": "20ms",
              "x-ratelimit-reset-tokens": "50ms",
            },
          },
          model,
        );
        const stream = createMockEventStream();
        const errMsg: AssistantMessage = {
          ...makeAssistantMessage(""),
          content: [],
          stopReason: "error",
          errorMessage: "429 Too Many Requests",
        };
        queueMicrotask(() => {
          stream.push({ type: "error", reason: "error", error: errMsg });
          stream.end(errMsg);
        });
        return stream;
      }
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("ok after reset-tokens");
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const resilientHeaders = createResilientStreamFn(headerInner, {
      streamTtftTimeoutMs: 1_000,
      streamChunkIdleTimeoutMs: 500,
      maxRetries: 2,
      backoffScheduleMs: [5, 10],
      random: () => 0,
      onRetry: (ev) => headerRetries.push(ev),
    });

    const headerResult = await (await resilientHeaders(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(headerAttempts).toBe(2);
    expect(headerResult.stopReason).toBe("stop");
    expect(headerRetries).toHaveLength(1);
    expect(headerRetries[0]?.rateLimitSource).toBe("x-ratelimit-reset-tokens");
    expect(headerRetries[0]?.retryAfterMs).toBe(50);
    expect(headerRetries[0]?.backoffMs).toBe(50);
  });

  it("aborts immediately with 0 retries on HTTP 402 Payment Required / budget exhausted", async () => {
    let thrownAttempts = 0;
    const thrownRetries: StreamStallRetryEvent[] = [];
    const thrownBackoffs: StreamBackoffEvent[] = [];

    const thrown402Inner: StreamFn = async () => {
      thrownAttempts += 1;
      throw Object.assign(new Error("402 Payment Required: budget exhausted"), {
        status: 402,
        headers: new Headers({ "Retry-After": "1" }),
      });
    };

    const resilientThrown402 = createResilientStreamFn(thrown402Inner, {
      streamTtftTimeoutMs: 500,
      streamChunkIdleTimeoutMs: 200,
      maxRetries: 3,
      backoffScheduleMs: [10, 20, 30],
      onRetry: (ev) => thrownRetries.push(ev),
      onBackoffComplete: (ev) => thrownBackoffs.push(ev),
    });

    const resThrown = await (await resilientThrown402(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(thrownAttempts).toBe(1);
    expect(thrownRetries).toHaveLength(0);
    expect(thrownBackoffs).toHaveLength(0);
    expect(resThrown.stopReason).toBe("error");
    expect(resThrown.errorMessage).toContain("402");

    // Stream error event with budget exhausted (even without numeric status field) must also fail with 0 retries
    let eventAttempts = 0;
    const eventRetries: StreamStallRetryEvent[] = [];
    const event402Inner: StreamFn = async () => {
      eventAttempts += 1;
      const stream = createMockEventStream();
      const errMsg: AssistantMessage = {
        ...makeAssistantMessage(""),
        content: [],
        stopReason: "error",
        errorMessage: "Payment Required: account budget exhausted",
      };
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "error", error: errMsg });
        stream.end(errMsg);
      });
      return stream;
    };

    const resilientEvent402 = createResilientStreamFn(event402Inner, {
      streamTtftTimeoutMs: 500,
      streamChunkIdleTimeoutMs: 200,
      maxRetries: 3,
      backoffScheduleMs: [10, 20, 30],
      onRetry: (ev) => eventRetries.push(ev),
    });

    const resEvent = await (await resilientEvent402(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(eventAttempts).toBe(1);
    expect(eventRetries).toHaveLength(0);
    expect(resEvent.stopReason).toBe("error");
    expect(isTransientStreamError("Payment Required: budget exhausted")).toBe(false);
  });

  it("allows slow reasoning TTFT to succeed under streamTtftTimeoutMs even when exceeding streamChunkIdleTimeoutMs", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage("slow-reasoning-answer");
      void (async () => {
        // HTTP 200 SSE opens immediately with `start`, then model thinks for 95ms before token 1
        stream.push({ type: "start", partial: okMsg });
        await new Promise((r) => setTimeout(r, 95));
        stream.push({ type: "thinking_delta", contentIndex: 0, delta: "thought", partial: okMsg });
        await new Promise((r) => setTimeout(r, 15));
        stream.push({ type: "text_delta", contentIndex: 0, delta: "slow-reasoning-answer", partial: okMsg });
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      })();
      return stream;
    };

    const resilient = createResilientStreamFn(inner, {
      streamTtftTimeoutMs: 220,
      streamChunkIdleTimeoutMs: 40,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      onRetry: (ev) => retries.push(ev),
    });

    const result = await (await resilient(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(attempts).toBe(1);
    expect(retries).toHaveLength(0);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "slow-reasoning-answer" }]);
  });

  it("triggers mid-stream stall retry under streamChunkIdleTimeoutMs (without waiting for streamTtftTimeoutMs)", async () => {
    let attempts = 0;
    const retries: StreamStallRetryEvent[] = [];

    const inner: StreamFn = async () => {
      attempts += 1;
      const stream = createMockEventStream();
      if (attempts === 1) {
        const partial = makeAssistantMessage("token-1");
        queueMicrotask(() => {
          stream.push({ type: "start", partial });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "token-1", partial });
          // Stalls mid-stream after token 1
        });
        return stream;
      }
      const clean = makeAssistantMessage("recovered-after-midstream-stall");
      queueMicrotask(() => {
        stream.push({ type: "start", partial: clean });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "recovered-after-midstream-stall", partial: clean });
        stream.push({ type: "done", reason: "stop", message: clean });
        stream.end(clean);
      });
      return stream;
    };

    const startMs = Date.now();
    const resilient = createResilientStreamFn(inner, {
      streamTtftTimeoutMs: 1_500,
      streamChunkIdleTimeoutMs: 45,
      maxRetries: 2,
      backoffScheduleMs: [10, 20],
      onRetry: (ev) => retries.push(ev),
    });

    const result = await (await resilient(TEST_MODEL, EMPTY_CONTEXT)).result();
    const elapsedMs = Date.now() - startMs;

    expect(attempts).toBe(2);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "recovered-after-midstream-stall" }]);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reason).toBe("idle_timeout");
    expect(retries[0]?.timeoutPhase).toBe("chunk_idle");
    expect(retries[0]?.idleTimeoutMs).toBe(45);
    // Proves it fired on chunk idle (45ms + 10ms backoff), NOT TTFT (1500ms)
    expect(elapsedMs).toBeLessThan(400);
  });

  it("supports non-blocking interruptible sleep and AbortSignal-aware request pacing", async () => {
    const controller = new AbortController();
    const startMs = Date.now();
    setTimeout(() => controller.abort(), 20);
    const completed = await sleep(5_000, controller.signal);
    const elapsedMs = Date.now() - startMs;

    expect(completed).toBe(false);
    expect(elapsedMs).toBeLessThan(250);

    // Non-blocking min-interval wrapper paces call 2 and aborts cleanly when signaled
    let calls = 0;
    const inner: StreamFn = async () => {
      calls += 1;
      const stream = createMockEventStream();
      const okMsg = makeAssistantMessage(`call-${calls}`);
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: okMsg });
        stream.end(okMsg);
      });
      return stream;
    };

    const paced = createMinIntervalStreamFn(inner, 60);
    const res1 = await (await paced(TEST_MODEL, EMPTY_CONTEXT)).result();
    expect(res1.stopReason).toBe("stop");

    const t2Start = Date.now();
    const res2 = await (await paced(TEST_MODEL, EMPTY_CONTEXT)).result();
    const t2Elapsed = Date.now() - t2Start;
    expect(res2.stopReason).toBe("stop");
    expect(t2Elapsed).toBeGreaterThanOrEqual(45);

    // Aborting during pacing wait rejects immediately
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 15);
    const t3Start = Date.now();
    const pacedLong = createMinIntervalStreamFn(inner, 2_000);
    await (await pacedLong(TEST_MODEL, EMPTY_CONTEXT)).result();
    let abortedErr: unknown;
    try {
      await pacedLong(TEST_MODEL, EMPTY_CONTEXT, { signal: abortCtrl.signal });
    } catch (err) {
      abortedErr = err;
    }
    expect(abortedErr).toBeInstanceOf(Error);
    expect(Date.now() - t3Start).toBeLessThan(300);
  });
});
