import { describe, expect, test } from "bun:test";
import vm from "node:vm";
import ts from "typescript";
import {
  extractDeclarativeFixtures,
  probeExtractedHttpHandlers,
  probeExtractedInjectableClasses,
  runDeclarativeAutoProbes,
  type DeclarativeSandboxLoader,
} from "../src/declarative-fixture-extractor.ts";
import type { UnknownFn } from "../src/zero-adapter-runtime.ts";

function makeInMemoryLoader(source: string): DeclarativeSandboxLoader {
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  });

  return (envOverrides?: Readonly<Record<string, string>>) => {
    let currentFetch: UnknownFn = async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 });
    const sandboxProcess = Object.create(process, {
      env: { value: { NODE_ENV: "test", ...(envOverrides ?? {}) } },
      exit: {
        value: (code?: number): never => {
          throw new Error(`sandbox process.exit(${String(code ?? 0)})`);
        },
      },
    });
    const ctx = vm.createContext({
      Buffer,
      Date,
      Map,
      Set,
      WeakMap,
      WeakSet,
      RegExp,
      Uint8Array,
      ArrayBuffer,
      Response,
      Request,
      Headers,
      AbortController,
      AbortSignal,
      URL,
      setTimeout,
      clearTimeout,
      console: { log() {}, warn() {}, error() {}, info() {} },
      process: sandboxProcess,
    });
    Object.defineProperty(ctx, "fetch", {
      configurable: true,
      enumerable: true,
      get() {
        return (...args: unknown[]) => currentFetch(...args);
      },
      set(fn: UnknownFn) {
        currentFetch = fn;
      },
    });
    ctx.globalThis = ctx;
    const exportsObj: Record<string, unknown> = {};
    const modObj = { exports: exportsObj };
    const runner = vm.runInContext(
      `(function(exports, require, module) {\n${transpiled.outputText}\n})`,
      ctx,
    ) as (e: Record<string, unknown>, r: (s: string) => unknown, m: { exports: Record<string, unknown> }) => void;
    runner(exportsObj, (spec: string) => require(spec), modObj);
    return {
      exports: modObj.exports,
      setFetch: (fn: UnknownFn) => {
        currentFetch = fn;
      },
    };
  };
}

describe("Declarative Fixture Auto-Extractor", () => {
  /* REQ-DECL-001: Extract env-flag toggles and differentially catch cold uninitialized cache misses with 0% FP on lazy init. */
  test("extracts env toggles and detects env-gated cold cache miss while passing lazy-init control", async () => {
    const buggyCacheSrc = `
      export class EntryRepo {
        private cacheEnabled: boolean;
        private cache = new Set<string>();
        constructor(private readonly db: { findMany: () => Promise<Array<{ id: string }>>; findUnique: (q: unknown) => Promise<unknown> }) {
          this.cacheEnabled = process.env.ENTRY_CACHE_ENABLED === "true";
        }
        async initializeCache(): Promise<void> {
          const rows = await this.db.findMany();
          for (const r of rows) this.cache.add(r.id);
        }
        async isBlocked(id: string): Promise<boolean> {
          if (this.cacheEnabled) return this.cache.has(id);
          const row = await this.db.findUnique({ where: { id } });
          return row !== null;
        }
      }
    `;

    const safeCacheSrc = `
      export class EntryRepo {
        private cacheEnabled: boolean;
        private cache = new Set<string>();
        private initialized = false;
        constructor(private readonly db: { findMany: () => Promise<Array<{ id: string }>>; findUnique: (q: unknown) => Promise<unknown> }) {
          this.cacheEnabled = process.env.ENTRY_CACHE_ENABLED === "true";
        }
        async initializeCache(): Promise<void> {
          const rows = await this.db.findMany();
          for (const r of rows) this.cache.add(r.id);
          this.initialized = true;
        }
        async isBlocked(id: string): Promise<boolean> {
          if (this.cacheEnabled) {
            if (!this.initialized) await this.initializeCache();
            return this.cache.has(id);
          }
          const row = await this.db.findUnique({ where: { id } });
          return row !== null;
        }
      }
    `;

    const buggyManifest = extractDeclarativeFixtures(buggyCacheSrc, "src/entry.repo.ts");
    expect(buggyManifest.envFlags.map((f) => f.name)).toContain("ENTRY_CACHE_ENABLED");

    const buggyFindings = await probeExtractedInjectableClasses(
      buggyManifest,
      makeInMemoryLoader(buggyCacheSrc),
    );
    expect(buggyFindings.some((f) => f.kind === "env-gated-cold-cache-miss")).toBe(true);

    const safeManifest = extractDeclarativeFixtures(safeCacheSrc, "src/entry.repo.ts");
    const safeFindings = await probeExtractedInjectableClasses(
      safeManifest,
      makeInMemoryLoader(safeCacheSrc),
    );
    expect(safeFindings.some((f) => f.kind === "env-gated-cold-cache-miss")).toBe(false);
  });

  /* REQ-DECL-002: Extract Fastify/Express route handlers and stream readers to catch empty JSON, stream abort, and stream stall with 0% FP on guarded routes. */
  test("probes extracted HTTP routes for empty JSON 500, mid-stream abort, and stalled stream with 0% FP on clean control", async () => {
    const buggyRouteSrc = `
      export async function readUpstreamBody(response: Response, maxBytes: number): Promise<string> {
        const reader = response.body?.getReader();
        if (!reader) return response.text();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) throw new Error("too large");
          chunks.push(value);
        }
        return Buffer.concat(chunks).toString("utf8");
      }

      export function registerUploadRoutes(fastify: { post: (path: string, handler: (req: unknown, reply: { code: (c: number) => { send: (b: unknown) => unknown }; send: (b: unknown) => unknown }) => Promise<unknown>) => void }): void {
        fastify.post("/upload", async (_req, reply) => {
          const resp = await fetch("https://worker.internal/process", { method: "POST" });
          const text = await readUpstreamBody(resp, 1024 * 1024);
          const parsed = JSON.parse(text);
          return reply.send(parsed);
        });
      }
    `;

    const safeRouteSrc = `
      export async function readUpstreamBodySafe(response: Response, maxBytes: number): Promise<string> {
        const reader = response.body?.getReader();
        if (!reader) return response.text();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const step = await Promise.race([
            reader.read(),
            new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("read timeout")), 15)),
          ]);
          if (step.done) break;
          total += step.value.byteLength;
          if (total > maxBytes) throw new Error("too large");
          chunks.push(step.value);
        }
        return Buffer.concat(chunks).toString("utf8");
      }

      export function registerUploadRoutesSafe(fastify: { post: (path: string, handler: (req: unknown, reply: { code: (c: number) => { send: (b: unknown) => unknown }; send: (b: unknown) => unknown }) => Promise<unknown>) => void }): void {
        fastify.post("/upload", async (_req, reply) => {
          try {
            const resp = await fetch("https://worker.internal/process", { method: "POST" });
            const text = await readUpstreamBodySafe(resp, 1024 * 1024);
            if (!text.trim()) return reply.code(502).send({ error: "empty upstream response" });
            return reply.send(JSON.parse(text));
          } catch {
            return reply.code(502).send({ error: "upstream error" });
          }
        });
      }
    `;

    const buggyManifest = extractDeclarativeFixtures(buggyRouteSrc, "src/upload.ts");
    expect(buggyManifest.httpRoutes.length).toBeGreaterThanOrEqual(2);
    const buggyFindings = await probeExtractedHttpHandlers(
      buggyManifest,
      makeInMemoryLoader(buggyRouteSrc),
      { hangTimeoutMs: 40 },
    );
    const kinds = new Set(buggyFindings.map((f) => f.kind));
    expect(kinds.has("unguarded-empty-json-body")).toBe(true);
    expect(kinds.has("unhandled-stream-abort-rejection")).toBe(true);
    expect(kinds.has("stream-stall-infinite-hang")).toBe(true);

    const safeManifest = extractDeclarativeFixtures(safeRouteSrc, "src/upload-safe.ts");
    const safeFindings = await probeExtractedHttpHandlers(
      safeManifest,
      makeInMemoryLoader(safeRouteSrc),
      { hangTimeoutMs: 50 },
    );
    expect(safeFindings).toEqual([]);
  });

  /* REQ-DECL-003: Detect upstream 500 swallowing, private empty-string validation bypass, topic wildcard defects, stale map eviction, and invalid port parsing with 0% FP on clean controls. */
  test("detects class-level 500 swallow, empty-string field bypass, topic matcher defect, stale map, and port NaN with 0% FP on clean code", async () => {
    const buggySvcSrc = `
      export function parseDbUrl(url: string): { host: string; port: number } {
        const m = /^sqlserver:\\/\\/([^:;]+)(?::([^;]+))?/.exec(url);
        if (!m) throw new Error("bad url");
        return { host: m[1]!, port: m[2] ? parseInt(m[2], 10) : 1433 };
      }

      export class DirectoryService {
        private sessions = new Map<string, unknown>();
        constructor(private readonly api: { getDevice: (id: string) => Promise<unknown> }) {}

        async getDevice(id: string): Promise<unknown> {
          try {
            return await this.api.getDevice(id);
          } catch {
            return null;
          }
        }

        private validateIdentityFields(identity: { imei?: string; code?: string }): boolean {
          if (identity.imei && !/^[0-9]{15}$/.test(identity.imei)) return false;
          if (identity.code && !/^[A-Z]{4}$/.test(identity.code)) return false;
          return true;
        }

        topicMatchesPattern(topic: string, pattern: string): boolean {
          const re = new RegExp("^" + pattern.replace(/\\+/g, "[^/]+").replace(/#/g, ".*") + "$");
          return re.test(topic);
        }

        async clearSession(id: string): Promise<void> {
          void id;
        }
      }
    `;

    const cleanSvcSrc = `
      export function parseDbUrl(url: string): { host: string; port: number } {
        const m = /^sqlserver:\\/\\/([^:;]+)(?::([^;]+))?/.exec(url);
        if (!m) throw new Error("bad url");
        let port = 1433;
        if (m[2] !== undefined) {
          if (!/^\\d+$/.test(m[2])) throw new Error("invalid port");
          port = Number(m[2]);
          if (port < 1 || port > 65535) throw new Error("port out of range");
        }
        return { host: m[1]!, port };
      }

      export class DirectoryService {
        private sessions = new Map<string, unknown>();
        constructor(private readonly api: { getDevice: (id: string) => Promise<unknown> }) {}

        async getDevice(id: string): Promise<unknown> {
          return await this.api.getDevice(id);
        }

        private validateIdentityFields(identity: { imei?: string; code?: string }): boolean {
          if (identity.imei !== undefined && !/^[0-9]{15}$/.test(identity.imei)) return false;
          if (identity.code !== undefined && !/^[A-Z]{4}$/.test(identity.code)) return false;
          return true;
        }

        topicMatchesPattern(topic: string, pattern: string): boolean {
          const tLevels = topic.split("/");
          const pLevels = pattern.split("/");
          for (let i = 0; i < pLevels.length; i++) {
            if (pLevels[i] === "#") return true;
            if (i >= tLevels.length) return false;
            if (pLevels[i] !== "+" && pLevels[i] !== tLevels[i]) return false;
          }
          if (pLevels.length === tLevels.length) return true;
          return pLevels.length === tLevels.length + 1 && pLevels[pLevels.length - 1] === "#";
        }

        async clearSession(id: string): Promise<void> {
          this.sessions.delete(id);
        }
      }
    `;

    const buggyFindings = await runDeclarativeAutoProbes(
      extractDeclarativeFixtures(buggySvcSrc, "src/directory.service.ts"),
      makeInMemoryLoader(buggySvcSrc),
    );
    const buggyKinds = new Set(buggyFindings.map((f) => f.kind));
    expect(buggyKinds.has("invalid-port-nan-or-range")).toBe(true);
    expect(buggyKinds.has("upstream-500-swallowed")).toBe(true);
    expect(buggyKinds.has("empty-string-validation-bypass")).toBe(true);
    expect(buggyKinds.has("topic-pattern-match-defect")).toBe(true);
    expect(buggyKinds.has("stale-in-memory-map-after-clear")).toBe(true);

    const cleanFindings = await runDeclarativeAutoProbes(
      extractDeclarativeFixtures(cleanSvcSrc, "src/directory.service.ts"),
      makeInMemoryLoader(cleanSvcSrc),
    );
    expect(cleanFindings).toEqual([]);
  });

  /* REQ-DECL-004: Detect hardcoded health telemetry, unsubscribe prefix deletion, and unhandled cache errors with 0% FP on clean controls. */
  test("detects hardcoded health status, unsubscribe prefix collateral deletion, and cache-error crashes with 0% FP on clean controls", async () => {
    const buggySrc = `
      export class HealthEndpoint {
        private checker: (() => boolean) | null = null;
        setConnectionChecker(fn: () => boolean): void { this.checker = fn; }
        handleRequest(_req: unknown, res: { writeHead: (c: number) => void; end: (b: string) => void }): void {
          void this.checker;
          res.writeHead(200);
          res.end(JSON.stringify({ status: "healthy", checks: { mqttConnected: true } }));
        }
      }

      export class BrokerStub {
        private handlers = new Map<string, () => void>();
        async unsubscribe(topic: string): Promise<void> {
          for (const key of [...this.handlers.keys()]) {
            if (key.includes(topic)) this.handlers.delete(key);
          }
        }
      }

      export class CachedApi {
        constructor(private readonly cacheService: { get: (k: string) => Promise<unknown> }) {}
        async getRecord(id: string): Promise<unknown> {
          const cached = await this.cacheService.get(id);
          if (cached) return cached;
          const resp = await fetch("https://api.example.test/" + id);
          return resp.json();
        }
      }
    `;

    const cleanSrc = `
      export class HealthEndpoint {
        private checker: (() => boolean) | null = null;
        setConnectionChecker(fn: () => boolean): void { this.checker = fn; }
        handleRequest(_req: unknown, res: { writeHead: (c: number) => void; end: (b: string) => void }): void {
          const connected = this.checker ? this.checker() : false;
          res.writeHead(connected ? 200 : 503);
          res.end(JSON.stringify({ status: connected ? "healthy" : "unhealthy", checks: { mqttConnected: connected } }));
        }
      }

      export class BrokerStub {
        private handlers = new Map<string, () => void>();
        async unsubscribe(topic: string): Promise<void> {
          this.handlers.delete(topic);
        }
      }

      export class CachedApi {
        constructor(private readonly cacheService: { get: (k: string) => Promise<unknown> }) {}
        async getRecord(id: string): Promise<unknown> {
          try {
            const cached = await this.cacheService.get(id);
            if (cached) return cached;
          } catch {
            // fall through to API on cache error
          }
          const resp = await fetch("https://api.example.test/" + id);
          return resp.json();
        }
      }
    `;

    const buggyFindings = await runDeclarativeAutoProbes(
      extractDeclarativeFixtures(buggySrc, "src/health-and-cache.ts"),
      makeInMemoryLoader(buggySrc),
    );
    const kinds = new Set(buggyFindings.map((f) => f.kind));
    expect(kinds.has("hardcoded-health-status")).toBe(true);
    expect(kinds.has("unsubscribe-prefix-collateral-delete")).toBe(true);
    expect(kinds.has("unhandled-cache-failure")).toBe(true);

    const cleanFindings = await runDeclarativeAutoProbes(
      extractDeclarativeFixtures(cleanSrc, "src/health-and-cache.ts"),
      makeInMemoryLoader(cleanSrc),
    );
    expect(cleanFindings).toEqual([]);
  });

  /* REQ-DECL-005: Verify outageCalls>0 anti-FP guard on local crypto validators, DB-id-matched map eviction, and scoped Fastify route plugins with Auto-Proxy options. */
  test("avoids 500-swallow FP on local crypto verifier, matches DB record id on map eviction, and probes scoped Fastify route options", async () => {
    const cleanCryptoAndSessionSrc = `
      export class CryptoAndSessionSvc {
        private sessions = new Map<string, unknown>();
        constructor(private readonly sessionRepo: { findById: (id: string) => Promise<{ id: string } | null> }) {}

        async verifySignature(pem: string): Promise<boolean> {
          try {
            if (!pem.startsWith("-----BEGIN")) throw new Error("invalid pem");
            return true;
          } catch {
            return false;
          }
        }

        async clearSession(deviceId: string): Promise<void> {
          const rec = await this.sessionRepo.findById(deviceId);
          if (rec) this.sessions.delete(rec.id);
        }
      }
    `;

    const cleanFindings = await runDeclarativeAutoProbes(
      extractDeclarativeFixtures(cleanCryptoAndSessionSrc, "src/crypto-session.ts"),
      makeInMemoryLoader(cleanCryptoAndSessionSrc),
    );
    expect(cleanFindings).toEqual([]);

    const scopedRouteSrc = `
      export function registerScopedUpload(
        app: {
          register: (plugin: (scope: {
            addContentTypeParser: (ct: string, opts: unknown, fn: unknown) => void;
            post: (path: string, handler: (req: unknown, reply: { code: (c: number) => { send: (b: unknown) => unknown }; send: (b: unknown) => unknown }) => Promise<unknown>) => void;
          }) => Promise<void>) => void;
        },
        options: { accountId: (req: unknown) => Promise<string>; fetchImpl: typeof fetch },
      ): void {
        app.register(async (scope) => {
          scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_r: unknown, b: unknown, done: (e: null, v: unknown) => void) => done(null, b));
          scope.post("/api/upload", async (req, reply) => {
            const acct = await options.accountId(req);
            if (!acct) return reply.code(401).send({ error: "unauthorized" });
            const resp = await options.fetchImpl("https://worker.internal/run", { method: "POST" });
            const text = await resp.text();
            return reply.send(JSON.parse(text));
          });
        });
      }
    `;

    const loaderBase = makeInMemoryLoader(scopedRouteSrc);
    const loaderWithGetFetch = (env?: Readonly<Record<string, string>>) => {
      const mod = loaderBase(env);
      if (!mod) return null;
      let curFetch: UnknownFn = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
      return {
        exports: mod.exports,
        setFetch: (fn: UnknownFn) => {
          curFetch = fn;
          mod.setFetch(fn);
        },
        getFetch: () => curFetch,
      };
    };

    const routeFindings = await probeExtractedHttpHandlers(
      extractDeclarativeFixtures(scopedRouteSrc, "src/scoped-upload.ts"),
      loaderWithGetFetch,
      { hangTimeoutMs: 40 },
    );
    const rKinds = new Set(routeFindings.map((f) => f.kind));
    expect(rKinds.has("unguarded-empty-json-body")).toBe(true);
    expect(rKinds.has("unhandled-stream-abort-rejection")).toBe(true);
  });
});
