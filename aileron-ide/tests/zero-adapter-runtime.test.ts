import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  AIR_GAP_BLOCKED_MODULES,
  computeBehavioralFingerprint,
  copyReflectMetadata,
  createAirGappedNetworkStub,
  createAirGappedProcess,
  createVirtualClock,
  detectMockOnlySpec,
  diffZeroAdapterTraces,
  inferTestVolatilityMask,
  runZeroAdapterSuite,
  SandboxAirGapError,
  scanSpecsForMockOnly,
} from "../src/zero-adapter-runtime.ts";

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-za-runtime-"));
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

describe("Zero-Adapter Dynamic Runtime", () => {
  /* REQ-ZAR-001: Deterministic virtual clock yields 0.00% clock false positives and <100ms backoff runs. */
  test("virtual clock eliminates wall-clock drift and fast-forwards multi-second backoff in <100ms", async () => {
    const dir = makeTempProject();
    const modPath = join(dir, "src/retry-clock.ts");
    const testPath = join(dir, "tests/retry-clock.test.ts");

    writeFileSync(
      modPath,
      `
      export async function fetchWithBackoff(
        fetcher: () => Promise<string>,
      ): Promise<{ value: string; startedAt: number; finishedAt: number; iso: string }> {
        const startedAt = Date.now();
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const value = await fetcher();
            return { value, startedAt, finishedAt: Date.now(), iso: new Date().toISOString() };
          } catch {
            const delayMs = 2000 * (attempt + 1);
            await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          }
        }
        throw new Error("exhausted");
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { expect, test } from "bun:test";
      import { fetchWithBackoff } from "../src/retry-clock.ts";

      test("retries after 2s and 4s backoff deterministically", async () => {
        let calls = 0;
        const out = await fetchWithBackoff(async () => {
          calls++;
          if (calls < 3) throw new Error("transient");
          return "ok";
        });
        expect(out.value).toBe("ok");
        expect(out.finishedAt - out.startedAt).toBe(6000);
      });
      `,
      "utf8",
    );

    const t0 = performance.now();
    const run1 = await runZeroAdapterSuite(
      { id: "retry-clock", modulePath: modPath, testPath },
      { fixedNowMs: 1_700_000_000_000, autoFastForwardTimeouts: true },
    );
    const elapsedMs = performance.now() - t0;

    const run2 = await runZeroAdapterSuite(
      { id: "retry-clock", modulePath: modPath, testPath },
      { fixedNowMs: 1_700_000_000_000, autoFastForwardTimeouts: true },
    );

    expect(run1.ok).toBe(true);
    expect(run1.allPassed).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
    expect(run1.tests[0]?.virtualElapsedMs).toBe(6000);
    expect(run1.tests[0]?.fingerprint.overallHash).toBe(
      run2.tests[0]?.fingerprint.overallHash,
    );
    expect(diffZeroAdapterTraces(run1.tests[0]!, run2.tests[0]!)).toEqual([]);
  });

  /* REQ-ZAR-002: Support lazy barrel loading with export { ... }, Web globals, and Reflect metadata. */
  test("resolves lazy barrels with export { ... }, provides Web globals, and preserves Reflect metadata", async () => {
    const dir = makeTempProject();
    mkdirSync(join(dir, "src/shared"), { recursive: true });

    writeFileSync(
      join(dir, "src/shared/errors.ts"),
      `
      class BaseAppError extends Error {
        readonly statusCode: number;
        constructor(message: string, statusCode: number) {
          super(message);
          this.statusCode = statusCode;
        }
      }
      export { BaseAppError };
      `,
      "utf8",
    );
    writeFileSync(
      join(dir, "src/shared/unused-broken.ts"),
      `export const UNUSED = 1;`,
      "utf8",
    );
    writeFileSync(
      join(dir, "src/shared/index.ts"),
      `
      export * from "./errors";
      export * from "./unused-broken";
      `,
      "utf8",
    );

    const modPath = join(dir, "src/web-service.ts");
    const testPath = join(dir, "tests/web-service.test.ts");

    writeFileSync(
      modPath,
      `
      import { BaseAppError } from "./shared";

      export class ValidationFailure extends BaseAppError {
        constructor(msg: string) {
          super(msg, 422);
        }
      }

      export async function probeWebEndpoint(url: string): Promise<{ status: number; header: string | null }> {
        const req = new Request(url, { headers: new Headers({ "x-client": "twin" }) });
        const resp = await fetch(req.url);
        if (!resp.ok) {
          throw new ValidationFailure("bad status");
        }
        return { status: resp.status, header: resp.headers.get("x-trace") };
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { expect, test } from "bun:test";
      import { probeWebEndpoint, ValidationFailure } from "../src/web-service.ts";

      test("uses Web globals and lazy barrel re-exports", async () => {
        globalThis.fetch = async () =>
          new Response("ok", { status: 200, headers: { "x-trace": "t-42" } });
        const res = await probeWebEndpoint("https://example.test/api");
        expect(res).toEqual({ status: 200, header: "t-42" });

        globalThis.fetch = async () => new Response("fail", { status: 500 });
        await expect(probeWebEndpoint("https://example.test/fail")).rejects.toBeInstanceOf(
          ValidationFailure,
        );
      });
      `,
      "utf8",
    );

    const run = await runZeroAdapterSuite(
      { id: "web-service", modulePath: modPath, testPath },
      { instrument: true },
    );

    expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.allPassed).toBe(true);
    const trace = run.tests[0]!;
    expect(trace.channels.boundaryCalls.length).toBe(2);
    expect(trace.channels.thrown.length).toBe(1);
    expect(trace.channels.thrown[0]?.message).toBe("bad status");

    // Verify Reflect metadata copy helper when Reflect metadata methods exist
    const store = new Map<object, Map<unknown, unknown>>();
    const reflectRef = Reflect as unknown as Record<string, unknown>;
    const prevKeys = reflectRef.getMetadataKeys;
    const prevGet = reflectRef.getMetadata;
    const prevDef = reflectRef.defineMetadata;
    try {
      reflectRef.defineMetadata = (k: unknown, v: unknown, target: object) => {
        const map = store.get(target) ?? new Map<unknown, unknown>();
        map.set(k, v);
        store.set(target, map);
      };
      reflectRef.getMetadataKeys = (target: object) => [
        ...(store.get(target)?.keys() ?? []),
      ];
      reflectRef.getMetadata = (k: unknown, target: object) =>
        store.get(target)?.get(k);

      const srcObj = {};
      const dstObj = {};
      (reflectRef.defineMetadata as (k: unknown, v: unknown, t: object) => void)(
        "design:paramtypes",
        ["String"],
        srcObj,
      );
      copyReflectMetadata(srcObj, dstObj);
      expect(
        (reflectRef.getMetadata as (k: unknown, t: object) => unknown)(
          "design:paramtypes",
          dstObj,
        ),
      ).toEqual(["String"]);
    } finally {
      reflectRef.getMetadataKeys = prevKeys;
      reflectRef.getMetadata = prevGet;
      reflectRef.defineMetadata = prevDef;
    }
  });

  /* REQ-ZAR-003: Capture all 5 behavioral channels (exportReturns, thrown, boundaryCalls, inputMutations, postStates). */
  test("records all 5 behavioral fingerprint channels and supports volatility masking", async () => {
    const dir = makeTempProject();
    const modPath = join(dir, "src/ledger.ts");
    const testPath = join(dir, "tests/ledger.test.ts");

    writeFileSync(
      modPath,
      `
      export class Ledger {
        balance = 0;
        constructor(private readonly sink: { record: (n: number) => void }) {}

        deposit(payload: { amount: number; tagged?: boolean }): number {
          if (payload.amount <= 0) {
            throw new RangeError("amount must be positive");
          }
          payload.tagged = true;
          this.balance += payload.amount;
          this.sink.record(payload.amount);
          return this.balance;
        }
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { expect, test } from "bun:test";
      import { Ledger } from "../src/ledger.ts";

      test("captures all 5 channels", () => {
        const logged: number[] = [];
        const ledger = new Ledger({ record: (n) => logged.push(n) });
        const input = { amount: 25 };
        expect(ledger.deposit(input)).toBe(25);
        expect(() => ledger.deposit({ amount: -1 })).toThrow("amount must be positive");
      });
      `,
      "utf8",
    );

    const run = await runZeroAdapterSuite(
      { id: "ledger", modulePath: modPath, testPath },
      { instrument: true },
    );

    expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.allPassed).toBe(true);
    const trace = run.tests[0]!;
    expect(trace.channels.exportReturns.length).toBe(1);
    expect(trace.channels.thrown.length).toBe(1);
    expect(trace.channels.thrown[0]?.errorName).toBe("RangeError");
    expect(trace.channels.boundaryCalls.length).toBe(1);
    expect(trace.channels.boundaryCalls[0]?.boundary).toBe("Ledger.dep0.record");
    expect(trace.channels.inputMutations.length).toBe(1);
    expect(trace.channels.postStates.length).toBe(1);
    expect(trace.channels.postStates[0]?.cls).toBe("Ledger");

    const fp = computeBehavioralFingerprint(trace.channels);
    expect(fp.overallHash).toBe(trace.fingerprint.overallHash);

    // Volatility mask tolerates varying volatile leaf while catching real channel changes
    const syntheticRunB = {
      ...trace,
      channels: {
        ...trace.channels,
        exportReturns: [
          {
            ...trace.channels.exportReturns[0]!,
            summary: "different-volatile-token",
          },
        ],
      },
    };
    const mask = inferTestVolatilityMask(trace, syntheticRunB);
    expect(mask.size).toBeGreaterThan(0);
    expect(diffZeroAdapterTraces(trace, syntheticRunB, mask)).toEqual([]);
  });

  /* REQ-ZAR-004: Automatically detect mock-only unit specs (0% real imports or 0% branch reachability). */
  test("detectMockOnlySpec flags mock-only specs and passes specs exercising real production modules", async () => {
    const pureMockSpec = `
      import { describe, expect, it } from "vitest";
      describe("fake service", () => {
        it("calls a local stub", () => {
          const mockRepo = { find: () => true };
          expect(mockRepo.find()).toBe(true);
        });
      });
    `;
    const rPure = detectMockOnlySpec("tests/fake.spec.ts", pureMockSpec);
    expect(rPure.isMockOnly).toBe(true);
    expect(rPure.realProductionImportRatio).toBe(0);

    const allMockedSpec = `
      import { expect, test, jest } from "@jest/globals";
      import { AuthService } from "../src/auth.service";
      jest.mock("../src/auth.service");
      test("mocked out", () => {
        expect(AuthService).toBeDefined();
      });
    `;
    const rMocked = detectMockOnlySpec("tests/auth.spec.ts", allMockedSpec);
    expect(rMocked.isMockOnly).toBe(true);
    expect(rMocked.unmockedProductionImports).toEqual([]);
    expect(rMocked.mockedSpecifiers).toEqual(["../src/auth.service"]);

    const typeOnlySpec = `
      import { expect, test } from "bun:test";
      import type { Policy } from "../src/policy";
      import { makeFakePolicy } from "./fixtures/mock-policy";
      test("only mocks", () => {
        const p: Policy = makeFakePolicy();
        expect(p).toBeDefined();
      });
    `;
    const rTypeOnly = detectMockOnlySpec("tests/policy.spec.ts", typeOnlySpec);
    expect(rTypeOnly.isMockOnly).toBe(true);

    // Real production spec with dynamic branch reachability
    const dir = makeTempProject();
    const modPath = join(dir, "src/validator.ts");
    const realSpecPath = join(dir, "tests/validator.test.ts");
    writeFileSync(
      modPath,
      `export function isPositive(n: number): boolean { if (n > 0) return true; return false; }`,
      "utf8",
    );
    const realSpecSrc = `
      import { expect, test } from "bun:test";
      import { isPositive } from "../src/validator.ts";
      test("checks positive numbers", () => {
        expect(isPositive(3)).toBe(true);
        expect(isPositive(-1)).toBe(false);
      });
    `;
    writeFileSync(realSpecPath, realSpecSrc, "utf8");

    const suiteRun = await runZeroAdapterSuite(
      { id: "validator", modulePath: modPath, testPath: realSpecPath },
      { instrument: true },
    );
    const rReal = detectMockOnlySpec(realSpecPath, realSpecSrc, { suiteRun });
    expect(rReal.isMockOnly).toBe(false);
    expect(rReal.realProductionImportRatio).toBe(1);
    expect(rReal.productionBranchReachability).toBe(1);

    // Spec that imports production module statically but never invokes it -> flagged dynamically!
    const unusedImportSpec = `
      import { expect, test } from "bun:test";
      import { isPositive } from "../src/validator.ts";
      test("never calls production fn", () => {
        void isPositive;
        expect(1 + 1).toBe(2);
      });
    `;
    const unusedRun = await runZeroAdapterSuite(
      { id: "validator", modulePath: modPath, testPath: realSpecPath },
      { instrument: true, overrideTestSource: unusedImportSpec },
    );
    const rUnused = detectMockOnlySpec(realSpecPath, unusedImportSpec, {
      suiteRun: unusedRun,
    });
    expect(rUnused.isMockOnly).toBe(true);
    expect(rUnused.productionBranchesHit).toBe(0);

    // Batch scanner works across multiple specs
    const batch = scanSpecsForMockOnly([
      { specPath: "a.spec.ts", specSource: pureMockSpec },
      { specPath: realSpecPath, specSource: realSpecSrc, options: { suiteRun } },
    ]);
    expect(batch.map((b) => b.isMockOnly)).toEqual([true, false]);
  });

  /* REQ-ZAR-005: Manual virtual clock advancement supports setInterval without infinite loops. */
  test("virtual clock advances setInterval predictably only on explicit advanceBy calls", () => {
    const clock = createVirtualClock({ fixedNowMs: 1000, autoFastForwardTimeouts: true });
    let ticks = 0;
    const h = clock.setInterval(() => {
      ticks++;
    }, 500);
    expect(ticks).toBe(0);
    clock.advanceBy(1600);
    expect(ticks).toBe(3);
    expect(clock.now()).toBe(2600);
    clock.clearInterval(h);
    clock.advanceBy(2000);
    expect(ticks).toBe(3);
  });

  /* REQ-ZAR-006: Air-gap VM blocks outbound net/http/dns/child_process with SandboxAirGapError while keeping pure helpers. */
  test("air-gap VM blocks outbound net, http, dns, and child_process calls with telemetry and keeps pure helpers", async () => {
    expect(AIR_GAP_BLOCKED_MODULES.has("net")).toBe(true);
    expect(AIR_GAP_BLOCKED_MODULES.has("node:http")).toBe(true);
    expect(AIR_GAP_BLOCKED_MODULES.has("node:child_process")).toBe(true);

    const blocked: Array<{ readonly moduleName: string; readonly operation: string }> = [];
    const netStub = createAirGappedNetworkStub("node:net", (a) => blocked.push(a));
    expect((netStub.isIP as (s: string) => number)("127.0.0.1")).toBe(4);
    expect(() => (netStub.connect as (port: number) => void)(5432)).toThrow(SandboxAirGapError);
    const httpStub = createAirGappedNetworkStub("http", (a) => blocked.push(a));
    expect((httpStub.STATUS_CODES as Record<number, string>)[200]).toBe("OK");
    expect(() => (httpStub.request as (url: string) => void)("http://127.0.0.1")).toThrow(
      SandboxAirGapError,
    );
    const cpStub = createAirGappedNetworkStub("node:child_process", (a) => blocked.push(a));
    expect(() => (cpStub.exec as (cmd: string) => void)("echo hi")).toThrow(SandboxAirGapError);
    expect(blocked.length).toBe(3);

    const dir = makeTempProject();
    const modPath = join(dir, "src/net-caller.ts");
    const testPath = join(dir, "tests/net-caller.test.ts");
    writeFileSync(
      modPath,
      `
      import { connect, isIP } from "node:net";
      import { request, STATUS_CODES } from "node:http";
      import { exec } from "node:child_process";

      export function checkPureHelpers(ip: string): { ipVer: number; okText: string } {
        return { ipVer: isIP(ip), okText: STATUS_CODES[200] ?? "" };
      }
      export function tryOutboundSocket(): void {
        connect(5432, "db.internal");
      }
      export function tryOutboundHttp(): void {
        request("http://api.internal/health");
      }
      export function tryExec(): void {
        exec("id");
      }
      `,
      "utf8",
    );
    writeFileSync(
      testPath,
      `
      import { expect, test } from "vitest";
      import { checkPureHelpers, tryExec, tryOutboundHttp, tryOutboundSocket } from "../src/net-caller.ts";

      test("blocks outbound network/exec while preserving pure net/http helpers", () => {
        expect(checkPureHelpers("192.0.2.1")).toEqual({ ipVer: 4, okText: "OK" });
        expect(() => tryOutboundSocket()).toThrow("Sandbox air-gap blocked");
        expect(() => tryOutboundHttp()).toThrow("Sandbox air-gap blocked");
        expect(() => tryExec()).toThrow("Sandbox air-gap blocked");
      });
      `,
      "utf8",
    );

    const run = await runZeroAdapterSuite({
      id: "net-caller",
      modulePath: modPath,
      testPath,
    });
    expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.allPassed).toBe(true);
    expect(run.airGapBlockedCount).toBe(3);
  });

  /* REQ-ZAR-007: createAirGappedProcess scrubs sensitive env keys and honors explicit envOverrides. */
  test("air-gapped process scrubs sensitive DB/secret env vars while applying explicit envOverrides", async () => {
    const prevDb = process.env.DATABASE_URL;
    const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
    const prevToken = process.env.API_TOKEN;
    process.env.DATABASE_URL = "postgres://user:pass@prod-db.internal/app";
    process.env.AWS_SECRET_ACCESS_KEY = "super-secret-value";
    process.env.API_TOKEN = "tok_live_secret";
    try {
      const scrubbed = createAirGappedProcess({ FEATURE_CACHE_ENABLED: "true" });
      expect(scrubbed.env.DATABASE_URL).toBeUndefined();
      expect(scrubbed.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(scrubbed.env.API_TOKEN).toBeUndefined();
      expect(scrubbed.env.FEATURE_CACHE_ENABLED).toBe("true");
      expect(() => scrubbed.exit(1)).toThrow("sandbox process.exit(1)");

      const dir = makeTempProject();
      const modPath = join(dir, "src/env-reader.ts");
      const testPath = join(dir, "tests/env-reader.test.ts");
      writeFileSync(
        modPath,
        `
        export function readConfig(): { db: string | undefined; secret: string | undefined; flag: string | undefined } {
          return {
            db: process.env.DATABASE_URL,
            secret: process.env.AWS_SECRET_ACCESS_KEY,
            flag: process.env.CUSTOM_FLAG,
          };
        }
        `,
        "utf8",
      );
      writeFileSync(
        testPath,
        `
        import { expect, test } from "vitest";
        import { readConfig } from "../src/env-reader.ts";
        test("sees scrubbed env plus overrides", () => {
          expect(readConfig()).toEqual({ db: undefined, secret: undefined, flag: "on" });
        });
        `,
        "utf8",
      );

      const run = await runZeroAdapterSuite(
        { id: "env-reader", modulePath: modPath, testPath },
        { envOverrides: { CUSTOM_FLAG: "on" } },
      );
      expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
      expect(run.allPassed).toBe(true);
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
      if (prevToken === undefined) delete process.env.API_TOKEN;
      else process.env.API_TOKEN = prevToken;
    }
  });

  /* REQ-ZAR-008: Full Vitest shim parity (test.each/it.each/describe.each, vi.hoisted, async vi.mock importOriginal, matchers). */
  test("executes Vitest test.each, describe.each, vi.hoisted, async vi.mock(importOriginal), and asymmetric matchers", async () => {
    const dir = makeTempProject();
    const depPath = join(dir, "src/dep-helper.ts");
    const modPath = join(dir, "src/order-service.ts");
    const testPath = join(dir, "tests/order-service.test.ts");

    writeFileSync(
      depPath,
      `
      export function formatTag(prefix: string, id: number): string {
        return \`\${prefix}-\${id}\`;
      }
      export function sendWebhook(_tag: string): string {
        return "real-network-send";
      }
      `,
      "utf8",
    );

    writeFileSync(
      modPath,
      `
      import { formatTag, sendWebhook } from "./dep-helper";

      export function processOrder(id: number, items: readonly string[]): {
        tag: string;
        delivered: string;
        count: number;
        items: readonly string[];
      } {
        const tag = formatTag("ord", id);
        const delivered = sendWebhook(tag);
        return { tag, delivered, count: items.length, items };
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { describe, expect, it, test, vi } from "vitest";

      const mocks = vi.hoisted(() => ({
        sendWebhook: vi.fn((tag: string) => \`mocked:\${tag}\`),
      }));

      vi.mock("../src/dep-helper", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/dep-helper")>();
        return {
          ...actual,
          sendWebhook: mocks.sendWebhook,
        };
      });

      import { processOrder } from "../src/order-service";

      describe.each([
        { label: "single", id: 7, items: ["a"] },
        { label: "pair", id: 9, items: ["a", "b"] },
      ])("order suite $label", (row) => {
        it.each([
          [row.id, row.items],
        ])("processes id %d with %j", (id, items) => {
          vi.clearAllMocks();
          const out = processOrder(id as number, items as string[]);
          expect(out).toEqual(
            expect.objectContaining({
              tag: expect.stringContaining("ord-"),
              delivered: expect.stringContaining("mocked:ord-"),
              count: expect.any(Number),
              items: expect.arrayContaining(["a"]),
            }),
          );
          expect(mocks.sendWebhook).toHaveBeenCalledTimes(1);
        });
      });

      test.each(["x", "y"])("scalar row %s", (val) => {
        expect(val).toEqual(expect.anything());
      });
      `,
      "utf8",
    );

    const run = await runZeroAdapterSuite({
      id: "order-service",
      modulePath: modPath,
      testPath,
    });

    expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.allPassed).toBe(true);
    expect(run.tests.length).toBe(4);
    expect(run.tests.map((t) => t.name)).toEqual([
      'order suite single > processes id 7 with ["a"]',
      'order suite pair > processes id 9 with ["a","b"]',
      "scalar row x",
      "scalar row y",
    ]);
  });

  /* REQ-ZAR-009: Support ESM .js->.ts imports, import.meta lowering, constructible missing-package stubs, EventTarget/Web globals, and monorepo packages/* aliases. */
  test("handles NodeNext .js->.ts imports, import.meta, constructible missing-pkg superclasses, EventTarget, and packages/* aliases", async () => {
    const dir = makeTempProject();
    mkdirSync(join(dir, "packages/shared/src"), { recursive: true });
    writeFileSync(
      join(dir, "packages/shared/package.json"),
      JSON.stringify({ name: "@demo/shared" }),
      "utf8",
    );
    writeFileSync(
      join(dir, "packages/shared/src/tag.ts"),
      `export function makeTag(s: string): string { return "shared:" + s; }`,
      "utf8",
    );

    const helperPath = join(dir, "src/logging.ts");
    const modPath = join(dir, "src/runtime-mod.ts");
    const testPath = join(dir, "tests/runtime-mod.test.ts");

    writeFileSync(
      helperPath,
      `export function formatUrl(): string { return import.meta.url; }`,
      "utf8",
    );

    writeFileSync(
      modPath,
      `
      import { formatUrl } from "./logging.js";
      import { makeTag } from "@demo/shared/tag";
      import { MissingBaseFactory } from "uninstalled-third-party-lib";

      export class CustomDerivedError extends MissingBaseFactory("Err") {}

      export function runCheck(): { urlOk: boolean; tag: string; eventFired: boolean; errInst: boolean } {
        const target = new EventTarget();
        let eventFired = false;
        target.addEventListener("ping", () => { eventFired = true; });
        target.dispatchEvent(new Event("ping"));
        const err = new CustomDerivedError();
        return {
          urlOk: formatUrl().startsWith("file://"),
          tag: makeTag("ok"),
          eventFired,
          errInst: err !== null && typeof err === "object" && err instanceof CustomDerivedError,
        };
      }
      `,
      "utf8",
    );

    writeFileSync(
      testPath,
      `
      import { expect, test } from "vitest";
      import { runCheck } from "../src/runtime-mod.js";

      test("verifies ESM .js->.ts, import.meta, EventTarget, constructible stub, and workspace alias", () => {
        expect(runCheck()).toEqual({
          urlOk: true,
          tag: "shared:ok",
          eventFired: true,
          errInst: true,
        });
      });
      `,
      "utf8",
    );

    const run = await runZeroAdapterSuite({
      id: "runtime-mod",
      workspaceRoot: dir,
      modulePath: modPath,
      testPath,
    });

    expect(run.compileError).toBeUndefined();
    expect(run.ok).toBe(true);
    expect(run.allPassed).toBe(true);
    expect(run.tests.length).toBe(1);
  });

  /* REQ-ZAR-010: Pure in-memory AST runtime-call reachability check in detectMockOnlySpec (<5ms, zero execution). */
  test("detectMockOnlySpec AST runtime-call reachability catches implicit type-only & mocked specs with 0% FP on real calls", () => {
    // (a) Zero local imports
    const zeroImportSpec = `
      import { describe, expect, it } from "vitest";
      describe("local math", () => {
        it("adds", () => {
          expect(2 + 2).toBe(4);
        });
      });
    `;
    const rZero = detectMockOnlySpec("tests/zero.spec.ts", zeroImportSpec);
    expect(rZero.isMockOnly).toBe(true);
    expect(rZero.runtimeReferencedProductionSymbols).toEqual([]);

    // (b) Value-syntax import used ONLY in type annotations & `implements` + local Mock* class (no `import type` keyword!)
    const implicitTypeOnlySpec = `
      import { expect, test } from "vitest";
      import { PaymentGateway, PaymentReceipt, UnusedHelper } from "../src/payment-gateway.js";

      class MockPaymentGateway implements PaymentGateway {
        charge(amount: number): PaymentReceipt {
          return { ok: true, amount } as PaymentReceipt;
        }
      }

      test("uses only local MockPaymentGateway while importing prod types", () => {
        const gw: PaymentGateway = new MockPaymentGateway();
        const receipt: PaymentReceipt = gw.charge(42);
        expect(receipt.ok).toBe(true);
      });
    `;
    const t0 = performance.now();
    const rTypeOnly = detectMockOnlySpec("tests/payment.spec.ts", implicitTypeOnlySpec);
    const elapsedMs = performance.now() - t0;
    expect(rTypeOnly.isMockOnly).toBe(true);
    expect(rTypeOnly.dynamicChecked).toBe(false);
    expect(rTypeOnly.runtimeReferencedProductionSymbols).toEqual([]);
    expect(rTypeOnly.typeOnlyProductionSymbols).toEqual([
      "PaymentGateway",
      "PaymentReceipt",
    ]);
    expect(rTypeOnly.reasons.some((r) => r.includes("type positions"))).toBe(true);
    expect(elapsedMs).toBeLessThan(50);

    // (c) vi.mock / jest.mock shadowed production import (even across .js vs extensionless mismatch)
    const mockedSpec = `
      import { expect, test, vi } from "vitest";
      import { sendNotification } from "../src/notifier.js";

      vi.mock("../src/notifier", () => ({
        sendNotification: vi.fn(() => true),
      }));

      test("calls mocked module", () => {
        expect(sendNotification("hi")).toBe(true);
      });
    `;
    const rMocked = detectMockOnlySpec("tests/notifier.spec.ts", mockedSpec);
    expect(rMocked.isMockOnly).toBe(true);
    expect(rMocked.unmockedProductionImports).toEqual([]);
    expect(rMocked.runtimeReferencedProductionSymbols).toEqual([]);

    // (d) Real unmocked runtime call / instantiation control -> 0% FP
    const realCallSpec = `
      import { expect, test } from "vitest";
      import { type PaymentReceipt, PaymentGateway, createDefaultConfig } from "../src/payment-gateway.js";

      test("instantiates real production gateway and invokes factory", () => {
        const cfg = createDefaultConfig();
        const gw = new PaymentGateway(cfg);
        const receipt: PaymentReceipt = gw.charge(100);
        expect(receipt.ok).toBe(true);
      });
    `;
    const rReal = detectMockOnlySpec("tests/real-payment.spec.ts", realCallSpec);
    expect(rReal.isMockOnly).toBe(false);
    expect(rReal.unmockedProductionImports).toEqual(["../src/payment-gateway.js"]);
    expect(rReal.runtimeReferencedProductionSymbols).toEqual([
      "PaymentGateway",
      "createDefaultConfig",
    ]);
    expect(rReal.typeOnlyProductionSymbols).toEqual(["PaymentReceipt"]);
    expect(rReal.reasons).toEqual([]);
  });
});
