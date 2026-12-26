import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderTwinStudioHtml,
  startTwinUiServer,
  type DiffApiResponse,
  type TwinUiServerHandle,
  type V2BootstrapApiResponse,
  type V2DeltaApiResponse,
  type V2DemoApiResponse,
  type V2DriftApiResponse,
  type V2ValidateApiResponse,
  type WhatIfApiResponse,
  type WorkspaceCheckApiResponse,
  type WorkspaceDesignApiResponse,
  type WorkspaceInspectApiResponse,
  type WorkspacePresetsApiResponse,
} from "../src/twin-ui-server.ts";

const activeServers: TwinUiServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createSampleWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "aileron-twinui-ws-"));
  tempDirs.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "orders.ts"),
    [
      'import { readFileSync } from "node:fs";',
      "",
      "export interface OrderDb {",
      "  query(sql: string, params?: unknown[]): Promise<unknown[]>;",
      "  insert(table: string, row: Record<string, unknown>): Promise<void>;",
      "}",
      "",
      "export class OrderService {",
      "  constructor(private readonly db: OrderDb) {}",
      "",
      "  async loadBatch(ids: readonly string[]): Promise<unknown[]> {",
      "    const cfg = readFileSync('config.json', 'utf8');",
      "    if (!cfg) return [];",
      "    return Promise.all(ids.map((id) => this.db.query('SELECT * FROM orders WHERE id = $1', [id])));",
      "  }",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "src", "notifier.ts"),
    [
      "export async function notifyWebhook(url: string, payload: unknown): Promise<Response> {",
      "  return fetch(url, { method: 'POST', body: JSON.stringify(payload) });",
      "}",
    ].join("\n"),
    "utf8",
  );
  return root;
}

async function bootServer(
  options?: Parameters<typeof startTwinUiServer>[0],
): Promise<TwinUiServerHandle> {
  const handle = await startTwinUiServer({
    host: "127.0.0.1",
    port: 0,
    ...options,
  });
  activeServers.push(handle);
  return handle;
}

describe("Zero-CDN Local Twin Studio UI Server (Track 12C)", () => {
  /* REQ-TWINUI-001: Serves built Aileron shadcn/ui app on GET / and static /assets/* with zero external CDN links and path-traversal protection. */
  test("GET / serves built Aileron shadcn/ui Twin Studio app and /assets/* with 0 external CDN links", async () => {
    const srv = await bootServer({ workspaceRoot: "/workspace/sample-project" });
    expect(srv.host).toBe("127.0.0.1");
    expect(srv.port).toBeGreaterThan(0);

    const res = await fetch(`${srv.baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const html = await res.text();
    expect(html).toContain("<title>Aileron Twin Studio</title>");
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain('name="color-scheme" content="dark light"');
    expect(html).toContain('id="meta-theme-color"');

    // Strictly zero external HTTP/HTTPS URLs in index.html
    expect(html).not.toMatch(/https?:\/\//i);

    // Extract bundled local CSS & JS asset paths and verify 200 + MIME + 0 external CDN URLs
    const assetMatches = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)).map(
      (m) => m[1]!,
    );
    expect(assetMatches.length).toBeGreaterThanOrEqual(2);
    const jsAsset = assetMatches.find((p) => p.endsWith(".js"));
    const cssAsset = assetMatches.find((p) => p.endsWith(".css"));
    expect(jsAsset).toBeDefined();
    expect(cssAsset).toBeDefined();

    const cssRes = await fetch(`${srv.baseUrl}${cssAsset}`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    const cssText = await cssRes.text();
    expect(cssText).toContain(".industrial-plate");
    expect(cssText).toContain("#04080f");
    expect(cssText).toContain("#f7f7f4");
    expect(cssText).toContain("#2d7ff9");
    expect(cssText).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.|unpkg\.com|jsdelivr/i);
    expect(cssText).not.toMatch(/url\(\s*['"]?https?:\/\//i);
    expect(cssText).not.toMatch(/@import\s+(?:url\()?['"]?https?:\/\//i);

    const jsRes = await fetch(`${srv.baseUrl}${jsAsset}`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("text/javascript");
    const jsText = await jsRes.text();
    expect(jsText).toContain("Verify a change before it ships");
    expect(jsText).toContain("Extra ERP Export Leak");
    expect(jsText).toContain("Promote to State_2");
    expect(jsText).toContain("Simulate pool exhaustion");
    expect(jsText).toContain("LOCAL REPO");
    expect(jsText).toContain("Auto-Discovered Port");
    expect(jsText).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.|unpkg\.com|jsdelivr/i);

    // Path traversal protection on /assets/*
    const traversal1 = await fetch(`${srv.baseUrl}/assets/..%2findex.html`);
    expect(traversal1.status).toBe(404);
    const traversal2 = await fetch(`${srv.baseUrl}/assets/nonexistent.js`);
    expect(traversal2.status).toBe(404);
    const badAssetMethod = await fetch(`${srv.baseUrl}${jsAsset}`, { method: "POST" });
    expect(badAssetMethod.status).toBe(405);
  });

  /* REQ-TWINUI-002: Health endpoint reports local-only status and invalid routes/methods/bodies fail closed. */
  test("GET /api/health reports local-only status and invalid requests fail closed", async () => {
    const srv = await bootServer({ maxBodyBytes: 256 });

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health["ok"]).toBe(true);
    expect(health["mode"]).toBe("local-only");
    expect(health["zeroCdn"]).toBe(true);
    expect(health["astCacheEntries"]).toBe(0);

    const notFound = await fetch(`${srv.baseUrl}/api/nonexistent`);
    expect(notFound.status).toBe(404);

    const badMethod = await fetch(`${srv.baseUrl}/api/what-if`, { method: "GET" });
    expect(badMethod.status).toBe(405);

    const badJson = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);

    const oversized = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(512) }),
    });
    expect(oversized.status).toBe(413);
  });

  /* REQ-TWINUI-003: POST /api/audit runs live air-gapped Hybrid Audit in JSON and NDJSON streaming modes and populates AstMerkleCache. */
  test("POST /api/audit executes live hybrid audit in JSON and NDJSON stream modes", async () => {
    const srv = await bootServer();
    const buggySource = [
      "export function deepClone(obj: Record<string, unknown>) {",
      "  return JSON.parse(JSON.stringify(obj));",
      "}",
      "export function sendEvent(bus: { publish: (t: string, cb: () => void) => void }) {",
      "  return new Promise<void>((resolve) => {",
      "    bus.publish('topic', () => resolve());",
      "  });",
      "}",
    ].join("\n");

    const jsonRes = await fetch(`${srv.baseUrl}/api/audit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        files: { "src/sample.ts": buggySource },
        scanMockOnlySpecs: true,
      }),
    });
    expect(jsonRes.status).toBe(200);
    const data = (await jsonRes.json()) as {
      readonly ok: boolean;
      readonly merkleCacheSize: number;
      readonly report: {
        readonly mode: string;
        readonly confirmed: readonly unknown[];
        readonly dynamicOnly: readonly unknown[];
        readonly staticPassThrough: readonly unknown[];
        readonly stage1HotspotCount: number;
      };
    };
    expect(data.ok).toBe(true);
    expect(data.report.mode).toBe("hybrid");
    expect(data.report.stage1HotspotCount).toBeGreaterThan(0);
    expect(
      data.report.confirmed.length +
        data.report.dynamicOnly.length +
        data.report.staticPassThrough.length,
    ).toBeGreaterThan(0);
    expect(data.merkleCacheSize).toBeGreaterThan(0);

    // NDJSON streaming mode
    const streamRes = await fetch(`${srv.baseUrl}/api/audit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        files: { "src/sample.ts": buggySource },
        stream: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await streamRes.text()).trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const events = lines.map((line) => JSON.parse(line) as { readonly event: string });
    expect(events[0]?.event).toBe("stage1");
    expect(events[events.length - 1]?.event).toBe("summary");
  });

  /* REQ-TWINUI-004: POST /api/diff catches real behavioral regressions and passes clean refactors with 0% FP. */
  test("POST /api/diff detects behavioral divergence on regression and equivalent on clean refactor", async () => {
    const srv = await bootServer();
    const beforeSrc = [
      "export function isRetryable(status: number): boolean {",
      "  if (status === 429) return true;",
      "  if (status >= 500) return true;",
      "  return false;",
      "}",
    ].join("\n");
    const regressedSrc = [
      "export function isRetryable(status: number): boolean {",
      "  if (status >= 500) return true;",
      "  return false;",
      "}",
    ].join("\n");
    const cleanRefactorSrc = [
      "export function isRetryable(status: number): boolean {",
      "  const isRateLimit = status === 429;",
      "  if (isRateLimit) return true;",
      "  if (status >= 500) return true;",
      "  return false;",
      "}",
    ].join("\n");

    const bugRes = await fetch(`${srv.baseUrl}/api/diff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filesBefore: { "src/policy.ts": beforeSrc },
        filesAfter: { "src/policy.ts": regressedSrc },
        changedFiles: ["src/policy.ts"],
      }),
    });
    expect(bugRes.status).toBe(200);
    const bugData = (await bugRes.json()) as DiffApiResponse;
    expect(bugData.ok).toBe(true);
    expect(bugData.staticDiff?.status).toBe("diverged");
    expect(bugData.staticDiff?.divergedProcs).toBeGreaterThanOrEqual(1);

    const cleanRes = await fetch(`${srv.baseUrl}/api/diff`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filesBefore: { "src/policy.ts": beforeSrc },
        filesAfter: { "src/policy.ts": cleanRefactorSrc },
        changedFiles: ["src/policy.ts"],
      }),
    });
    expect(cleanRes.status).toBe(200);
    const cleanData = (await cleanRes.json()) as DiffApiResponse;
    expect(cleanData.ok).toBe(true);
    expect(cleanData.staticDiff?.status).toBe("equivalent");
    expect(cleanData.staticDiff?.divergedProcs).toBe(0);
  });

  /* REQ-TWINUI-005: POST /api/what-if runs live prod-seeded FaultSchedule + Virtual-Time Pool Overload in <50ms with timeline data and 0% FP on resilient control. */
  test("POST /api/what-if reproduces pool anomalies and passes clean control in <50ms with timeline samples", async () => {
    const srv = await bootServer();

    const stormRes = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workerPattern: "tight_retry_storm",
        errorRate: 0.45,
        p99Ms: 320,
        poolMaxConnections: 3,
        poolMaxPending: 12,
        timeoutMs: 250,
        burstConcurrency: 24,
        probeBudgetK: 4,
        seed: 42,
      }),
    });
    expect(stormRes.status).toBe(200);
    const storm = (await stormRes.json()) as WhatIfApiResponse;
    expect(storm.ok).toBe(true);
    expect(storm.elapsedMs).toBeLessThan(50);
    expect(storm.schedule.probes).toHaveLength(4);
    expect(storm.poolReport.passed).toBe(false);
    expect(storm.poolReport.retryStormDetected).toBe(true);
    expect(storm.poolReport.metrics.retryAmplificationFactor).toBeGreaterThanOrEqual(2.0);
    expect(storm.timeline.length).toBeGreaterThanOrEqual(4);

    const leakRes = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workerPattern: "connection_leak",
        errorRate: 0.5,
        p99Ms: 180,
        poolMaxConnections: 3,
        timeoutMs: 250,
        burstConcurrency: 12,
        seed: 42,
      }),
    });
    const leak = (await leakRes.json()) as WhatIfApiResponse;
    expect(leak.poolReport.passed).toBe(false);
    expect(leak.poolReport.metrics.leakedConnections).toBeGreaterThan(0);
    expect(leak.elapsedMs).toBeLessThan(50);

    const deadlockRes = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workerPattern: "reentrant_deadlock",
        errorRate: 0,
        poolMaxConnections: 3,
        timeoutMs: 300,
        burstConcurrency: 12,
        seed: 42,
      }),
    });
    const deadlock = (await deadlockRes.json()) as WhatIfApiResponse;
    expect(deadlock.poolReport.passed).toBe(false);
    expect(deadlock.poolReport.deadlockDetected).toBe(true);
    expect(deadlock.elapsedMs).toBeLessThan(50);

    const cleanRes = await fetch(`${srv.baseUrl}/api/what-if`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workerPattern: "resilient_backoff",
        errorRate: 0.2,
        p50Ms: 25,
        p95Ms: 80,
        p99Ms: 140,
        poolMaxConnections: 4,
        poolMaxPending: 28,
        timeoutMs: 2500,
        burstConcurrency: 16,
        seed: 42,
      }),
    });
    const clean = (await cleanRes.json()) as WhatIfApiResponse;
    expect(clean.ok).toBe(true);
    expect(clean.poolReport.passed).toBe(true);
    expect(clean.poolReport.anomalies).toEqual([]);
    expect(clean.timeline.length).toBeGreaterThanOrEqual(4);
    expect(clean.elapsedMs).toBeLessThan(50);
  });

  /* REQ-TWINUI-006: Clean fallback HTML when web/dist is absent and health reports active UI bundle mode. */
  test("Server reports uiBundle mode and falls back cleanly with 0 CDN URLs when webDistDir is absent", async () => {
    const defaultSrv = await bootServer();
    const defaultHealth = (await (await fetch(`${defaultSrv.baseUrl}/api/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(defaultHealth["uiBundle"]).toBe("aileron-shadcn-v2");

    const fallbackSrv = await bootServer({ webDistDir: "/nonexistent/aileron-web-dist" });
    const fallbackHealth = (await (
      await fetch(`${fallbackSrv.baseUrl}/api/health`)
    ).json()) as Record<string, unknown>;
    expect(fallbackHealth["uiBundle"]).toBe("fallback");

    const res = await fetch(`${fallbackSrv.baseUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Aileron Twin Studio");
    expect(html).not.toMatch(/https?:\/\//i);
    expect(renderTwinStudioHtml()).not.toMatch(/https?:\/\//i);
  });

  /* REQ-TWINUI-007: /api/v2/demo, /api/v2/bootstrap, and /api/v2/delta serve consistent State_0 -> State_1 Port-Trace Cards. */
  test("GET /api/v2/demo and POST /api/v2/bootstrap + /api/v2/delta compute formal StateDelta cleanly", async () => {
    const srv = await bootServer();

    const demoRes = await fetch(`${srv.baseUrl}/api/v2/demo`);
    expect(demoRes.status).toBe(200);
    const demoData = (await demoRes.json()) as V2DemoApiResponse;
    expect(demoData.ok).toBe(true);
    expect(demoData.demo.entityId).toBe("quality.Inspection");
    expect(demoData.portTraceCard).toContain("PORT-TRACE CARD");

    const bootRes = await fetch(`${srv.baseUrl}/api/v2/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spans: demoData.demo.state0Spans, version: "State_0" }),
    });
    expect(bootRes.status).toBe(200);
    const bootData = (await bootRes.json()) as V2BootstrapApiResponse;
    expect(bootData.ok).toBe(true);
    expect(bootData.skeleton.status).toBe("observed");
    expect(bootData.skeleton.profiles["queue:erp_export"]?.spanCount).toBe(
      demoData.demo.state0Spans.length,
    );
    expect(Object.keys(bootData.skeleton.ports)).toContain("queue:erp_export");

    const deltaRes = await fetch(`${srv.baseUrl}/api/v2/delta`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fromState: demoData.demo.state0,
        toState: demoData.demo.state1,
        scenarios: demoData.demo.scenarios,
      }),
    });
    expect(deltaRes.status).toBe(200);
    const deltaData = (await deltaRes.json()) as V2DeltaApiResponse;
    expect(deltaData.ok).toBe(true);
    expect(deltaData.delta.fromVersion).toBe("State_0");
    expect(deltaData.delta.toVersion).toBe("State_1");
    expect(deltaData.delta.addedPorts).toContain("db:quality_events");
    expect(deltaData.delta.addedPorts).toContain("plc:reject_diverter");
    expect(deltaData.delta.requiredTraceDeltas.length).toBeGreaterThanOrEqual(1);
    expect(deltaData.delta.preservedInvariants.length).toBeGreaterThanOrEqual(1);
  });

  /* REQ-TWINUI-008: POST /api/v2/validate statically verifies all 5 candidate presets in <50ms with exact failure categories. */
  test("POST /api/v2/validate classifies all 5 demo presets cleanly in <50ms", async () => {
    const srv = await bootServer();
    const demoData = (await (await fetch(`${srv.baseUrl}/api/v2/demo`)).json()) as V2DemoApiResponse;
    const { state1, delta, scenarios, filePath, candidates } = demoData.demo;

    const presets = [
      candidates.clean,
      candidates.leakyErp,
      candidates.nPlusOneLoop,
      candidates.brokenOkInvariant,
      candidates.unauthorizedPort,
    ] as const;

    for (const preset of presets) {
      const res = await fetch(`${srv.baseUrl}/api/v2/validate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          stateNext: state1,
          delta,
          scenarios,
          candidateSource: preset.source,
          candidateFilePath: filePath,
        }),
      });
      expect(res.status).toBe(200);
      const val = (await res.json()) as V2ValidateApiResponse;
      expect(val.ok).toBe(true);
      expect(val.elapsedMs).toBeLessThan(50);

      if (preset.expectedCategory === "pass") {
        expect(val.conformance.passed).toBe(true);
        expect(val.conformance.mismatches).toEqual([]);
      } else {
        expect(val.conformance.passed).toBe(false);
        expect(val.conformance.mismatches.some((m) => m.category === preset.expectedCategory)).toBe(
          true,
        );
      }
    }
  });

  /* REQ-TWINUI-009: POST /api/v2/drift detects unmodeled ports & fault outcomes and cleanly promotes to State_2. */
  test("POST /api/v2/drift flags unmodeled port/outcome and promotes cleanly to State_2", async () => {
    const srv = await bootServer();
    const demoData = (await (await fetch(`${srv.baseUrl}/api/v2/demo`)).json()) as V2DemoApiResponse;
    const { state1, driftSpans } = demoData.demo;

    const driftRes = await fetch(`${srv.baseUrl}/api/v2/drift`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: state1, spans: driftSpans }),
    });
    expect(driftRes.status).toBe(200);
    const drift = (await driftRes.json()) as V2DriftApiResponse;
    expect(drift.ok).toBe(true);
    expect(drift.driftCount).toBeGreaterThanOrEqual(2);
    expect(
      drift.driftSignals.some(
        (s) => s.kind === "unmodeled_port" && s.portId === "db:legacy_erp",
      ),
    ).toBe(true);
    expect(
      drift.driftSignals.some(
        (s) => s.kind === "unmodeled_outcome" && s.detail.includes("QUOTA_EXCEEDED"),
      ),
    ).toBe(true);

    // Promote to State_2 -> drift resolves to 0
    const promoRes = await fetch(`${srv.baseUrl}/api/v2/drift`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: state1, spans: driftSpans, promoteToVersion: "State_2" }),
    });
    expect(promoRes.status).toBe(200);
    const promoted = (await promoRes.json()) as V2DriftApiResponse;
    expect(promoted.ok).toBe(true);
    expect(promoted.promotedState?.version).toBe("State_2");
    expect(promoted.promotedState?.ports["db:legacy_erp"]).toBeDefined();
    expect(promoted.driftCount).toBe(0);
  });

  /* REQ-TWINUI-010: GET /api/workspace/presets returns safe local preset paths defaulting to aileron-ide/src. */
  test("GET /api/workspace/presets returns safe local presets defaulting to aileron-ide/src", async () => {
    const sampleRoot = createSampleWorkspace();
    const srv = await bootServer({ workspaceRoot: sampleRoot });

    const res = await fetch(`${srv.baseUrl}/api/workspace/presets`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as WorkspacePresetsApiResponse;
    expect(data.ok).toBe(true);
    expect(data.defaultRootDir).toContain("aileron-ide/src");
    expect(data.presets.length).toBeGreaterThanOrEqual(2);
    expect(data.presets[0]?.label).toBe("This Repo (aileron-ide/src)");
    expect(data.presets[0]?.sampleTasks.length).toBeGreaterThanOrEqual(2);
    expect(data.presets.some((p) => p.rootDir === sampleRoot)).toBe(true);

    const badMethod = await fetch(`${srv.baseUrl}/api/workspace/presets`, { method: "POST" });
    expect(badMethod.status).toBe(405);
  });

  /* REQ-TWINUI-011: POST /api/workspace/inspect scans read-only without writing .aileron/ unless persist:true is explicitly passed. */
  test("POST /api/workspace/inspect stays strictly read-only by default and writes .aileron/ only when persist:true", async () => {
    const sampleRoot = createSampleWorkspace();
    const srv = await bootServer();

    // 1. Read-only inspect (default persist !== true)
    const roRes = await fetch(`${srv.baseUrl}/api/workspace/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rootDir: sampleRoot }),
    });
    expect(roRes.status).toBe(200);
    const roData = (await roRes.json()) as WorkspaceInspectApiResponse;
    expect(roData.ok).toBe(true);
    expect(roData.rootDir).toBe(sampleRoot);
    expect(roData.initialized).toBe(false);
    expect(roData.persisted).toBe(false);
    expect(roData.filesScanned).toBe(2);
    expect(roData.portsCount).toBeGreaterThanOrEqual(2);
    expect(roData.ports.length).toBeGreaterThanOrEqual(2);
    expect(roData.ports.length).toBeLessThanOrEqual(30);
    expect(roData.entitiesCount).toBeGreaterThanOrEqual(2);
    expect(roData.invariantsCount).toBe(0);
    expect(roData.activeDelta).toBeNull();
    expect(roData.durationMs).toBeGreaterThanOrEqual(0);
    expect(existsSync(join(sampleRoot, ".aileron"))).toBe(false);

    // 2. Explicit persist: true -> creates .aileron/
    const initRes = await fetch(`${srv.baseUrl}/api/workspace/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rootDir: sampleRoot, persist: true }),
    });
    expect(initRes.status).toBe(200);
    const initData = (await initRes.json()) as WorkspaceInspectApiResponse;
    expect(initData.ok).toBe(true);
    expect(initData.initialized).toBe(true);
    expect(initData.persisted).toBe(true);
    expect(existsSync(join(sampleRoot, ".aileron", "state.json"))).toBe(true);
    expect(existsSync(join(sampleRoot, ".aileron", "invariants.json"))).toBe(true);

    // 3. Invalid directory rejected with 400
    const badRes = await fetch(`${srv.baseUrl}/api/workspace/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rootDir: "/nonexistent/aileron-missing-repo-path" }),
    });
    expect(badRes.status).toBe(400);
  });

  /* REQ-TWINUI-012: POST /api/workspace/design synthesizes formal State_{n+1} WorkspaceDesignContract with optional persistence. */
  test("POST /api/workspace/design returns WorkspaceDesignContract and respects persist flag", async () => {
    const sampleRoot = createSampleWorkspace();
    const srv = await bootServer();

    const designRes = await fetch(`${srv.baseUrl}/api/workspace/design`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        task: "Refactor orders.ts to forbid fs writes and enforce parallel Promise.all with no sequential N+1 loops on db ports",
      }),
    });
    expect(designRes.status).toBe(200);
    const designed = (await designRes.json()) as WorkspaceDesignApiResponse;
    expect(designed.ok).toBe(true);
    expect(designed.persisted).toBe(false);
    expect(designed.impactedFiles).toContain("src/orders.ts");
    expect(Array.isArray(designed.blastRadiusFiles)).toBe(true);
    expect(designed.proposedForbiddenPorts.some((p) => p.startsWith("fs:"))).toBe(true);
    expect(designed.forbidSequentialLoopPorts.length).toBeGreaterThanOrEqual(1);
    expect(designed.humanSummary.length).toBeGreaterThan(10);
    expect(designed.compactSexp).toContain("(workspace-delta");
    expect(existsSync(join(sampleRoot, ".aileron", "active-delta.json"))).toBe(false);

    // Reject empty task
    const badTask = await fetch(`${srv.baseUrl}/api/workspace/design`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rootDir: sampleRoot, task: "   " }),
    });
    expect(badTask.status).toBe(400);
  });

  /* REQ-TWINUI-013: POST /api/workspace/check performs pure in-memory pre-write invariant checks with cache hits and zero disk mutation. */
  test("POST /api/workspace/check evaluates in-memory candidate edits, detects N+1 regressions, and reports cache hits", async () => {
    const sampleRoot = createSampleWorkspace();
    const srv = await bootServer();

    // Initialize .aileron/ first
    const initRes = await fetch(`${srv.baseUrl}/api/workspace/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rootDir: sampleRoot, persist: true }),
    });
    expect(initRes.status).toBe(200);

    const diskBefore = readFileSync(join(sampleRoot, "src", "orders.ts"), "utf8");

    // 1. Clean candidate check
    const cleanRes = await fetch(`${srv.baseUrl}/api/workspace/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        filePath: "src/orders.ts",
      }),
    });
    expect(cleanRes.status).toBe(200);
    const clean = (await cleanRes.json()) as WorkspaceCheckApiResponse;
    expect(clean.ok).toBe(true);
    expect(clean.passed).toBe(true);
    expect(clean.violations).toEqual([]);
    expect(clean.durationMs).toBeGreaterThanOrEqual(0);

    // 2. Repeat check hits cache
    const cachedRes = await fetch(`${srv.baseUrl}/api/workspace/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        filePath: "src/orders.ts",
      }),
    });
    expect(cachedRes.status).toBe(200);
    const cached = (await cachedRes.json()) as WorkspaceCheckApiResponse;
    expect(cached.ok).toBe(true);
    expect(cached.cacheHit).toBe(true);

    // 3. In-memory candidate introducing sequential N+1 loop -> caught without mutating disk!
    const nPlusOneCandidate = [
      'import { readFileSync } from "node:fs";',
      "export interface OrderDb {",
      "  query(sql: string, params?: unknown[]): Promise<unknown[]>;",
      "}",
      "export class OrderService {",
      "  constructor(private readonly db: OrderDb) {}",
      "  async loadBatch(ids: readonly string[]): Promise<unknown[]> {",
      "    const out: unknown[] = [];",
      "    for (const id of ids) {",
      "      out.push(await this.db.query('SELECT * FROM orders WHERE id = $1', [id]));",
      "    }",
      "    return out;",
      "  }",
      "}",
    ].join("\n");

    const badCheckRes = await fetch(`${srv.baseUrl}/api/workspace/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        filePath: "src/orders.ts",
        candidateSource: nPlusOneCandidate,
      }),
    });
    expect(badCheckRes.status).toBe(200);
    const badCheck = (await badCheckRes.json()) as WorkspaceCheckApiResponse;
    expect(badCheck.ok).toBe(true);
    expect(badCheck.passed).toBe(false);
    expect(badCheck.violations.some((v) => v.kind === "SEQUENTIAL_N_PLUS_ONE")).toBe(true);

    // Verify zero disk mutation
    expect(readFileSync(join(sampleRoot, "src", "orders.ts"), "utf8")).toBe(diskBefore);

    // 4. Persist active delta forbidding fs:* -> check enforces activeDeltaId & blocks fs calls!
    const persistDesignRes = await fetch(`${srv.baseUrl}/api/workspace/design`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        task: "Refactor orders.ts to forbid fs writes",
        persist: true,
      }),
    });
    expect(persistDesignRes.status).toBe(200);
    const persistedDesign = (await persistDesignRes.json()) as WorkspaceDesignApiResponse;
    expect(persistedDesign.persisted).toBe(true);
    expect(existsSync(join(sampleRoot, ".aileron", "active-delta.json"))).toBe(true);

    const activeDeltaCheckRes = await fetch(`${srv.baseUrl}/api/workspace/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        rootDir: sampleRoot,
        filePath: "src/orders.ts",
      }),
    });
    expect(activeDeltaCheckRes.status).toBe(200);
    const activeDeltaCheck = (await activeDeltaCheckRes.json()) as WorkspaceCheckApiResponse;
    expect(activeDeltaCheck.ok).toBe(true);
    expect(activeDeltaCheck.activeDeltaId).toBe(persistedDesign.deltaId);
    expect(activeDeltaCheck.passed).toBe(false);
    expect(activeDeltaCheck.violations.some((v) => v.kind === "UNAUTHORIZED_PORT_CALL")).toBe(true);
  });
});
