import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calibrateFromProductionLogs } from "../src/log-world-calibrator.ts";
import {
  buildAnonymizedProdProfileFromWorld,
  createHybridProdSeededHook,
  runProdSeededAutoChaos,
  simulateVirtualPoolOverload,
  synthesizeProdSeededSchedule,
  VirtualPoolError,
  type AnonymizedProdProfile,
  type PoolOverloadConfig,
} from "../src/prod-seeded-chaos.ts";

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-prod-chaos-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Production-Seeded Auto-Chaos & Virtual-Time Pool Overload (H6.2)", () => {
  /* REQ-PRODCHAOS-001: Extract anonymized numeric production profile from calibrated ProdWorldModel without leaking raw identifiers. */
  test("buildAnonymizedProdProfileFromWorld converts ProdWorldModel into strictly anonymized profile", () => {
    const logLines = [
      JSON.stringify({
        proc: "syncRecords",
        eventType: "http_429_rate_limited",
        count: 180,
        maxOpen: 4,
        maxPending: 38,
        measurements: {
          acquire: { p50: 45_000, p95: 240_000, p99: 480_000, max: 620_000, n: 500 },
          statement: { p50: 15_000, p95: 90_000, p99: 210_000, max: 350_000, n: 500 },
        },
      }),
      JSON.stringify({
        proc: "syncRecords",
        eventType: "stream_abort_disconnect",
        boundary: "upstream.stream",
        error: "premature_close",
        count: 95,
      }),
      JSON.stringify({
        proc: "syncRecords",
        eventType: "ok",
        count: 1000,
      }),
    ].join("\n");

    const prodWorld = calibrateFromProductionLogs(logLines);
    const profile = buildAnonymizedProdProfileFromWorld(prodWorld, {
      defaultTimeoutMs: 500,
    });

    expect(profile.version).toBe("prod-chaos-profile-v1");
    expect(profile.pool).toBeDefined();
    expect(profile.pool?.maxConnections).toBe(4);
    expect(profile.pool?.maxPending).toBe(38);
    expect(profile.pool?.acquireP95Ms).toBe(240);
    expect(profile.latencyCurveMs.p95).toBeGreaterThanOrEqual(240);
    expect(profile.latencyCurveMs.p99).toBeGreaterThanOrEqual(480);
    expect((profile.statusCodeRates["429"] ?? 0)).toBeGreaterThan(0);
    expect((profile.statusCodeRates["stream_abort"] ?? 0)).toBeGreaterThan(0);

    // Ensure no raw proc/boundary identifiers leak into the anonymized profile JSON
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain("syncRecords");
    expect(serialized).not.toContain("upstream.stream");
  });

  /* REQ-PRODCHAOS-002: Risk-prioritized FaultSchedule synthesis deterministically ranks top-K production-matching chaos modes ahead of uniform defaults. */
  test("synthesizeProdSeededSchedule ranks high-risk empirical modes first and is deterministic", () => {
    const profile: AnonymizedProdProfile = {
      version: "prod-chaos-profile-v1",
      statusCodeRates: {
        "429": 0.14,
        "503": 0.06,
        stream_abort: 0.11,
        callback_hang: 0.09,
        "401": 0.002,
        "404": 0.005,
      },
      latencyCurveMs: { p50: 40, p95: 320, p99: 950, max: 1400 },
      defaultTimeoutMs: 1000,
      pool: {
        maxConnections: 4,
        maxPending: 36,
        acquireP95Ms: 280,
        acquireP99Ms: 650,
        statementP95Ms: 120,
      },
      hotEndpoints: [
        {
          endpointKey: "endpoint_sync",
          trafficShare: 0.72,
          boundaryKind: "http",
          statusCodeRates: { "429": 0.18, "503": 0.07 },
          p95Ms: 360,
          p99Ms: 960,
          timeoutMs: 1000,
        },
        {
          endpointKey: "endpoint_health",
          trafficShare: 0.05,
          boundaryKind: "http",
          statusCodeRates: { "404": 0.01 },
          p95Ms: 15,
          p99Ms: 40,
          timeoutMs: 5000,
        },
      ],
    };

    const s1 = synthesizeProdSeededSchedule(profile, { probeBudgetK: 3, seed: 77 });
    const s2 = synthesizeProdSeededSchedule(profile, { probeBudgetK: 3, seed: 77 });

    expect(s1).toEqual(s2);
    expect(s1.probes).toHaveLength(3);
    expect(s1.poolSaturated).toBe(true);
    expect(s1.poolOverloadRecommended).toBe(true);
    expect(s1.probes[0]!.boundary).toBe("endpoint_sync");

    // Top-3 must focus on empirical hot failure classes (hang/stream/429), not low-rate 401/404/empty_string
    const topModes = new Set(s1.rankedModes);
    expect(
      topModes.has("callback_hang") ||
        topModes.has("stream_abort") ||
        topModes.has("http_429_retry_after"),
    ).toBe(true);
    expect(topModes.has("http_404")).toBe(false);
    expect(topModes.has("empty_string")).toBe(false);
    expect(topModes.has("clone_integrity_probe")).toBe(false);

    // Risk scores must be strictly non-increasing
    expect(s1.probes[0]!.riskScore).toBeGreaterThanOrEqual(s1.probes[1]!.riskScore);
    expect(s1.probes[1]!.riskScore).toBeGreaterThanOrEqual(s1.probes[2]!.riskScore);

    // Compatible SIL FaultSchedule
    expect(s1.silFaultSchedule.seed).toBe(77);
    expect(s1.silFaultSchedule.codes.length).toBeGreaterThan(0);
    expect(s1.silFaultSchedule.rate).toBeGreaterThan(0);
  });

  /* REQ-PRODCHAOS-003: Virtual-time pool overload simulator reproduces retry storms, nested pool deadlocks, and connection leaks in <50ms wall-clock time. */
  test("simulateVirtualPoolOverload detects retry storm, reentrant deadlock, and connection leak in <50ms", async () => {
    const baseConfig: PoolOverloadConfig = {
      maxConnections: 3,
      maxPending: 12,
      acquireTimeoutMs: 250,
      serviceTimeP50Ms: 60,
      serviceTimeP95Ms: 180,
      serviceTimeP99Ms: 320,
      transientFailureRate: 0.45,
      transientFailureMode: "429",
      burstConcurrency: 24,
      seed: 101,
    };

    // Bug 1: Tight retry loop without backoff under 429/pool timeout -> retry storm + starvation
    const stormReport = await simulateVirtualPoolOverload(baseConfig, async (ctx) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        let lease: Awaited<ReturnType<typeof ctx.acquireConnection>> | null = null;
        try {
          lease = await ctx.acquireConnection("query");
          await lease.executeWork();
          return "ok";
        } catch {
          ctx.recordLogicalRetry();
          // Bug: immediate retry with zero backoff & retries even on pool exhaustion/timeout
        } finally {
          lease?.release();
        }
      }
      throw new Error("exhausted_retries");
    });

    expect(stormReport.passed).toBe(false);
    expect(stormReport.retryStormDetected).toBe(true);
    expect(stormReport.metrics.retryAmplificationFactor).toBeGreaterThanOrEqual(2.0);
    expect(stormReport.metrics.wallClockMs).toBeLessThan(50);
    expect(stormReport.metrics.virtualElapsedMs).toBeGreaterThan(200);
    expect(stormReport.metrics.speedupVsRealTime).toBeGreaterThan(5);

    // Bug 2: Nested pool acquire while holding a connection -> reentrant deadlock
    const deadlockReport = await simulateVirtualPoolOverload(
      { ...baseConfig, burstConcurrency: 12, transientFailureRate: 0 },
      async (ctx) => {
        const outer = await ctx.acquireConnection("outer_tx");
        try {
          await outer.executeWork(40);
          // Bug: acquires a second pool connection while still holding outer_tx
          const inner = await ctx.acquireConnection("inner_audit");
          try {
            await inner.executeWork(20);
          } finally {
            inner.release();
          }
          return "ok";
        } finally {
          outer.release();
        }
      },
    );

    expect(deadlockReport.passed).toBe(false);
    expect(deadlockReport.deadlockDetected).toBe(true);
    expect(deadlockReport.metrics.reentrantDeadlockCount).toBeGreaterThan(0);
    expect(deadlockReport.anomalies.some((a) => a.kind === "reentrant_pool_deadlock")).toBe(true);
    expect(deadlockReport.metrics.wallClockMs).toBeLessThan(50);

    // Bug 3: Connection leak on transient error (missing finally { release() })
    const leakReport = await simulateVirtualPoolOverload(
      { ...baseConfig, burstConcurrency: 10, transientFailureRate: 0.5 },
      async (ctx) => {
        const lease = await ctx.acquireConnection("leaky_op");
        await lease.executeWork(50);
        // Bug: release() skipped when executeWork throws!
        lease.release();
        return "ok";
      },
    );

    expect(leakReport.passed).toBe(false);
    expect(leakReport.starvationDetected).toBe(true);
    expect(leakReport.metrics.leakedConnections).toBeGreaterThan(0);
    expect(leakReport.anomalies.some((a) => a.kind === "connection_leak")).toBe(true);
    expect(leakReport.metrics.wallClockMs).toBeLessThan(50);
  });

  /* REQ-PRODCHAOS-004: Clean resilient pool client (bounded backoff, fail-fast on pool overload, finally release) produces 0% FP and deterministic metrics. */
  test("simulateVirtualPoolOverload passes resilient clean control with 0% FP and exact determinism", async () => {
    const config: PoolOverloadConfig = {
      maxConnections: 4,
      maxPending: 28,
      acquireTimeoutMs: 2500,
      serviceTimeP50Ms: 25,
      serviceTimeP95Ms: 80,
      serviceTimeP99Ms: 140,
      transientFailureRate: 0.2,
      transientFailureMode: "429",
      burstConcurrency: 16,
      arrivalSpacingMs: 5,
      seed: 2026,
    };

    const cleanWorker = async (
      ctx: Parameters<Parameters<typeof simulateVirtualPoolOverload>[1]>[0],
    ): Promise<string> => {
      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let lease: Awaited<ReturnType<typeof ctx.acquireConnection>> | null = null;
        try {
          lease = await ctx.acquireConnection("safe_op");
          await lease.executeWork();
          return "ok";
        } catch (err: unknown) {
          // Fail fast on pool exhaustion/timeout; never re-enter pool during overload
          if (
            err instanceof VirtualPoolError &&
            (err.code === "POOL_ACQUIRE_TIMEOUT" || err.code === "POOL_EXHAUSTED_OVERFLOW")
          ) {
            throw err;
          }
          if (attempt + 1 >= maxAttempts) throw err;
          ctx.recordLogicalRetry();
          // Respect Retry-After + deterministic jitter on virtual clock
          const retryAfterMs =
            err instanceof VirtualPoolError && err.retryAfterSeconds
              ? err.retryAfterSeconds * 1000
              : 500;
          const jitterMs = Math.round(ctx.nextRandom() * 300);
          await ctx.sleep(retryAfterMs + jitterMs);
        } finally {
          lease?.release();
        }
      }
      throw new Error("unreachable");
    };

    const run1 = await simulateVirtualPoolOverload(config, cleanWorker);
    const run2 = await simulateVirtualPoolOverload(config, cleanWorker);

    expect(run1.passed).toBe(true);
    expect(run1.anomalies).toEqual([]);
    expect(run1.retryStormDetected).toBe(false);
    expect(run1.starvationDetected).toBe(false);
    expect(run1.deadlockDetected).toBe(false);
    expect(run1.metrics.leakedConnections).toBe(0);
    expect(run1.metrics.reentrantDeadlockCount).toBe(0);
    expect(run1.metrics.wallClockMs).toBeLessThan(50);

    // Determinism across back-to-back runs (excluding sub-ms wall-clock jitter)
    expect({ ...run1.metrics, wallClockMs: 0, speedupVsRealTime: 0 }).toEqual({
      ...run2.metrics,
      wallClockMs: 0,
      speedupVsRealTime: 0,
    });
    expect(run1.errorBreakdown).toEqual(run2.errorBreakdown);
  });

  /* REQ-PRODCHAOS-005: runProdSeededAutoChaos focuses top-K probes on empirical production fault classes via zero-adapter runtime. */
  test("runProdSeededAutoChaos catches production-weighted 429 bug within K=2 budget", async () => {
    const dir = makeTempProject();
    const modPath = join(dir, "src", "client.ts");
    const testPath = join(dir, "tests", "client.test.ts");

    writeFileSync(
      modPath,
      [
        "export async function fetchResource(url: string): Promise<{ ok: boolean; status: number }> {",
        "  const resp = await fetch(url);",
        "  if (resp.status === 429) {",
        "    // Bug: treats 429 rate-limit response as empty success instead of error",
        "    return { ok: true, status: 429 };",
        "  }",
        "  if (!resp.ok) {",
        "    throw new Error('HTTP_' + resp.status);",
        "  }",
        "  return { ok: true, status: resp.status };",
        "}",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      testPath,
      [
        "import { fetchResource } from '../src/client';",
        "test('fetches resource successfully', async () => {",
        "  (globalThis as unknown as Record<string, unknown>).fetch = async () => ({",
        "    ok: true,",
        "    status: 200,",
        "    headers: new Headers(),",
        "    json: async () => ({}),",
        "    text: async () => 'ok',",
        "  });",
        "  const res = await fetchResource('https://api.example.test/v1/items');",
        "  expect(res.ok).toBe(true);",
        "  expect(res.status).toBe(200);",
        "});",
      ].join("\n"),
      "utf8",
    );

    const prodProfile: AnonymizedProdProfile = {
      version: "prod-chaos-profile-v1",
      statusCodeRates: { "429": 0.22, "503": 0.04 },
      latencyCurveMs: { p50: 30, p95: 150, p99: 400 },
      defaultTimeoutMs: 5000,
    };

    const report = await runProdSeededAutoChaos(
      { id: "client-429", modulePath: modPath, testPath },
      prodProfile,
      { probeBudgetK: 2, candidateModes: ["http_401", "http_404", "http_500", "http_429_retry_after", "network_throw"] },
    );

    expect(report.schedule.rankedModes[0]).toBe("http_429_retry_after");
    expect(report.matrix.ok).toBe(true);
    expect(report.matrix.boundariesProbed.length).toBeGreaterThan(0);
    expect(report.matrix.findings.some((f) => f.faultMode === "http_429_retry_after")).toBe(true);
    expect(report.matrix.elapsedMs).toBeLessThan(1000);
  });

  /* REQ-PRODCHAOS-006: createHybridProdSeededHook adapts an anonymized profile to HybridVerificationRequest.prodSeededSchedule. */
  test("createHybridProdSeededHook prioritizes candidate chaos modes for hybrid engine integration", () => {
    const profile: AnonymizedProdProfile = {
      version: "prod-chaos-profile-v1",
      statusCodeRates: { stream_abort: 0.19, "503": 0.08, "404": 0.001 },
      latencyCurveMs: { p50: 45, p95: 380, p99: 920 },
      defaultTimeoutMs: 1000,
    };
    const hook = createHybridProdSeededHook(profile);
    const ranked = hook({
      hotspots: [{ boundary: "upstream.stream", kind: "unbounded-io-without-timeout" }],
      defaultModes: ["http_401", "http_404", "http_500", "stream_abort", "callback_hang"],
      maxProbes: 2,
    });
    expect(ranked).toHaveLength(2);
    expect(ranked.includes("stream_abort") || ranked.includes("callback_hang")).toBe(true);
    expect(ranked.includes("http_404")).toBe(false);
  });
});
