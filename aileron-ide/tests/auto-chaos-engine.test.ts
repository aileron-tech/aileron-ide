import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildChaosHttpResponse,
  ChaosCallbackClient,
  createAbortingStream,
  DEFAULT_CHAOS_VOCABULARY,
  probeCloneIntegrity,
  probeEmptyStringValidation,
  runAutoChaosMatrix,
  runBoundedWithVirtualTimers,
} from "../src/auto-chaos-engine.ts";

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-auto-chaos-"));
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

describe("Auto-Chaos Engine", () => {
  /* REQ-CHAOS-001: Expose complete expanded default chaos fault vocabulary and HTTP responses. */
  test("default vocabulary includes all required fault classes and builds standards-compliant HTTP responses", async () => {
    expect(DEFAULT_CHAOS_VOCABULARY).toEqual([
      "http_401",
      "http_429_retry_after",
      "http_500",
      "http_404",
      "network_throw",
      "stream_abort",
      "callback_hang",
      "empty_string",
      "clone_integrity_probe",
    ]);

    const r401 = buildChaosHttpResponse("http_401");
    expect(r401.ok).toBe(false);
    expect(r401.status).toBe(401);

    const r429 = buildChaosHttpResponse("http_429_retry_after", { retryAfterSeconds: 7 });
    expect(r429.status).toBe(429);
    expect(r429.headers.get("retry-after")).toBe("7");

    const r500 = buildChaosHttpResponse("http_500");
    expect(r500.status).toBe(500);

    const r404 = buildChaosHttpResponse("http_404");
    expect(r404.status).toBe(404);
  });

  /* REQ-CHAOS-002: Fast-forward 429 Retry-After virtual timers in <100ms while catching hung streams/callbacks. */
  test("runBoundedWithVirtualTimers fast-forwards 429 Retry-After backoff and detects stream_abort / callback_hang", async () => {
    // 1. 429 + Retry-After: 5 seconds fast-forwarded virtually in <100ms
    const backoffRes = await runBoundedWithVirtualTimers(
      async (clock) => {
        const resp = buildChaosHttpResponse("http_429_retry_after", { retryAfterSeconds: 5 });
        const waitMs = Number(resp.headers.get("retry-after") ?? "1") * 1000;
        await new Promise<void>((resolve) => {
          clock.setTimeout(() => resolve(), waitMs);
        });
        return { retriedAfterMs: waitMs };
      },
      { hangTimeoutMs: 100 },
    );
    expect(backoffRes.status).toBe("resolved");
    expect(backoffRes.value).toEqual({ retriedAfterMs: 5000 });
    expect(backoffRes.virtualElapsedMs).toBe(5000);
    expect(backoffRes.elapsedMs).toBeLessThan(100);

    // 2. stream_abort: buggy body reader ignoring "aborted"/"close" hangs; resilient reader rejects cleanly
    const hungStreamRes = await runBoundedWithVirtualTimers(
      () =>
        new Promise<string>((resolve, reject) => {
          const stream = createAbortingStream();
          let body = "";
          stream.on("data", (chunk: string) => {
            body += chunk;
          });
          stream.on("end", () => resolve(body));
          stream.on("error", reject);
          stream.start();
        }),
      { hangTimeoutMs: 40 },
    );
    expect(hungStreamRes.status).toBe("hung");

    const safeStreamRes = await runBoundedWithVirtualTimers(
      () =>
        new Promise<string>((resolve, reject) => {
          const stream = createAbortingStream();
          let settled = false;
          let body = "";
          stream.on("data", (chunk: string) => {
            body += chunk;
          });
          stream.on("end", () => {
            if (!settled) {
              settled = true;
              resolve(body);
            }
          });
          stream.on("aborted", () => {
            if (!settled) {
              settled = true;
              reject(new Error("request aborted"));
            }
          });
          stream.start();
        }),
      { hangTimeoutMs: 80 },
    );
    expect(safeStreamRes.status).toBe("rejected");
    expect(safeStreamRes.error).toContain("request aborted");

    // 3. callback_hang: buggy unsubscribe ignoring close hangs; resilient wrapper settles
    const hungCbRes = await runBoundedWithVirtualTimers(
      () =>
        new Promise<void>((resolve, reject) => {
          const client = new ChaosCallbackClient("callback_hang_close");
          client.unsubscribe("topic/a", (err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
      { hangTimeoutMs: 40 },
    );
    expect(hungCbRes.status).toBe("hung");

    const safeCbRes = await runBoundedWithVirtualTimers(
      () =>
        new Promise<void>((resolve, reject) => {
          const client = new ChaosCallbackClient("callback_hang_close");
          let done = false;
          const finish = (err?: Error | null) => {
            if (done) return;
            done = true;
            if (err) reject(err);
            else resolve();
          };
          client.once("close", () => finish(null));
          client.unsubscribe("topic/a", (err) => finish(err));
        }),
      { hangTimeoutMs: 80 },
    );
    expect(safeCbRes.status).toBe("resolved");
  });

  /* REQ-CHAOS-003: Probe empty-string validation bypasses with zero false positives on strict validators. */
  test("probeEmptyStringValidation catches truthiness-skip bugs and passes strict validators", () => {
    const buggyValidator = (val: string): boolean => {
      if (val && !/^[0-9]{4}$/.test(val)) return false;
      return true;
    };
    const buggyReport = probeEmptyStringValidation(buggyValidator);
    expect(buggyReport.silentAcceptanceDetected).toBe(true);
    expect(buggyReport.cases[0]?.accepted).toBe(true);

    const strictValidator = (val: string): boolean => /^[0-9]{4}$/.test(val.trim());
    const strictReport = probeEmptyStringValidation(strictValidator);
    expect(strictReport.silentAcceptanceDetected).toBe(false);
  });

  /* REQ-CHAOS-004: Probe clone integrity for Buffer, Map, Set, Date, RegExp, and mutation isolation. */
  test("probeCloneIntegrity catches JSON/shallow corruption and passes lossless deep clone", () => {
    const jsonCloner = (input: unknown): unknown => JSON.parse(JSON.stringify(input));
    const jsonReport = probeCloneIntegrity(jsonCloner);
    expect(jsonReport.passed).toBe(false);
    expect(jsonReport.preservedTypes.buffer).toBe(false);
    expect(jsonReport.preservedTypes.map).toBe(false);
    expect(jsonReport.preservedTypes.set).toBe(false);
    expect(jsonReport.preservedTypes.date).toBe(false);
    expect(jsonReport.preservedTypes.regexp).toBe(false);

    const properDeepClone = (val: unknown): unknown => {
      if (val === null || typeof val !== "object") return val;
      if (Buffer.isBuffer(val)) return Buffer.from(val);
      if (val instanceof Date) return new Date(val.getTime());
      if (val instanceof RegExp) return new RegExp(val.source, val.flags);
      if (val instanceof Map) {
        const out = new Map<unknown, unknown>();
        for (const [k, v] of val.entries()) out.set(properDeepClone(k), properDeepClone(v));
        return out;
      }
      if (val instanceof Set) {
        const out = new Set<unknown>();
        for (const item of val.values()) out.add(properDeepClone(item));
        return out;
      }
      if (Array.isArray(val)) return val.map((item) => properDeepClone(item));
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        copy[k] = properDeepClone(v);
      }
      return copy;
    };

    const goodReport = probeCloneIntegrity(properDeepClone);
    expect(goodReport.passed).toBe(true);
    expect(goodReport.mutationIsolated).toBe(true);
    expect(goodReport.failures).toEqual([]);
  });

  /* REQ-CHAOS-005: Run Auto-Chaos matrix end-to-end across discovered boundaries with bounded hang detection. */
  test("runAutoChaosMatrix probes discovered fetch boundary across expanded HTTP and hang faults", async () => {
    const dir = makeTempProject();
    const modPath = join(dir, "src/http-client.ts");
    const testPath = join(dir, "tests/http-client.test.ts");

    writeFileSync(
      modPath,
      `
      export async function fetchStatus(url: string): Promise<{ ok: boolean; status: number }> {
        const resp = await fetch(url);
        if (resp.status === 429) {
          const sec = Number(resp.headers.get("retry-after") ?? "1");
          await new Promise<void>((resolve) => setTimeout(resolve, sec * 1000));
          return { ok: false, status: 429 };
        }
        return { ok: resp.ok, status: resp.status };
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { expect, test } from "bun:test";
      import { fetchStatus } from "../src/http-client.ts";

      test("returns 200 ok on happy fetch", async () => {
        globalThis.fetch = async () => new Response("ok", { status: 200 });
        const res = await fetchStatus("https://api.example.test/status");
        expect(res).toEqual({ ok: true, status: 200 });
      });
      `,
      "utf8",
    );

    const report = await runAutoChaosMatrix(
      { id: "http-client", modulePath: modPath, testPath },
      {
        faultModes: [
          "http_401",
          "http_429_retry_after",
          "http_500",
          "http_404",
          "network_throw",
          "callback_hang",
        ],
        hangTimeoutMs: 60,
      },
    );

    expect(report.ok).toBe(true);
    expect(report.boundariesProbed).toEqual(["global.fetch"]);
    expect(report.faultsInjected).toBe(6);
    expect(report.hungCount).toBe(1);
    expect(report.findings.some((f) => f.faultMode === "http_429_retry_after" && f.virtualElapsedMs === 2000)).toBe(true);
    expect(report.findings.some((f) => f.faultMode === "callback_hang" && f.hung)).toBe(true);
    expect(report.findings.some((f) => f.faultMode === "http_401" && !f.faultedPassed)).toBe(true);
    expect(report.elapsedMs).toBeLessThan(1000);
  });
});
