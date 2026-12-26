import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AstMerkleCache } from "../src/ast-merkle-cache.ts";
import {
  autoDiscoverSpecsForTargets,
  runDynamicTwinVerify,
  runHybridVerification,
  type WorldDbBridgeHook,
} from "../src/hybrid-twin-engine.ts";

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "aileron-hybrid-engine-"));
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

describe("HybridTwinEngine zero-manual-wiring verification", () => {
  /* REQ-HYB-001: Confirm unsettled callback/stream hangs dynamically and refute safe guarded implementations with 0% FP. */
  test("confirms real unsettled stream/callback hangs and refutes guarded safe controls with zero manual adapters", async () => {
    const ws = makeTempWorkspace();
    const buggyStreamFile = join(ws, "src/body-reader.ts");
    const safeStreamFile = join(ws, "src/safe-body-reader.ts");
    const buggyBrokerFile = join(ws, "src/broker-client.ts");

    writeFileSync(
      buggyStreamFile,
      `
      export function readBody(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let buf = "";
          req.on("data", (chunk: unknown) => { buf += String(chunk); });
          req.on("end", () => resolve(buf));
          req.on("error", reject);
        });
      }
      `,
      "utf8",
    );

    writeFileSync(
      safeStreamFile,
      `
      export function readBodySafe(req: { on: (ev: string, fn: (...a: unknown[]) => void) => void }): Promise<string> {
        return new Promise<string>((resolve, reject) => {
          let done = false;
          let buf = "";
          req.on("data", (chunk: unknown) => { buf += String(chunk); });
          req.on("end", () => { if (!done) { done = true; resolve(buf); } });
          req.on("aborted", () => { if (!done) { done = true; reject(new Error("aborted")); } });
          req.on("close", () => { if (!done) { done = true; reject(new Error("closed")); } });
          req.on("error", (err: unknown) => { if (!done) { done = true; reject(err); } });
        });
      }
      `,
      "utf8",
    );

    writeFileSync(
      buggyBrokerFile,
      `
      export class BrokerClient {
        constructor(private readonly client: { unsubscribe: (t: string, cb: (e?: Error | null) => void) => void }) {}
        unsubscribeTopic(topic: string): Promise<void> {
          return new Promise<void>((resolve, reject) => {
            this.client.unsubscribe(topic, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
        }
      }
      `,
      "utf8",
    );

    const astCache = new AstMerkleCache();
    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: [
        "src/body-reader.ts",
        "src/safe-body-reader.ts",
        "src/broker-client.ts",
      ],
      hangTimeoutMs: 40,
      astCache,
    });

    expect(report.mode).toBe("hybrid");
    expect(report.astParseCount).toBe(3);
    expect(Object.keys(report.merkleRoots).sort()).toEqual([
      "src/body-reader.ts",
      "src/broker-client.ts",
      "src/safe-body-reader.ts",
    ]);

    // Both buggy hang hotspots dynamically confirmed
    expect(
      report.confirmed.some(
        (f) => f.file === "src/body-reader.ts" && f.kind === "unsettled-callback-promise",
      ),
    ).toBe(true);
    expect(
      report.confirmed.some(
        (f) => f.file === "src/broker-client.ts" && f.kind === "unsettled-callback-promise",
      ),
    ).toBe(true);

    // Safe guarded stream reader produces 0 confirmed findings and 0 dynamicOnly findings
    expect(report.confirmed.some((f) => f.file === "src/safe-body-reader.ts")).toBe(false);
    expect(report.dynamicOnly.some((f) => f.file === "src/safe-body-reader.ts")).toBe(false);
  });

  /* REQ-HYB-002: Surface dynamic-only defects (clone corruption, empty-string validation bypass, unguarded empty JSON body) and flag mock-only specs automatically. */
  test("surfaces dynamic-only defects and detects mock-only specs automatically with zero manual adapters", async () => {
    const ws = makeTempWorkspace();

    writeFileSync(
      join(ws, "src/utils.ts"),
      `
      export function clonePayload(input: unknown): unknown {
        return JSON.parse(JSON.stringify(input));
      }

      export function validateSerialCode(val: string): boolean {
        if (val && !/^[A-Z0-9]{6}$/.test(val)) return false;
        return true;
      }

      export async function fetchConfig(url: string): Promise<unknown> {
        const resp = await fetch(url);
        const text = await resp.text();
        return JSON.parse(text);
      }
      `,
      "utf8",
    );

    writeFileSync(
      join(ws, "tests/mock-only.spec.ts"),
      `
      import { expect, test } from "bun:test";
      test("mocks everything locally", () => {
        const stub = { run: () => 42 };
        expect(stub.run()).toBe(42);
      });
      `,
      "utf8",
    );

    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/utils.ts"],
      hangTimeoutMs: 50,
    });

    const kinds = new Set(report.dynamicOnly.map((f) => f.kind));
    expect(kinds.has("clone-integrity-corruption")).toBe(true);
    expect(kinds.has("empty-string-validation-bypass")).toBe(true);
    expect(kinds.has("unguarded-empty-json-body")).toBe(true);
    expect(report.mockOnlySpecs.length).toBe(1);
    expect(report.mockOnlySpecs[0]?.isMockOnly).toBe(true);
  });

  /* REQ-HYB-003: Support pluggable worldDbBridge and prodSeededSchedule hooks cleanly. */
  test("delegates DB hotspots to worldDbBridge and respects prodSeededSchedule", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src/order-repo.ts"),
      `
      export class OrderRepo {
        constructor(private readonly db: { deleteOld: (id: string) => Promise<void>; save: (rec: unknown) => Promise<void> }) {}
        async replaceOrder(id: string, rec: unknown): Promise<void> {
          await this.db.deleteOld(id);
          await this.db.save(rec);
        }
      }
      `,
      "utf8",
    );

    let bridgeCalled = 0;
    const worldDbBridge: WorldDbBridgeHook = (req) => {
      bridgeCalled++;
      if (req.hotspot.kind === "destructive-effect-before-commit") {
        return {
          status: "confirmed",
          witnessMode: "uncertain-commit-no-reconcile",
          evidence: "Injected commit fault proved destructive pre-commit write",
          elapsedMs: 1.2,
        };
      }
      return {
        status: "refuted",
        evidence: "Guard verified dynamically",
        elapsedMs: 0.8,
      };
    };

    let scheduleCalled = 0;
    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/order-repo.ts"],
      worldDbBridge,
      prodSeededSchedule: ({ defaultModes }) => {
        scheduleCalled++;
        return defaultModes.slice(0, 3);
      },
    });

    expect(scheduleCalled).toBe(1);
    expect(bridgeCalled).toBeGreaterThan(0);
    expect(
      report.confirmed.some((f) => f.kind === "destructive-effect-before-commit"),
    ).toBe(true);
  });

  /* REQ-HYB-004: runDynamicTwinVerify reuses unchanged targets via Merkle roots and emits 5-channel diffs on changes. */
  test("runDynamicTwinVerify reuses unchanged revisions via AST Merkle root and reports 5-channel behavioral diffs", async () => {
    const ws = makeTempWorkspace();
    const modPath = join(ws, "src/pricing.ts");
    const specPath = join(ws, "tests/pricing.test.ts");

    const v1 = `
      export function computePrice(units: number): { total: number; tag: string } {
        return { total: units * 10, tag: "v1" };
      }
    `;
    const v2 = `
      export function computePrice(units: number): { total: number; tag: string } {
        return { total: units * 10, tag: "v2" };
      }
    `;

    writeFileSync(modPath, v1, "utf8");
    writeFileSync(
      specPath,
      `
      import { expect, test } from "bun:test";
      import { computePrice } from "../src/pricing.ts";
      test("checks total only", () => {
        expect(computePrice(3).total).toBe(30);
      });
      `,
      "utf8",
    );

    const disc = autoDiscoverSpecsForTargets(ws, ["src/pricing.ts"]);
    expect(disc.specByTarget.get("src/pricing.ts")?.length).toBe(1);

    const astCache = new AstMerkleCache();
    const first = await runDynamicTwinVerify({
      workspaceRoot: ws,
      targetPaths: ["src/pricing.ts"],
      astCache,
    });
    expect(first.executedTargets).toEqual(["src/pricing.ts"]);
    expect(first.reusedTargets).toEqual([]);
    expect(first.suiteResults[0]?.allPassed).toBe(true);

    // Comment-only change reuses via Merkle root without re-executing
    const reused = await runDynamicTwinVerify({
      workspaceRoot: ws,
      targetPaths: ["src/pricing.ts"],
      files: { "src/pricing.ts": "// doc comment\n" + v1 },
      baseRevisionSnapshot: { "src/pricing.ts": first.merkleRoots["src/pricing.ts"]! },
      astCache,
    });
    expect(reused.reusedTargets).toEqual(["src/pricing.ts"]);
    expect(reused.executedTargets).toEqual([]);

    // Silent field mutation (tag: v1 -> v2) keeps unit test green but triggers exportReturns channel diff!
    const changed = await runDynamicTwinVerify({
      workspaceRoot: ws,
      targetPaths: ["src/pricing.ts"],
      files: { "src/pricing.ts": v2 },
      baseRevisionSnapshot: { "src/pricing.ts": v1 },
      astCache,
    });
    expect(changed.executedTargets).toEqual(["src/pricing.ts"]);
    expect(changed.suiteResults[0]?.allPassed).toBe(true);
    expect(changed.behavioralDiffs.length).toBe(1);
    expect(changed.behavioralDiffs[0]?.changedChannels).toContain("exportReturns");
  });

  /* REQ-HYB-005: Sandbox traps process.exit, preserves cross-realm Map/Set/Date/RegExp/Buffer instanceof, and avoids mockOnlySpecs FPs/duplicates on failed VM loads. */
  test("traps process.exit, avoids cross-realm clone FP, and deduplicates/guards mockOnlySpecs on VM failures", async () => {
    const ws = makeTempWorkspace();

    // 1. Entrypoint calling process.exit(1) must be trapped in sandbox without killing host process
    writeFileSync(
      join(ws, "src/cli-entry.ts"),
      `
      if (process.env.FORCE_EXIT !== "0") {
        process.exit(1);
      }
      export const ok = true;
      `,
      "utf8",
    );

    // 2. Clean deepClone using instanceof Map/Set/Date/RegExp/WeakMap/Buffer must have 0% FP inside VM
    writeFileSync(
      join(ws, "src/clean-cache.ts"),
      `
      export class CleanCache {
        deepClone(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
          if (value === null || typeof value !== "object") return value;
          if (Buffer.isBuffer(value)) return Buffer.from(value);
          if (value instanceof Date) return new Date(value.getTime());
          if (value instanceof RegExp) return new RegExp(value.source, value.flags);
          if (seen.has(value)) return seen.get(value);
          if (value instanceof Map) {
            const out = new Map<unknown, unknown>();
            seen.set(value, out);
            for (const [k, v] of value.entries()) out.set(this.deepClone(k, seen), this.deepClone(v, seen));
            return out;
          }
          if (value instanceof Set) {
            const out = new Set<unknown>();
            seen.set(value, out);
            for (const item of value.values()) out.add(this.deepClone(item, seen));
            return out;
          }
          if (Array.isArray(value)) {
            const arr: unknown[] = [];
            seen.set(value, arr);
            for (const item of value) arr.push(this.deepClone(item, seen));
            return arr;
          }
          const copy: Record<string, unknown> = {};
          seen.set(value, copy);
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            copy[k] = this.deepClone(v, seen);
          }
          return copy;
        }
      }
      `,
      "utf8",
    );

    // 3. Real spec whose test throws in VM harness (e.g. unsupported framework helper) must NOT be flagged mock-only
    writeFileSync(
      join(ws, "tests/clean-cache.test.ts"),
      `
      import { expect, test } from "bun:test";
      import { CleanCache } from "../src/clean-cache.ts";
      test("harness error before reaching code", () => {
        const ready = false;
        if (!ready) throw new Error("simulated importOriginal harness error");
        const cache = new CleanCache();
        expect(cache.deepClone({ a: 1 })).toEqual({ a: 1 });
      });
      `,
      "utf8",
    );

    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/cli-entry.ts", "src/clean-cache.ts"],
      hangTimeoutMs: 50,
    });

    // Survived process.exit(1) cleanly
    expect(report.mode).toBe("hybrid");
    // CleanCache.deepClone produced 0 clone-integrity false positives!
    expect(
      report.dynamicOnly.some(
        (f) => f.file === "src/clean-cache.ts" && f.kind === "clone-integrity-corruption",
      ),
    ).toBe(false);
    // Failing spec was NOT falsely flagged as mock-only
    expect(report.mockOnlySpecs).toEqual([]);
  });

  /* REQ-HYB-006: Enforce strict air-gap isolation (block outbound net/http/child_process + scrub secrets) and run declarative route/env auto-probes end-to-end. */
  test("enforces air-gap isolation with airGapBlockedCount telemetry and catches declarative route and env-cache defects", async () => {
    const ws = makeTempWorkspace();

    writeFileSync(
      join(ws, "src/outbound-attempt.ts"),
      `
      import net from "node:net";
      export function tryDial(): void {
        net.connect(5432, "10.0.0.1");
      }
      try {
        tryDial();
      } catch {
        // expected SandboxAirGapError
      }
      export const leakedSecret = process.env.DATABASE_URL ?? null;
      `,
      "utf8",
    );

    writeFileSync(
      join(ws, "src/env-cache-repo.ts"),
      `
      export class TokenBlockRepo {
        private cacheEnabled: boolean;
        private items = new Set<string>();
        constructor(private readonly db: { findMany: () => Promise<Array<{ id: string }>>; findUnique: (q: unknown) => Promise<unknown> }) {
          this.cacheEnabled = process.env.TOKEN_CACHE_ENABLED === "true";
        }
        async initializeCache(): Promise<void> {
          const rows = await this.db.findMany();
          for (const r of rows) this.items.add(r.id);
        }
        async isBlocked(id: string): Promise<boolean> {
          if (this.cacheEnabled) return this.items.has(id);
          const found = await this.db.findUnique({ where: { id } });
          return found !== null;
        }
      }
      `,
      "utf8",
    );

    const prevDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://secret:pass@db.internal:5432/prod";
    try {
      const report = await runHybridVerification({
        workspaceRoot: ws,
        targetPaths: ["src/outbound-attempt.ts", "src/env-cache-repo.ts"],
        hangTimeoutMs: 50,
      });

      expect(report.airGapBlockedCount).toBeGreaterThanOrEqual(1);
      expect(
        report.dynamicOnly.some(
          (f) =>
            f.file === "src/env-cache-repo.ts" &&
            f.kind === "env-gated-cold-cache-miss",
        ),
      ).toBe(true);
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
    }
  });

  /* REQ-HYB-007: Honor AbortSignal in callback_hang, skip framework registrar FPs, and allow unbound http.createServer + failing DI container under air-gap. */
  test("avoids callback_hang FP on AbortSignal-guarded fetch and loads http server module safely under air-gap", async () => {
    const ws = makeTempWorkspace();

    // 1. AbortSignal-guarded fetch caller must yield 0 callback_hang FPs
    writeFileSync(
      join(ws, "src/safe-fetch.ts"),
      `
      export async function fetchWithTimeout(
        url: string,
        fetchImpl: typeof fetch,
      ): Promise<string> {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 500);
        try {
          const res = await fetchImpl(url, { signal: ac.signal });
          return await res.text();
        } catch {
          return "timed-out";
        } finally {
          clearTimeout(timer);
        }
      }
      `,
      "utf8",
    );
    writeFileSync(
      join(ws, "tests/safe-fetch.test.ts"),
      `
      import { expect, test } from "bun:test";
      import { fetchWithTimeout } from "../src/safe-fetch.ts";
      test("returns body on ok fetch", async () => {
        const out = await fetchWithTimeout("https://example.test", async () => new Response("ok", { status: 200 }));
        expect(out).toBe("ok");
      });
      `,
      "utf8",
    );

    // 2. Module importing http.createServer + a DI container that attempts net.connect still loads cleanly under air-gap
    writeFileSync(
      join(ws, "src/container.ts"),
      `
      import net from "node:net";
      net.connect(5432, "10.0.0.1");
      export const container = { get: () => ({}) };
      `,
      "utf8",
    );
    writeFileSync(
      join(ws, "src/health-server.ts"),
      `
      import * as http from "node:http";
      import { container } from "./container";
      export class HealthServer {
        private server = http.createServer(() => {});
        private checker: (() => boolean) | null = null;
        setConnectionChecker(fn: () => boolean): void { this.checker = fn; }
        handleRequest(_req: unknown, res: { writeHead: (c: number) => void; end: (b: string) => void }): void {
          void this.server;
          void this.checker;
          void container.get("dep");
          res.writeHead(200);
          res.end(JSON.stringify({ status: "healthy", checks: { mqttConnected: true } }));
        }
      }
      `,
      "utf8",
    );

    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/safe-fetch.ts", "src/health-server.ts"],
      hangTimeoutMs: 50,
    });

    expect(
      report.dynamicOnly.some(
        (f) => f.file === "src/safe-fetch.ts" && f.kind === "auto-chaos-hang:callback_hang",
      ),
    ).toBe(false);
    expect(
      report.dynamicOnly.some(
        (f) => f.file === "src/health-server.ts" && f.kind === "hardcoded-health-status",
      ),
    ).toBe(true);
    expect(report.airGapBlockedCount).toBeGreaterThanOrEqual(1);
  });

  /* REQ-HYB-008: Support JavaScript (.js) targets and CommonJS Express chained response.sendStatus/status.json endpoints. */
  test("audits plain JavaScript (.js) Express endpoints with chained sendStatus().end() and status().json()", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(
      join(ws, "src/chat-endpoint.js"),
      `
      function chatEndpoints(app) {
        app.post("/chat", async (_req, response) => {
          const resp = await fetch("https://llm.internal/chat");
          const raw = await resp.text();
          const data = JSON.parse(raw);
          return response.status(200).json(data);
        });
      }
      module.exports = { chatEndpoints };
      `,
      "utf8",
    );

    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/chat-endpoint.js"],
      hangTimeoutMs: 50,
    });

    expect(typeof report.merkleRoots["src/chat-endpoint.js"]).toBe("string");
    expect(
      report.dynamicOnly.some(
        (f) =>
          f.file === "src/chat-endpoint.js" &&
          f.kind === "unguarded-empty-json-body",
      ),
    ).toBe(true);
  });

  /* REQ-HYB-009: Wire pure AST param-mutation and lossy-clone detectors into Stage 1 with 0% FP on structuredClone/safe copies. */
  test("surfaces Stage 1 in-place-param-mutation and lossy-generic-clone findings with 0% FP on safe structuredClone controls", async () => {
    const ws = makeTempWorkspace();

    writeFileSync(
      join(ws, "src/mutator-and-clone.ts"),
      `
      export async function persistOrder(order: { status: string }, save: (o: unknown) => Promise<void>): Promise<void> {
        order.status = "committed";
        await save(order);
      }

      export function cloneRecord(input: unknown): unknown {
        return JSON.parse(JSON.stringify(input));
      }

      export function safeCloneRecord<T>(input: T): T {
        return structuredClone(input);
      }
      `,
      "utf8",
    );

    const report = await runHybridVerification({
      workspaceRoot: ws,
      targetPaths: ["src/mutator-and-clone.ts"],
      hangTimeoutMs: 50,
    });

    const passThrough = report.staticPassThrough;
    expect(
      passThrough.some(
        (f) =>
          f.kind === "in-place-param-mutation" &&
          f.method === "persistOrder" &&
          f.severity === "high",
      ),
    ).toBe(true);
    expect(
      passThrough.some(
        (f) => f.kind === "lossy-generic-clone" && f.method === "cloneRecord",
      ),
    ).toBe(true);
    expect(
      passThrough.some(
        (f) => f.kind === "lossy-generic-clone" && f.method === "safeCloneRecord",
      ),
    ).toBe(false);
  });
});
