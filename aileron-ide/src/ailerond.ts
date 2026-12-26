#!/usr/bin/env bun
// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Aileron Warm Local Daemon (`ailerond`).
 * Listens strictly on a local Unix domain socket OR loopback `127.0.0.1` port (never `0.0.0.0`).
 * Holds warm in-memory state across CLI and UI requests:
 *   - Persistent Wingbox BehaviorIR worker (`IrWorkerPool`)
 *   - Single-pass `AstMerkleCache`
 *   - Transactional content-addressed `LocalCasStore`
 *   - Loaded `.wingbox/prod-world.json` overlays per workspace root
 *
 * Exposes NDJSON streaming HTTP endpoints:
 *   GET  /v1/health
 *   POST /v1/audit
 *   POST /v1/diff
 *   POST /v1/what-if
 *   POST /v1/gate
 *   POST /v1/shutdown
 *
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local, zero external network. */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AstMerkleCache, computePerTestSliceRoot } from "./ast-merkle-cache.ts";
import type { ChaosFaultMode } from "./auto-chaos-engine.ts";
import {
  evaluatePreWriteBehavioralGate,
  formatBehavioralGateFeedback,
  type BehavioralGateMode,
} from "./behavioral-pre-write-gate.ts";
import {
  runDynamicTwinVerify,
  runHybridVerification,
} from "./hybrid-twin-engine.ts";
import {
  IrWorkerPool,
  runWarmBehavioralAudit,
  runWarmBehavioralDiff,
  type IrWorkerPoolOptions,
  type IrWorkerPoolStats,
} from "./ir-worker-pool.ts";
import { loadProdWorldModel, type ProdWorldModel } from "./log-world-calibrator.ts";
import {
  buildAnonymizedProdProfileFromWorld,
  simulateVirtualPoolOverload,
  synthesizeProdSeededSchedule,
  type AnonymizedProdProfile,
  type PoolOverloadConfig,
  type PoolOverloadReport,
  type ProdSeededFaultSchedule,
} from "./prod-seeded-chaos.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  detectLossyClonesInSource,
  detectParamMutationsInSource,
  detectUnsettledCallbackPromisesInSource,
} from "./static-cf-filter.ts";
import {
  DEFAULT_FIXED_NOW_MS,
  detectMockOnlySpec,
} from "./zero-adapter-runtime.ts";
import {
  computeStateDelta,
  type StateDelta,
  type TelemetrySpan,
  type VerificationScenario,
} from "./behavior-ir-v2/index.ts";
import {
  buildSerializedState0FromSpans,
  checkSerializedStateDrift,
  formatPortTraceCard,
  materializeFormalState,
  parseTelemetrySpans,
  validateTsFileAgainstDelta,
  type SerializedFormalState,
} from "./v2-state-serializer.ts";
import {
  designWorkspaceStateDeltaSafe,
  type WorkspaceDesignContract,
} from "./workspace-delta-designer.ts";
import {
  createWorkspaceSnapshotCache,
  evaluateFileAgainstWorkspaceInvariants,
  initWorkspaceState,
  normalizeWorkspaceRelPath,
  promoteApprovedDeltaToInvariants,
  type PromoteRuleInput,
  type WorkspaceSnapshotCache,
  type WorkspaceViolation,
} from "./workspace-state-store.ts";

const TS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function sha256Hex16(content: string): string {
  return sha256Hex(content).slice(0, 16);
}

/* =========================================================================
 * Lightweight Transactional Content-Addressed Store (`LocalCasStore`)
 * ========================================================================= */

export interface CasTransactionRecord {
  readonly txId: string;
  readonly filePath: string;
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly status: "pending" | "committed" | "rolled_back";
  readonly createdAtMs: number;
}

export class LocalCasStore {
  private readonly blobs = new Map<string, string>();
  private readonly transactions = new Map<string, CasTransactionRecord>();
  private txSeq = 1;

  public put(content: string): string {
    const hash = sha256Hex(content);
    if (!this.blobs.has(hash)) {
      this.blobs.set(hash, content);
    }
    return hash;
  }

  public get(hash: string): string | undefined {
    return this.blobs.get(hash);
  }

  public has(hash: string): boolean {
    return this.blobs.has(hash);
  }

  public size(): number {
    return this.blobs.size;
  }

  public beginTransaction(
    filePath: string,
    beforeContent: string,
    afterContent: string,
  ): CasTransactionRecord {
    const txId = `tx-${this.txSeq++}`;
    const beforeHash = this.put(beforeContent);
    const afterHash = this.put(afterContent);
    const rec: CasTransactionRecord = {
      txId,
      filePath,
      beforeHash,
      afterHash,
      status: "pending",
      createdAtMs: Date.now(),
    };
    this.transactions.set(txId, rec);
    return rec;
  }

  public commit(txId: string): CasTransactionRecord | undefined {
    const cur = this.transactions.get(txId);
    if (!cur) return undefined;
    const next: CasTransactionRecord = { ...cur, status: "committed" };
    this.transactions.set(txId, next);
    return next;
  }

  public rollback(txId: string): CasTransactionRecord | undefined {
    const cur = this.transactions.get(txId);
    if (!cur) return undefined;
    const next: CasTransactionRecord = { ...cur, status: "rolled_back" };
    this.transactions.set(txId, next);
    return next;
  }

  public getTransaction(txId: string): CasTransactionRecord | undefined {
    return this.transactions.get(txId);
  }
}

/* =========================================================================
 * Daemon Request / Response Types
 * ========================================================================= */

export interface DaemonAuditPayload {
  readonly root: string;
  readonly paths?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly specPaths?: readonly string[];
  readonly scanMockOnlySpecs?: boolean;
  readonly chaosModes?: readonly ChaosFaultMode[];
  readonly fixedNowMs?: number;
  readonly hangTimeoutMs?: number;
  readonly stage1Only?: boolean;
}

export interface DaemonDiffPayload {
  readonly root: string;
  readonly beforePath?: string;
  readonly afterPath?: string;
  readonly filesBefore?: Readonly<Record<string, string>>;
  readonly filesAfter?: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly specPaths?: readonly string[];
  readonly fixedNowMs?: number;
  readonly hangTimeoutMs?: number;
  readonly staticOnly?: boolean;
  readonly maxScenarios?: number;
}

export interface DaemonWhatIfPayload {
  readonly root?: string;
  readonly errorRate?: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  readonly p99Ms?: number;
  readonly poolMaxConnections?: number;
  readonly poolMaxPending?: number;
  readonly timeoutMs?: number;
  readonly burstConcurrency?: number;
  readonly retriesPerRequest?: number;
  readonly seed?: number;
  readonly fixedNowMs?: number;
}

export interface DaemonGatePayload {
  readonly root: string;
  readonly editedFile: string;
  readonly contentBefore: string;
  readonly contentAfter: string;
  readonly mode?: BehavioralGateMode;
  readonly applyOnAllow?: boolean;
  readonly maxScenarios?: number;
}

export interface DaemonV2BootstrapPayload {
  readonly spans: readonly TelemetrySpan[] | string;
  readonly version?: string;
}

export interface DaemonV2DeltaPayload {
  readonly fromState: SerializedFormalState;
  readonly toState: SerializedFormalState;
  readonly scenarios: readonly VerificationScenario[];
}

export interface DaemonV2ValidatePayload {
  readonly root?: string;
  readonly stateNext: SerializedFormalState;
  readonly delta: StateDelta;
  readonly scenarios: readonly VerificationScenario[];
  readonly filePath: string;
  readonly source?: string;
  readonly entityId?: string;
}

export interface DaemonV2DriftPayload {
  readonly state: SerializedFormalState;
  readonly spans: readonly TelemetrySpan[] | string;
}

export interface DaemonWorkspaceInitPayload {
  readonly workspaceRoot: string;
  readonly startWatcher?: boolean;
  readonly maxFiles?: number;
  readonly includeTests?: boolean;
  readonly excludeDirs?: readonly string[];
  readonly stream?: boolean;
}

export interface DaemonWorkspaceWatchPayload {
  readonly workspaceRoot: string;
  readonly action: "start" | "stop";
}

export interface DaemonWorkspaceCheckPayload {
  readonly workspaceRoot: string;
  readonly filePath: string;
  readonly candidateSource?: string;
  readonly stream?: boolean;
}

export interface DaemonWorkspacePromotePayload {
  readonly workspaceRoot: string;
  readonly deltaId?: string;
  readonly toVersion?: string;
  readonly rules?: readonly PromoteRuleInput[];
  readonly fromFiles?: readonly string[];
  readonly delta?: StateDelta;
  readonly fromActiveDelta?: boolean;
  readonly clearActiveDelta?: boolean;
  readonly lockCurrentPortsAsRequired?: boolean;
  readonly stream?: boolean;
}

export interface DaemonWorkspaceDesignPayload {
  readonly workspaceRoot: string;
  readonly task: string;
  readonly deltaId?: string;
  readonly targetFiles?: readonly string[];
  readonly allowPorts?: readonly string[];
  readonly forbidPorts?: readonly string[];
  readonly requiredPorts?: readonly string[];
  readonly forbidSequentialLoopPorts?: readonly string[];
  readonly persist?: boolean;
  readonly stream?: boolean;
}

export interface DaemonWorkspaceDesignResponse extends WorkspaceDesignContract {
  readonly ok: true;
  readonly workspaceRoot: string;
  readonly persisted: boolean;
  readonly durationMs: number;
  readonly contract: WorkspaceDesignContract;
}

export interface DaemonWorkspaceStatusResponse {
  readonly ok: true;
  readonly workspaceRoot: string;
  readonly initialized: boolean;
  readonly stateVersion: string | null;
  readonly activeDeltaId: string | null;
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly portsByKind: Readonly<Record<string, number>>;
  readonly entitiesCount: number;
  readonly channelEdgeCount: number;
  readonly invariantsCount: number;
  readonly watcherActive: boolean;
  readonly lastRecomputeMs: number;
  readonly recomputeCount: number;
  readonly recomputeHistoryMs: readonly number[];
  readonly lastChangedFile: string | null;
  readonly totalViolations: number;
  readonly violationsByFile: Readonly<Record<string, readonly WorkspaceViolation[]>>;
}

interface WorkspaceRuntimeEntry {
  readonly workspaceRoot: string;
  watcherActive: boolean;
  readonly watchers: FSWatcher[];
  readonly debounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  lastRecomputeMs: number;
  recomputeCount: number;
  readonly recomputeHistoryMs: number[];
  lastChangedFile: string | null;
  readonly liveViolationsByFile: Map<string, readonly WorkspaceViolation[]>;
}

const WATCH_DEBOUNCE_MS = 30;
const WATCH_IGNORE_SEGMENTS = new Set([
  ".git",
  ".aileron",
  ".wingbox",
  "node_modules",
  "dist",
  "build",
  ".next",
]);

export interface DaemonHealthResponse {
  readonly ok: true;
  readonly pid: number;
  readonly uptimeMs: number;
  readonly endpoint: string;
  readonly astParseCount: number;
  readonly casObjects: number;
  readonly loadedProdWorlds: number;
  readonly irWorker: IrWorkerPoolStats;
}

export interface AileronDaemonOptions {
  readonly port?: number;
  readonly socketPath?: string;
  readonly defaultRoot?: string;
  readonly idleTimeoutMs?: number;
  readonly irWorkerOptions?: IrWorkerPoolOptions;
}

export interface DaemonConnectionTarget {
  readonly url?: string;
  readonly socketPath?: string;
}

export interface WhatIfSimulationSummary {
  readonly schedule: ProdSeededFaultSchedule;
  readonly poolReport: PoolOverloadReport;
  readonly profile: AnonymizedProdProfile;
}

/**
 * Pure helper executing counterfactual chaos schedule synthesis + virtual-time
 * pool overload simulation in <20ms wall time with 100% determinism.
 */
export async function runDaemonWhatIfSimulation(
  payload: DaemonWhatIfPayload,
  prodModel: ProdWorldModel | null,
): Promise<WhatIfSimulationSummary> {
  const baseProfile: AnonymizedProdProfile = prodModel
    ? buildAnonymizedProdProfileFromWorld(prodModel)
    : {
        version: "prod-chaos-profile-v1",
        statusCodeRates: { "429": 0.08, "503": 0.04, "500": 0.02 },
        latencyCurveMs: { p50: 40, p95: 180, p99: 420 },
        defaultTimeoutMs: 1500,
        pool: {
          maxConnections: 10,
          maxPending: 20,
          acquireP50Ms: 12,
          acquireP95Ms: 85,
          acquireP99Ms: 180,
          acquireTimeoutMs: 1000,
        },
      };

  const errorRate = payload.errorRate ?? baseProfile.statusCodeRates["429"] ?? 0.08;
  const p50 = payload.p50Ms ?? baseProfile.latencyCurveMs.p50;
  const p95 = payload.p95Ms ?? Math.max(p50, baseProfile.latencyCurveMs.p95);
  const p99 = payload.p99Ms ?? Math.max(p95, baseProfile.latencyCurveMs.p99);
  const maxConnections = payload.poolMaxConnections ?? baseProfile.pool?.maxConnections ?? 10;
  const maxPending = payload.poolMaxPending ?? baseProfile.pool?.maxPending ?? Math.max(10, maxConnections * 2);
  const timeoutMs = payload.timeoutMs ?? baseProfile.pool?.acquireTimeoutMs ?? baseProfile.defaultTimeoutMs ?? 1000;
  const burstConcurrency = payload.burstConcurrency ?? Math.max(16, maxConnections * 3);
  const retries = Math.max(0, Math.min(8, Math.floor(payload.retriesPerRequest ?? 2)));
  const seed = payload.seed ?? 42;

  const effectiveProfile: AnonymizedProdProfile = {
    ...baseProfile,
    statusCodeRates: {
      ...baseProfile.statusCodeRates,
      "429": errorRate,
    },
    latencyCurveMs: { p50, p95, p99 },
    defaultTimeoutMs: timeoutMs,
    pool: {
      maxConnections,
      maxPending,
      acquireP50Ms: Math.round(p50 * 0.3),
      acquireP95Ms: Math.round(p95 * 0.5),
      acquireP99Ms: Math.round(p99 * 0.6),
      acquireTimeoutMs: timeoutMs,
    },
  };

  const schedule = synthesizeProdSeededSchedule(effectiveProfile, {
    probeBudgetK: 6,
    seed,
  });

  const poolConfig: PoolOverloadConfig = {
    maxConnections,
    maxPending,
    acquireTimeoutMs: timeoutMs,
    serviceTimeP50Ms: p50,
    serviceTimeP95Ms: p95,
    serviceTimeP99Ms: p99,
    transientFailureRate: Math.max(0, Math.min(1, errorRate)),
    transientFailureMode: "429",
    burstConcurrency,
    arrivalSpacingMs: 5,
    seed,
    fixedNowMs: payload.fixedNowMs ?? DEFAULT_FIXED_NOW_MS,
  };

  const poolReport = await simulateVirtualPoolOverload(poolConfig, async (ctx) => {
    let attempt = 0;
    while (true) {
      const lease = await ctx.acquireConnection("primary");
      try {
        await lease.executeWork();
        lease.release();
        return "ok";
      } catch (err: unknown) {
        lease.release();
        if (attempt >= retries) throw err;
        attempt++;
        ctx.recordLogicalRetry();
        await ctx.sleep(Math.min(500, 50 * attempt));
      }
    }
  });

  return { schedule, poolReport, profile: effectiveProfile };
}

function readBodyText(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer | string) => {
      chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function writeJsonResponse(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
  });
  res.end(payload);
}

function writeNdjsonLine(res: ServerResponse, frame: unknown): void {
  res.write(`${JSON.stringify(frame)}\n`);
}

/**
 * Warm local Aileron daemon serving NDJSON streaming behavioral analysis over
 * a Unix domain socket or `127.0.0.1` loopback port.
 */
export class AileronDaemon {
  public readonly irPool: IrWorkerPool;
  public readonly astCache: AstMerkleCache;
  public readonly casStore: LocalCasStore;
  public readonly snapshotCache: WorkspaceSnapshotCache;

  private readonly prodWorldCache = new Map<string, ProdWorldModel | null>();
  private readonly workspaceRuntimes = new Map<string, WorkspaceRuntimeEntry>();
  private readonly server: http.Server;
  private readonly startedAtMs = Date.now();
  private readonly idleTimeoutMs: number | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private listenTarget: { readonly url?: string; readonly socketPath?: string } = {};
  private closed = false;

  constructor(private readonly options: AileronDaemonOptions = {}) {
    this.irPool = new IrWorkerPool(options.irWorkerOptions);
    this.astCache = new AstMerkleCache();
    this.casStore = new LocalCasStore();
    this.snapshotCache = createWorkspaceSnapshotCache();
    this.idleTimeoutMs = options.idleTimeoutMs;

    this.server = http.createServer((req, res) => {
      this.resetIdleTimer();
      void this.handleRequest(req, res);
    });
  }

  public endpoint(): DaemonConnectionTarget {
    return this.listenTarget;
  }

  public async start(): Promise<DaemonConnectionTarget> {
    if (this.options.defaultRoot) {
      this.getProdWorld(this.options.defaultRoot);
    }
    if (this.options.socketPath) {
      const sock = resolve(this.options.socketPath);
      if (existsSync(sock)) {
        try {
          unlinkSync(sock);
        } catch {
          // ignore stale socket removal error
        }
      }
      await new Promise<void>((resolveListen, rejectListen) => {
        this.server.once("error", rejectListen);
        this.server.listen(sock, () => {
          this.server.off("error", rejectListen);
          resolveListen();
        });
      });
      this.listenTarget = { socketPath: sock };
    } else {
      const port = this.options.port ?? 0;
      await new Promise<void>((resolveListen, rejectListen) => {
        this.server.once("error", rejectListen);
        this.server.listen(port, "127.0.0.1", () => {
          this.server.off("error", rejectListen);
          resolveListen();
        });
      });
      const addr = this.server.address() as AddressInfo | null;
      const boundPort = addr?.port ?? port;
      this.listenTarget = { url: `http://127.0.0.1:${boundPort}` };
    }

    this.resetIdleTimer();
    return this.listenTarget;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.stopAllWorkspaceWatchers();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
    if (this.listenTarget.socketPath && existsSync(this.listenTarget.socketPath)) {
      try {
        unlinkSync(this.listenTarget.socketPath);
      } catch {
        // ignore
      }
    }
    await this.irPool.close();
  }

  private resetIdleTimer(): void {
    if (this.idleTimeoutMs === undefined || this.idleTimeoutMs <= 0 || this.closed) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private getProdWorld(root: string): ProdWorldModel | null {
    const abs = resolve(root);
    if (this.prodWorldCache.has(abs)) {
      return this.prodWorldCache.get(abs) ?? null;
    }
    const loaded = loadProdWorldModel(abs);
    this.prodWorldCache.set(abs, loaded);
    return loaded;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    try {
      if (method === "GET" && urlPath === "/v1/health") {
        const body: DaemonHealthResponse = {
          ok: true,
          pid: process.pid,
          uptimeMs: Date.now() - this.startedAtMs,
          endpoint: this.listenTarget.socketPath ?? this.listenTarget.url ?? "",
          astParseCount: this.astCache.parseCount,
          casObjects: this.casStore.size(),
          loadedProdWorlds: this.prodWorldCache.size,
          irWorker: this.irPool.stats(),
        };
        writeJsonResponse(res, 200, body);
        return;
      }

      if (method === "GET" && urlPath === "/v2/workspace/status") {
        const parsedUrl = new URL(req.url ?? "/v2/workspace/status", "http://127.0.0.1");
        const rawRoot = parsedUrl.searchParams.get("root") ?? this.options.defaultRoot ?? process.cwd();
        this.handleWorkspaceStatus(rawRoot, res);
        return;
      }

      if (method === "POST" && urlPath === "/v1/shutdown") {
        writeJsonResponse(res, 200, { ok: true });
        setTimeout(() => {
          void this.close();
        }, 10);
        return;
      }

      if (method !== "POST") {
        writeJsonResponse(res, 405, { ok: false, error: `Method not allowed: ${method}` });
        return;
      }

      const raw = await readBodyText(req);
      let body: unknown;
      try {
        body = raw.trim().length > 0 ? JSON.parse(raw) : {};
      } catch {
        writeJsonResponse(res, 400, { ok: false, error: "Invalid JSON request body." });
        return;
      }

      if (urlPath === "/v1/audit") {
        await this.handleAudit(body as DaemonAuditPayload, res);
        return;
      }
      if (urlPath === "/v1/diff") {
        await this.handleDiff(body as DaemonDiffPayload, res);
        return;
      }
      if (urlPath === "/v1/what-if") {
        await this.handleWhatIf(body as DaemonWhatIfPayload, res);
        return;
      }
      if (urlPath === "/v1/gate") {
        await this.handleGate(body as DaemonGatePayload, res);
        return;
      }
      if (urlPath === "/v2/bootstrap") {
        this.handleV2Bootstrap(body as DaemonV2BootstrapPayload, res);
        return;
      }
      if (urlPath === "/v2/delta") {
        this.handleV2Delta(body as DaemonV2DeltaPayload, res);
        return;
      }
      if (urlPath === "/v2/validate") {
        this.handleV2Validate(body as DaemonV2ValidatePayload, res);
        return;
      }
      if (urlPath === "/v2/drift") {
        this.handleV2Drift(body as DaemonV2DriftPayload, res);
        return;
      }
      if (urlPath === "/v2/workspace/init") {
        this.handleWorkspaceInit(body as DaemonWorkspaceInitPayload, req, res);
        return;
      }
      if (urlPath === "/v2/workspace/watch") {
        this.handleWorkspaceWatch(body as DaemonWorkspaceWatchPayload, res);
        return;
      }
      if (urlPath === "/v2/workspace/check") {
        this.handleWorkspaceCheck(body as DaemonWorkspaceCheckPayload, req, res);
        return;
      }
      if (urlPath === "/v2/workspace/promote") {
        this.handleWorkspacePromote(body as DaemonWorkspacePromotePayload, req, res);
        return;
      }
      if (urlPath === "/v2/workspace/design") {
        this.handleWorkspaceDesign(body as DaemonWorkspaceDesignPayload, req, res);
        return;
      }

      writeJsonResponse(res, 404, { ok: false, error: `Unknown endpoint: ${urlPath}` });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        writeJsonResponse(res, 500, { ok: false, error: msg });
      } else {
        writeNdjsonLine(res, { event: "error", error: msg });
        res.end();
      }
    }
  }

  private resolveFilesMap(
    root: string,
    paths?: readonly string[],
    inlineFiles?: Readonly<Record<string, string>>,
  ): Result<string, { readonly files: Record<string, string>; readonly relPaths: readonly string[] }> {
    const files: Record<string, string> = {};
    const relPaths: string[] = [];
    if (inlineFiles) {
      for (const [k, v] of Object.entries(inlineFiles)) {
        files[k] = v;
        relPaths.push(k);
      }
      return Ok({ files, relPaths });
    }
    for (const p of paths ?? []) {
      const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        return Err(`Target file not found: ${p}`);
      }
      const rel = relative(root, abs).replaceAll("\\", "/");
      const key = rel.startsWith("..") ? abs : rel;
      files[key] = readFileSync(abs, "utf8");
      relPaths.push(key);
    }
    return Ok({ files, relPaths });
  }

  private async handleAudit(payload: DaemonAuditPayload, res: ServerResponse): Promise<void> {
    const tStart = performance.now();
    const root = resolve(payload.root ?? this.options.defaultRoot ?? process.cwd());
    const loadedRes = this.resolveFilesMap(root, payload.paths, payload.files);
    if (loadedRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: loadedRes.error });
      return;
    }
    const { files, relPaths } = loadedRes.value;
    const astParsesBefore = this.astCache.parseCount;

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });

    const s1T0 = performance.now();
    const merkleRoots: Record<string, string> = {};
    let unsettledPromises = 0;
    let paramMutations = 0;
    let lossyClones = 0;

    for (const [fk, src] of Object.entries(files)) {
      this.casStore.put(src);
      if (!TS_EXT_RE.test(fk)) continue;
      const snap = this.astCache.getOrParse(`${fk}:${sha256Hex16(src)}`, src);
      merkleRoots[fk] = computePerTestSliceRoot(snap, []);
      unsettledPromises += detectUnsettledCallbackPromisesInSource(fk, src).length;
      paramMutations += detectParamMutationsInSource(fk, src).length;
      lossyClones += detectLossyClonesInSource(fk, src).length;
    }

    const specPaths = payload.specPaths ?? [];
    const scanMockOnly = payload.scanMockOnlySpecs !== false;
    let stage1MockOnlyCount = 0;
    if (scanMockOnly && specPaths.length > 0) {
      for (const rawSpec of specPaths) {
        const specAbs = isAbsolute(rawSpec) ? resolve(rawSpec) : resolve(root, rawSpec);
        if (!existsSync(specAbs) || !statSync(specAbs).isFile()) continue;
        const rep = detectMockOnlySpec(specAbs, readFileSync(specAbs, "utf8"));
        if (rep.isMockOnly) stage1MockOnlyCount++;
      }
    }

    const prod = this.getProdWorld(root);
    const warmAudit = await runWarmBehavioralAudit(this.irPool, files, undefined, {
      workspaceRoot: root,
      ...(prod ? { prodModel: prod } : {}),
    });
    const staticAstCount = unsettledPromises + paramMutations + lossyClones;
    const staticCount =
      warmAudit.tag === "Ok"
        ? warmAudit.value.auditFindings.length +
          warmAudit.value.ioWorldFindings.length +
          warmAudit.value.diskSchemaFindings.length +
          warmAudit.value.chaosFindings.length +
          staticAstCount
        : staticAstCount;
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    writeNdjsonLine(res, {
      event: "stage1",
      command: "audit",
      daemon: true,
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: Object.keys(files).length,
      merkleRoots,
      stage1Hotspots: staticCount,
      stage1Ms,
      stage1AstChecks: { unsettledPromises, paramMutations, lossyClones },
      ...(scanMockOnly && specPaths.length > 0 ? { stage1MockOnlyCount } : {}),
    });

    if (payload.stage1Only) {
      const totalMs = Number((performance.now() - tStart).toFixed(2));
      writeNdjsonLine(res, {
        event: "summary",
        command: "audit",
        daemon: true,
        tsMs: totalMs,
        ok: staticCount === 0,
        confirmedCount: 0,
        refutedStaticFpCount: 0,
        dynamicOnlyCount: 0,
        staticPassThroughCount: staticCount,
        mockOnlySpecCount: stage1MockOnlyCount,
        airGapBlockedCount: 0,
        astParseCount: this.astCache.parseCount - astParsesBefore,
        stage1Ms,
        stage2Ms: 0,
        totalMs,
      });
      res.end();
      return;
    }

    const s2T0 = performance.now();
    const report = await runHybridVerification({
      workspaceRoot: root,
      files,
      targetPaths: relPaths,
      ...(specPaths.length > 0 ? { specPaths } : {}),
      ...(payload.chaosModes !== undefined ? { chaosModes: payload.chaosModes } : {}),
      scanMockOnlySpecs: scanMockOnly,
      fixedNowMs: payload.fixedNowMs ?? DEFAULT_FIXED_NOW_MS,
      hangTimeoutMs: payload.hangTimeoutMs ?? 60,
      astCache: this.astCache,
    });
    const stage2Ms = Number((performance.now() - s2T0).toFixed(2));

    for (const f of report.confirmed) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "confirmed",
        payload: f,
      });
    }
    for (const r of report.refutedStaticFps) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "refuted",
        payload: r,
      });
    }
    for (const d of report.dynamicOnly) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "dynamic-only",
        payload: d,
      });
    }
    for (const p of report.staticPassThrough) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "static-pass-through",
        payload: p,
      });
    }
    for (const m of report.mockOnlySpecs) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "audit",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "mock-only",
        payload: m,
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    const hasFindings = report.confirmed.length > 0 || report.dynamicOnly.length > 0;
    writeNdjsonLine(res, {
      event: "summary",
      command: "audit",
      daemon: true,
      tsMs: totalMs,
      ok: !hasFindings,
      confirmedCount: report.confirmed.length,
      refutedStaticFpCount: report.refutedStaticFps.length,
      dynamicOnlyCount: report.dynamicOnly.length,
      staticPassThroughCount: report.staticPassThrough.length,
      mockOnlySpecCount: report.mockOnlySpecs.length,
      airGapBlockedCount: report.airGapBlockedCount,
      astParseCount: this.astCache.parseCount - astParsesBefore,
      stage1Ms,
      stage2Ms,
      totalMs,
    });
    res.end();
  }

  private async handleDiff(payload: DaemonDiffPayload, res: ServerResponse): Promise<void> {
    const tStart = performance.now();
    const root = resolve(payload.root ?? this.options.defaultRoot ?? process.cwd());
    const astParsesBefore = this.astCache.parseCount;

    let filesBefore: Record<string, string>;
    let filesAfter: Record<string, string>;
    let changedFiles: string[];

    if (payload.filesBefore && payload.filesAfter) {
      filesBefore = { ...payload.filesBefore };
      filesAfter = { ...payload.filesAfter };
      changedFiles =
        payload.changedFiles && payload.changedFiles.length > 0
          ? [...payload.changedFiles]
          : Object.keys(filesAfter).filter((k) => filesBefore[k] !== filesAfter[k]);
    } else {
      if (!payload.beforePath || !payload.afterPath) {
        writeJsonResponse(res, 400, {
          ok: false,
          error: "diff requires either filesBefore+filesAfter or beforePath+afterPath.",
        });
        return;
      }
      const beforeAbs = isAbsolute(payload.beforePath)
        ? resolve(payload.beforePath)
        : resolve(root, payload.beforePath);
      const afterAbs = isAbsolute(payload.afterPath)
        ? resolve(payload.afterPath)
        : resolve(root, payload.afterPath);
      if (!existsSync(beforeAbs) || !statSync(beforeAbs).isFile()) {
        writeJsonResponse(res, 400, { ok: false, error: `Before file not found: ${payload.beforePath}` });
        return;
      }
      if (!existsSync(afterAbs) || !statSync(afterAbs).isFile()) {
        writeJsonResponse(res, 400, { ok: false, error: `After file not found: ${payload.afterPath}` });
        return;
      }
      const relAfter = relative(root, afterAbs).replaceAll("\\", "/");
      const fk = relAfter.startsWith("..") ? afterAbs : relAfter;
      filesBefore = { [fk]: readFileSync(beforeAbs, "utf8") };
      filesAfter = { [fk]: readFileSync(afterAbs, "utf8") };
      changedFiles = [fk];
    }

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });

    const s1T0 = performance.now();
    const merkleRoots: Record<string, string> = {};
    let merkleUnchanged = changedFiles.length > 0;
    for (const fk of changedFiles) {
      const bSrc = filesBefore[fk];
      const aSrc = filesAfter[fk];
      if (bSrc !== undefined) this.casStore.put(bSrc);
      if (aSrc !== undefined) this.casStore.put(aSrc);
      if (TS_EXT_RE.test(fk) && bSrc !== undefined && aSrc !== undefined) {
        const bSnap = this.astCache.getOrParse(`${fk}:b:${sha256Hex16(bSrc)}`, bSrc);
        const aSnap = this.astCache.getOrParse(`${fk}:a:${sha256Hex16(aSrc)}`, aSrc);
        const bRoot = computePerTestSliceRoot(bSnap, []);
        const aRoot = computePerTestSliceRoot(aSnap, []);
        merkleRoots[fk] = aRoot;
        if (bRoot !== aRoot) merkleUnchanged = false;
      } else {
        merkleUnchanged = false;
      }
    }

    const prod = this.getProdWorld(root);
    const diffRes = await runWarmBehavioralDiff(this.irPool, {
      filesBefore,
      filesAfter,
      changedFiles,
      maxScenarios: payload.maxScenarios ?? 32,
      workspaceRoot: root,
      ...(prod ? { prodModel: prod } : {}),
    });

    if (diffRes.tag === "Err") {
      writeNdjsonLine(res, { event: "error", error: diffRes.error });
      res.end();
      return;
    }

    const report = diffRes.value;
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));
    writeNdjsonLine(res, {
      event: "stage1",
      command: "diff",
      daemon: true,
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: changedFiles.length,
      merkleRoots,
      stage1Hotspots: report.divergences.length,
      stage1Ms,
      procsCompared: report.procsCompared,
      divergedProcs: report.divergedProcs,
      status: report.status,
      merkleUnchanged,
    });

    for (const div of report.divergences) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "diff",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "static-divergence",
        payload: div,
      });
    }

    const s2T0 = performance.now();
    let dynamicDiffsCount = 0;
    let merkleReused = merkleUnchanged;
    const tsTargets = changedFiles.filter(
      (fk) => TS_EXT_RE.test(fk) && filesAfter[fk] !== undefined,
    );
    if (!payload.staticOnly && tsTargets.length > 0 && !merkleUnchanged) {
      const dynReport = await runDynamicTwinVerify({
        workspaceRoot: root,
        files: filesAfter,
        targetPaths: tsTargets,
        ...(payload.specPaths && payload.specPaths.length > 0
          ? { specPaths: payload.specPaths }
          : {}),
        baseRevisionSnapshot: filesBefore,
        fixedNowMs: payload.fixedNowMs ?? DEFAULT_FIXED_NOW_MS,
        hangTimeoutMs: payload.hangTimeoutMs ?? 60,
        astCache: this.astCache,
      });
      merkleReused =
        tsTargets.length > 0 &&
        tsTargets.every((t) => dynReport.reusedTargets.includes(t));
      dynamicDiffsCount = dynReport.behavioralDiffs.length;
      for (const bd of dynReport.behavioralDiffs) {
        writeNdjsonLine(res, {
          event: "witness",
          command: "diff",
          tsMs: Number((performance.now() - tStart).toFixed(2)),
          category: "dynamic-behavioral-diff",
          payload: bd,
        });
      }
    }

    const stage2Ms = Number((performance.now() - s2T0).toFixed(2));
    const totalMs = Number((performance.now() - tStart).toFixed(2));
    const diverged = report.status === "diverged" || dynamicDiffsCount > 0;
    writeNdjsonLine(res, {
      event: "summary",
      command: "diff",
      daemon: true,
      tsMs: totalMs,
      ok: !diverged,
      status: diverged ? "diverged" : "equivalent",
      merkleReused,
      procsCompared: report.procsCompared,
      divergedProcs: report.divergedProcs,
      staticDivergencesCount: report.divergences.length,
      dynamicDiffsCount,
      astParseCount: this.astCache.parseCount - astParsesBefore,
      stage1Ms,
      stage2Ms,
      totalMs,
    });
    res.end();
  }

  private async handleWhatIf(payload: DaemonWhatIfPayload, res: ServerResponse): Promise<void> {
    const tStart = performance.now();
    const root = resolve(payload.root ?? this.options.defaultRoot ?? process.cwd());
    const prod = this.getProdWorld(root);

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });

    const s1T0 = performance.now();
    const sim = await runDaemonWhatIfSimulation(payload, prod);
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    writeNdjsonLine(res, {
      event: "stage1",
      command: "what-if",
      daemon: true,
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: sim.poolReport.anomalies.length,
      stage1Ms,
      poolSaturated: sim.schedule.poolSaturated,
      rankedModes: sim.schedule.rankedModes,
    });

    for (const anomaly of sim.poolReport.anomalies) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "what-if",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "what-if-finding",
        payload: anomaly,
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    writeNdjsonLine(res, {
      event: "summary",
      command: "what-if",
      daemon: true,
      tsMs: totalMs,
      ok: sim.poolReport.anomalies.length === 0,
      astParseCount: 0,
      stage1Ms,
      stage2Ms: 0,
      totalMs,
      poolSummary: {
        completedRequests: sim.poolReport.metrics.succeededRequests,
        failedRequests: sim.poolReport.metrics.failedRequests,
        peakActiveConnections: sim.poolReport.metrics.peakActiveConnections,
        peakQueueDepth: sim.poolReport.metrics.peakQueueDepth,
        retryAmplificationFactor: sim.poolReport.metrics.retryAmplificationFactor,
        virtualElapsedMs: sim.poolReport.metrics.virtualElapsedMs,
        wallElapsedMs: sim.poolReport.metrics.wallClockMs,
        findingsCount: sim.poolReport.anomalies.length,
      },
    });
    res.end();
  }

  private async handleGate(payload: DaemonGatePayload, res: ServerResponse): Promise<void> {
    const tStart = performance.now();
    const root = resolve(payload.root ?? this.options.defaultRoot ?? process.cwd());
    if (!payload.editedFile || typeof payload.contentAfter !== "string") {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "gate requires editedFile and contentAfter.",
      });
      return;
    }
    const contentBefore = payload.contentBefore ?? "";
    const tx = this.casStore.beginTransaction(
      payload.editedFile,
      contentBefore,
      payload.contentAfter,
    );

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });

    const s1T0 = performance.now();
    const prod = this.getProdWorld(root);
    const gateRes = evaluatePreWriteBehavioralGate({
      workspaceRoot: root,
      editedFile: payload.editedFile,
      contentBefore,
      contentAfter: payload.contentAfter,
      mode: payload.mode ?? "strict",
      maxScenarios: payload.maxScenarios ?? 24,
      ...(prod ? { prodModel: prod } : {}),
    });

    // Also keep warm IR pool hydrated for the edited file
    await this.irPool.extractFiles({ [payload.editedFile]: payload.contentAfter });
    const stage1Ms = Number((performance.now() - s1T0).toFixed(2));

    let committed = false;
    if (gateRes.decision === "block") {
      this.casStore.rollback(tx.txId);
    } else {
      this.casStore.commit(tx.txId);
      committed = true;
      if (payload.applyOnAllow) {
        const targetAbs = isAbsolute(payload.editedFile)
          ? resolve(payload.editedFile)
          : resolve(root, payload.editedFile);
        writeFileSync(targetAbs, payload.contentAfter, "utf8");
      }
    }

    writeNdjsonLine(res, {
      event: "stage1",
      command: "gate",
      daemon: true,
      tsMs: Number((performance.now() - tStart).toFixed(2)),
      filesCount: 1,
      merkleRoots: { [payload.editedFile]: tx.afterHash.slice(0, 16) },
      stage1Hotspots: gateRes.blockingReasons.length + gateRes.warningReasons.length,
      stage1Ms,
      decision: gateRes.decision,
    });

    for (const reason of gateRes.blockingReasons) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "gate",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "gate-block",
        payload: { reason, editedFile: payload.editedFile },
      });
    }
    for (const reason of gateRes.warningReasons) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "gate",
        tsMs: Number((performance.now() - tStart).toFixed(2)),
        category: "gate-warn",
        payload: { reason, editedFile: payload.editedFile },
      });
    }

    const totalMs = Number((performance.now() - tStart).toFixed(2));
    writeNdjsonLine(res, {
      event: "summary",
      command: "gate",
      daemon: true,
      tsMs: totalMs,
      ok: gateRes.decision !== "block",
      decision: gateRes.decision,
      committed,
      txId: tx.txId,
      casBeforeHash: tx.beforeHash,
      casAfterHash: tx.afterHash,
      blockingCount: gateRes.blockingReasons.length,
      warningCount: gateRes.warningReasons.length,
      feedback: formatBehavioralGateFeedback(gateRes),
      astParseCount: 0,
      stage1Ms,
      stage2Ms: 0,
      totalMs,
    });
    res.end();
  }

  private handleV2Bootstrap(payload: DaemonV2BootstrapPayload, res: ServerResponse): void {
    const tStart = performance.now();
    let spans: readonly TelemetrySpan[];
    if (typeof payload.spans === "string") {
      const parsed = parseTelemetrySpans(payload.spans);
      if (parsed.tag === "Err") {
        writeJsonResponse(res, 400, { ok: false, error: parsed.error });
        return;
      }
      spans = parsed.value;
    } else if (Array.isArray(payload.spans)) {
      spans = payload.spans;
    } else {
      writeJsonResponse(res, 400, { ok: false, error: "v2/bootstrap requires spans array or JSONL string." });
      return;
    }

    const { skeleton, state } = buildSerializedState0FromSpans(
      spans,
      payload.version ?? "State_0",
    );
    const totalMs = Number((performance.now() - tStart).toFixed(2));
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "state-bootstrap",
      daemon: true,
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: Object.keys(skeleton.ports).length,
      stage1Ms: totalMs,
      portsCount: Object.keys(skeleton.ports).length,
      entitiesCount: Object.keys(state.entities).length,
    });
    writeNdjsonLine(res, {
      event: "summary",
      command: "state-bootstrap",
      daemon: true,
      tsMs: totalMs,
      ok: true,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
      skeleton,
      state,
    });
    res.end();
  }

  private handleV2Delta(payload: DaemonV2DeltaPayload, res: ServerResponse): void {
    const tStart = performance.now();
    if (!payload.fromState || !payload.toState || !Array.isArray(payload.scenarios)) {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/delta requires fromState, toState, and scenarios.",
      });
      return;
    }
    const matPrev = materializeFormalState(payload.fromState);
    if (matPrev.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: matPrev.error });
      return;
    }
    const matNext = materializeFormalState(payload.toState);
    if (matNext.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: matNext.error });
      return;
    }
    const deltaRes = computeStateDelta(matPrev.value, matNext.value, payload.scenarios);
    if (deltaRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: JSON.stringify(deltaRes.error) });
      return;
    }
    const delta = deltaRes.value;
    const card = formatPortTraceCard(delta);
    const totalMs = Number((performance.now() - tStart).toFixed(2));

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "state-design",
      daemon: true,
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: delta.requiredTraceDeltas.length,
      stage1Ms: totalMs,
      requiredDeltasCount: delta.requiredTraceDeltas.length,
      preservedInvariantsCount: delta.preservedInvariants.length,
    });
    for (const d of delta.requiredTraceDeltas) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "state-design",
        tsMs: totalMs,
        category: "v2-required-delta",
        payload: d,
      });
    }
    for (const inv of delta.preservedInvariants) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "state-design",
        tsMs: totalMs,
        category: "v2-locked-invariant",
        payload: inv,
      });
    }
    writeNdjsonLine(res, {
      event: "summary",
      command: "state-design",
      daemon: true,
      tsMs: totalMs,
      ok: true,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
      delta,
      scenarios: payload.scenarios,
      portTraceCard: card,
    });
    res.end();
  }

  private handleV2Validate(payload: DaemonV2ValidatePayload, res: ServerResponse): void {
    const tStart = performance.now();
    if (!payload.stateNext || !payload.delta || !Array.isArray(payload.scenarios) || !payload.filePath) {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/validate requires stateNext, delta, scenarios, and filePath.",
      });
      return;
    }
    let source = payload.source;
    if (source === undefined) {
      const root = resolve(payload.root ?? this.options.defaultRoot ?? process.cwd());
      const abs = isAbsolute(payload.filePath)
        ? resolve(payload.filePath)
        : resolve(root, payload.filePath);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        writeJsonResponse(res, 400, { ok: false, error: `Candidate file not found: ${payload.filePath}` });
        return;
      }
      source = readFileSync(abs, "utf8");
    }
    this.casStore.put(source);

    const valRes = validateTsFileAgainstDelta(
      payload.stateNext,
      payload.delta,
      payload.scenarios,
      source,
      payload.filePath,
      payload.entityId,
    );
    if (valRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: valRes.error });
      return;
    }
    const conformance = valRes.value;
    const card = formatPortTraceCard(payload.delta, conformance);
    const totalMs = Number((performance.now() - tStart).toFixed(2));

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "delta-validate",
      daemon: true,
      tsMs: totalMs,
      filesCount: 1,
      merkleRoots: { [payload.filePath]: sha256Hex16(source) },
      stage1Hotspots: conformance.mismatches.length,
      stage1Ms: totalMs,
      passed: conformance.passed,
    });
    for (const m of conformance.mismatches) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "delta-validate",
        tsMs: totalMs,
        category: m.category,
        payload: m,
      });
    }
    writeNdjsonLine(res, {
      event: "summary",
      command: "delta-validate",
      daemon: true,
      tsMs: totalMs,
      ok: conformance.passed,
      passed: conformance.passed,
      checkedDeltas: conformance.checkedDeltas,
      checkedInvariants: conformance.checkedInvariants,
      mismatchesCount: conformance.mismatches.length,
      conformance,
      portTraceCard: card,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    });
    res.end();
  }

  private handleV2Drift(payload: DaemonV2DriftPayload, res: ServerResponse): void {
    const tStart = performance.now();
    if (!payload.state) {
      writeJsonResponse(res, 400, { ok: false, error: "v2/drift requires state." });
      return;
    }
    let spans: readonly TelemetrySpan[];
    if (typeof payload.spans === "string") {
      const parsed = parseTelemetrySpans(payload.spans);
      if (parsed.tag === "Err") {
        writeJsonResponse(res, 400, { ok: false, error: parsed.error });
        return;
      }
      spans = parsed.value;
    } else if (Array.isArray(payload.spans)) {
      spans = payload.spans;
    } else {
      writeJsonResponse(res, 400, { ok: false, error: "v2/drift requires spans array or JSONL string." });
      return;
    }

    const signals = checkSerializedStateDrift(payload.state, spans);
    const totalMs = Number((performance.now() - tStart).toFixed(2));
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "drift-check",
      daemon: true,
      tsMs: totalMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: signals.length,
      stage1Ms: totalMs,
      driftCount: signals.length,
    });
    for (const sig of signals) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "drift-check",
        tsMs: totalMs,
        category: "v2-drift",
        payload: sig,
      });
    }
    writeNdjsonLine(res, {
      event: "summary",
      command: "drift-check",
      daemon: true,
      tsMs: totalMs,
      ok: signals.length === 0,
      driftDetected: signals.length > 0,
      driftCount: signals.length,
      signals,
      astParseCount: 0,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    });
    res.end();
  }

  /* =========================================================================
   * Workspace Contour & Live File-Watcher (`/v2/workspace/*`, Track 15C)
   * ========================================================================= */

  private getOrCreateWorkspaceRuntime(absRoot: string): WorkspaceRuntimeEntry {
    const existing = this.workspaceRuntimes.get(absRoot);
    if (existing) return existing;
    const entry: WorkspaceRuntimeEntry = {
      workspaceRoot: absRoot,
      watcherActive: false,
      watchers: [],
      debounceTimers: new Map(),
      lastRecomputeMs: 0,
      recomputeCount: 0,
      recomputeHistoryMs: [],
      lastChangedFile: null,
      liveViolationsByFile: new Map(),
    };
    this.workspaceRuntimes.set(absRoot, entry);
    return entry;
  }

  private shouldIgnoreWatchPath(relPath: string): boolean {
    const norm = relPath.replaceAll("\\", "/");
    if (norm.includes(".tmp-")) return true;
    const parts = norm.split("/");
    for (const part of parts) {
      if (WATCH_IGNORE_SEGMENTS.has(part)) return true;
    }
    return !TS_EXT_RE.test(norm);
  }

  private scheduleWatchedFileRecompute(entry: WorkspaceRuntimeEntry, rawRelFile: string): void {
    if (this.closed || !entry.watcherActive) return;
    const normRel = normalizeWorkspaceRelPath(entry.workspaceRoot, rawRelFile);
    if (this.shouldIgnoreWatchPath(normRel)) return;

    const prevTimer = entry.debounceTimers.get(normRel);
    if (prevTimer !== undefined) clearTimeout(prevTimer);

    const timer = setTimeout(() => {
      entry.debounceTimers.delete(normRel);
      if (this.closed || !entry.watcherActive) return;
      const absFile = resolve(entry.workspaceRoot, normRel);
      if (!existsSync(absFile)) {
        entry.liveViolationsByFile.delete(normRel);
        return;
      }
      const res = evaluateFileAgainstWorkspaceInvariants(
        entry.workspaceRoot,
        normRel,
        undefined,
        this.astCache,
        this.snapshotCache,
      );
      if (res.tag === "Ok") {
        entry.lastRecomputeMs = res.value.durationMs;
        entry.recomputeCount++;
        entry.lastChangedFile = normRel;
        if (entry.recomputeHistoryMs.length < 256) {
          entry.recomputeHistoryMs.push(res.value.durationMs);
        }
        if (res.value.violations.length > 0) {
          entry.liveViolationsByFile.set(normRel, res.value.violations);
        } else {
          entry.liveViolationsByFile.delete(normRel);
        }
      }
    }, WATCH_DEBOUNCE_MS);
    timer.unref();
    entry.debounceTimers.set(normRel, timer);
  }

  private collectWatchableDirs(absRoot: string): readonly string[] {
    const dirs: string[] = [absRoot];
    const walk = (dir: string, depth: number): void => {
      if (depth > 8 || dirs.length >= 256) return;
      let entries: readonly string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (WATCH_IGNORE_SEGMENTS.has(name)) continue;
        const full = join(dir, name);
        try {
          if (statSync(full).isDirectory()) {
            dirs.push(full);
            walk(full, depth + 1);
          }
        } catch {
          // ignore unreadable entry
        }
      }
    };
    walk(absRoot, 0);
    return dirs;
  }

  private startWorkspaceWatcher(absRoot: string): Result<string, number> {
    if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
      return Err(`Workspace directory not found: ${absRoot}`);
    }
    const entry = this.getOrCreateWorkspaceRuntime(absRoot);
    if (entry.watcherActive) {
      return Ok(entry.watchers.length);
    }
    try {
      const w = watch(absRoot, { recursive: true }, (_eventType, filename) => {
        if (typeof filename === "string" && filename.length > 0) {
          this.scheduleWatchedFileRecompute(entry, filename);
        }
      });
      w.on("error", () => {
        // tolerate transient fs watcher errors
      });
      entry.watchers.push(w);
      entry.watcherActive = true;
      return Ok(entry.watchers.length);
    } catch {
      // Fallback for environments without recursive fs.watch support
      const dirs = this.collectWatchableDirs(absRoot);
      for (const dir of dirs) {
        try {
          const w = watch(dir, (_eventType, filename) => {
            if (typeof filename === "string" && filename.length > 0) {
              const full = join(dir, filename);
              this.scheduleWatchedFileRecompute(entry, full);
            }
          });
          w.on("error", () => {
            // ignore
          });
          entry.watchers.push(w);
        } catch {
          // skip unwatched subdirectory
        }
      }
      entry.watcherActive = entry.watchers.length > 0;
      return Ok(entry.watchers.length);
    }
  }

  private stopWorkspaceWatcher(absRoot: string): void {
    const entry = this.workspaceRuntimes.get(absRoot);
    if (!entry) return;
    entry.watcherActive = false;
    for (const timer of entry.debounceTimers.values()) {
      clearTimeout(timer);
    }
    entry.debounceTimers.clear();
    while (entry.watchers.length > 0) {
      const w = entry.watchers.pop();
      try {
        w?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private stopAllWorkspaceWatchers(): void {
    for (const absRoot of [...this.workspaceRuntimes.keys()]) {
      this.stopWorkspaceWatcher(absRoot);
    }
  }

  private wantsNdjson(payloadStream: boolean | undefined, req: IncomingMessage): boolean {
    if (payloadStream === true) return true;
    const accept = req.headers["accept"];
    return typeof accept === "string" && accept.includes("application/x-ndjson");
  }

  private handleWorkspaceInit(
    payload: DaemonWorkspaceInitPayload,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    if (!payload.workspaceRoot || typeof payload.workspaceRoot !== "string") {
      writeJsonResponse(res, 400, { ok: false, error: "v2/workspace/init requires workspaceRoot." });
      return;
    }
    const absRoot = resolve(payload.workspaceRoot);
    const initRes = initWorkspaceState(absRoot, {
      ...(payload.maxFiles !== undefined ? { maxFiles: payload.maxFiles } : {}),
      ...(payload.includeTests !== undefined ? { includeTests: payload.includeTests } : {}),
      ...(payload.excludeDirs !== undefined ? { excludeDirs: payload.excludeDirs } : {}),
      casStore: this.casStore,
      snapshotCache: this.snapshotCache,
    });
    if (initRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: initRes.error });
      return;
    }

    const entry = this.getOrCreateWorkspaceRuntime(absRoot);
    entry.liveViolationsByFile.clear();
    let watcherActive = entry.watcherActive;
    if (payload.startWatcher === true) {
      const watchRes = this.startWorkspaceWatcher(absRoot);
      if (watchRes.tag === "Ok") watcherActive = true;
    }

    const out = {
      ...initRes.value,
      watcherActive,
    };

    if (!this.wantsNdjson(payload.stream, req)) {
      writeJsonResponse(res, 200, out);
      return;
    }

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "workspace-init",
      daemon: true,
      tsMs: initRes.value.durationMs,
      filesCount: initRes.value.filesScanned,
      merkleRoots: {},
      stage1Hotspots: initRes.value.portsCount,
      stage1Ms: initRes.value.durationMs,
      portsCount: initRes.value.portsCount,
      entitiesCount: initRes.value.entitiesCount,
    });
    writeNdjsonLine(res, {
      event: "summary",
      command: "workspace-init",
      daemon: true,
      tsMs: initRes.value.durationMs,
      ok: true,
      astParseCount: this.astCache.parseCount,
      stage1Ms: initRes.value.durationMs,
      stage2Ms: 0,
      totalMs: initRes.value.durationMs,
      workspace: out,
    });
    res.end();
  }

  private handleWorkspaceStatus(rawRoot: string, res: ServerResponse): void {
    const absRoot = resolve(rawRoot);
    const entry = this.workspaceRuntimes.get(absRoot);
    const snapRes = this.snapshotCache.getOrLoad(absRoot);

    const violationsByFile: Record<string, readonly WorkspaceViolation[]> = {};
    let totalViolations = 0;
    if (entry) {
      for (const [f, list] of entry.liveViolationsByFile.entries()) {
        violationsByFile[f] = list;
        totalViolations += list.length;
      }
    }

    const snap = snapRes.tag === "Ok" ? snapRes.value : null;
    const body: DaemonWorkspaceStatusResponse = {
      ok: true,
      workspaceRoot: absRoot,
      initialized: snap !== null,
      stateVersion: snap ? snap.invariants.stateVersion : null,
      activeDeltaId: snap?.activeDelta?.deltaId ?? null,
      filesScanned: snap ? snap.state.filesScanned : 0,
      portsCount: snap ? snap.state.portsCount : 0,
      portsByKind: snap ? snap.state.portsByKind : {},
      entitiesCount: snap ? snap.state.entitiesCount : 0,
      channelEdgeCount: snap ? snap.state.channelEdgeCount : 0,
      invariantsCount: snap ? snap.invariants.rules.length : 0,
      watcherActive: entry?.watcherActive ?? false,
      lastRecomputeMs: entry?.lastRecomputeMs ?? 0,
      recomputeCount: entry?.recomputeCount ?? 0,
      recomputeHistoryMs: entry ? [...entry.recomputeHistoryMs] : [],
      lastChangedFile: entry?.lastChangedFile ?? null,
      totalViolations,
      violationsByFile,
    };
    writeJsonResponse(res, 200, body);
  }

  private handleWorkspaceWatch(payload: DaemonWorkspaceWatchPayload, res: ServerResponse): void {
    if (!payload.workspaceRoot || typeof payload.workspaceRoot !== "string") {
      writeJsonResponse(res, 400, { ok: false, error: "v2/workspace/watch requires workspaceRoot." });
      return;
    }
    const absRoot = resolve(payload.workspaceRoot);
    if (payload.action === "start") {
      const started = this.startWorkspaceWatcher(absRoot);
      if (started.tag === "Err") {
        writeJsonResponse(res, 400, { ok: false, error: started.error });
        return;
      }
      writeJsonResponse(res, 200, {
        ok: true,
        workspaceRoot: absRoot,
        watcherActive: true,
        watchedHandles: started.value,
      });
      return;
    }
    if (payload.action === "stop") {
      this.stopWorkspaceWatcher(absRoot);
      writeJsonResponse(res, 200, {
        ok: true,
        workspaceRoot: absRoot,
        watcherActive: false,
        watchedHandles: 0,
      });
      return;
    }
    writeJsonResponse(res, 400, {
      ok: false,
      error: "v2/workspace/watch requires action 'start' or 'stop'.",
    });
  }

  private handleWorkspaceCheck(
    payload: DaemonWorkspaceCheckPayload,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    if (!payload.workspaceRoot || !payload.filePath) {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/workspace/check requires workspaceRoot and filePath.",
      });
      return;
    }
    const absRoot = resolve(payload.workspaceRoot);
    const checkRes = evaluateFileAgainstWorkspaceInvariants(
      absRoot,
      payload.filePath,
      payload.candidateSource,
      this.astCache,
      this.snapshotCache,
    );
    if (checkRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: checkRes.error });
      return;
    }
    const val = checkRes.value;

    // Only update live disk violation map when checking on-disk file (pure pre-write stays side-effect free)
    if (payload.candidateSource === undefined) {
      const entry = this.workspaceRuntimes.get(absRoot);
      if (entry) {
        entry.lastRecomputeMs = val.durationMs;
        if (val.violations.length > 0) {
          entry.liveViolationsByFile.set(val.filePath, val.violations);
        } else {
          entry.liveViolationsByFile.delete(val.filePath);
        }
      }
    }

    if (!this.wantsNdjson(payload.stream, req)) {
      writeJsonResponse(res, 200, val);
      return;
    }

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "workspace-check",
      daemon: true,
      tsMs: val.durationMs,
      filesCount: 1,
      merkleRoots: { [val.filePath]: val.contentHash.slice(0, 16) },
      stage1Hotspots: val.violations.length,
      stage1Ms: val.durationMs,
      passed: val.passed,
      merkleUnchanged: val.cacheHit,
    });
    for (const v of val.violations) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "workspace-check",
        tsMs: val.durationMs,
        category: "workspace-violation",
        payload: v,
      });
    }
    writeNdjsonLine(res, {
      event: "summary",
      command: "workspace-check",
      daemon: true,
      tsMs: val.durationMs,
      ok: val.passed,
      passed: val.passed,
      mismatchesCount: val.violations.length,
      merkleReused: val.cacheHit,
      astParseCount: this.astCache.parseCount,
      stage1Ms: val.durationMs,
      stage2Ms: 0,
      totalMs: val.durationMs,
      check: val,
    });
    res.end();
  }

  private handleWorkspacePromote(
    payload: DaemonWorkspacePromotePayload,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    if (!payload.workspaceRoot) {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/workspace/promote requires workspaceRoot.",
      });
      return;
    }
    const absRoot = resolve(payload.workspaceRoot);
    const promoRes = promoteApprovedDeltaToInvariants(absRoot, {
      ...(payload.deltaId !== undefined ? { deltaId: payload.deltaId } : {}),
      ...(payload.toVersion !== undefined ? { toVersion: payload.toVersion } : {}),
      ...(payload.rules !== undefined ? { rules: payload.rules } : {}),
      ...(payload.fromFiles !== undefined ? { fromFiles: payload.fromFiles } : {}),
      ...(payload.delta !== undefined ? { delta: payload.delta } : {}),
      ...(payload.fromActiveDelta !== undefined
        ? { fromActiveDelta: payload.fromActiveDelta }
        : {}),
      ...(payload.clearActiveDelta !== undefined
        ? { clearActiveDelta: payload.clearActiveDelta }
        : {}),
      ...(payload.lockCurrentPortsAsRequired !== undefined
        ? { lockCurrentPortsAsRequired: payload.lockCurrentPortsAsRequired }
        : {}),
      casStore: this.casStore,
      snapshotCache: this.snapshotCache,
    });
    if (promoRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: promoRes.error });
      return;
    }

    if (!this.wantsNdjson(payload.stream, req)) {
      writeJsonResponse(res, 200, promoRes.value);
      return;
    }

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "workspace-promote",
      daemon: true,
      tsMs: promoRes.value.durationMs,
      filesCount: 0,
      merkleRoots: {},
      stage1Hotspots: promoRes.value.rulesAddedOrUpdated,
      stage1Ms: promoRes.value.durationMs,
    });
    writeNdjsonLine(res, {
      event: "summary",
      command: "workspace-promote",
      daemon: true,
      tsMs: promoRes.value.durationMs,
      ok: true,
      astParseCount: this.astCache.parseCount,
      stage1Ms: promoRes.value.durationMs,
      stage2Ms: 0,
      totalMs: promoRes.value.durationMs,
      promotion: promoRes.value,
    });
    res.end();
  }

  private handleWorkspaceDesign(
    payload: DaemonWorkspaceDesignPayload,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const t0 = performance.now();
    if (!payload.workspaceRoot || typeof payload.workspaceRoot !== "string") {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/workspace/design requires workspaceRoot.",
      });
      return;
    }
    if (!payload.task || typeof payload.task !== "string" || payload.task.trim().length === 0) {
      writeJsonResponse(res, 400, {
        ok: false,
        error: "v2/workspace/design requires a non-empty task string.",
      });
      return;
    }
    const absRoot = resolve(payload.workspaceRoot);
    const designRes = designWorkspaceStateDeltaSafe({
      workspaceRoot: absRoot,
      task: payload.task,
      ...(payload.deltaId !== undefined ? { deltaId: payload.deltaId } : {}),
      ...(payload.targetFiles !== undefined ? { targetFiles: payload.targetFiles } : {}),
      ...(payload.allowPorts !== undefined ? { allowPorts: payload.allowPorts } : {}),
      ...(payload.forbidPorts !== undefined ? { forbidPorts: payload.forbidPorts } : {}),
      ...(payload.requiredPorts !== undefined ? { requiredPorts: payload.requiredPorts } : {}),
      ...(payload.forbidSequentialLoopPorts !== undefined
        ? { forbidSequentialLoopPorts: payload.forbidSequentialLoopPorts }
        : {}),
      ...(payload.persist !== undefined ? { persist: payload.persist } : {}),
    });
    if (designRes.tag === "Err") {
      writeJsonResponse(res, 400, { ok: false, error: designRes.error });
      return;
    }

    const contract = designRes.value;
    if (payload.persist === true) {
      this.snapshotCache.updateActiveDelta(absRoot, contract);
    }
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const out: DaemonWorkspaceDesignResponse = {
      ok: true,
      workspaceRoot: absRoot,
      persisted: payload.persist === true,
      durationMs,
      ...contract,
      contract,
    };

    if (!this.wantsNdjson(payload.stream, req)) {
      writeJsonResponse(res, 200, out);
      return;
    }

    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    writeNdjsonLine(res, {
      event: "stage1",
      command: "workspace-design",
      daemon: true,
      tsMs: durationMs,
      filesCount: contract.impactedFiles.length,
      merkleRoots: {},
      stage1Hotspots: contract.fileRules.length,
      stage1Ms: durationMs,
      deltaId: contract.deltaId,
      impactedFilesCount: contract.impactedFiles.length,
      blastRadiusCount: contract.blastRadiusFiles.length,
      conflictsCount: contract.conflicts.length,
    });
    for (const conflict of contract.conflicts) {
      writeNdjsonLine(res, {
        event: "witness",
        command: "workspace-design",
        tsMs: durationMs,
        category: "workspace-design-conflict",
        payload: conflict,
      });
    }
    writeNdjsonLine(res, {
      event: "summary",
      command: "workspace-design",
      daemon: true,
      tsMs: durationMs,
      ok: true,
      persisted: payload.persist === true,
      astParseCount: this.astCache.parseCount,
      stage1Ms: durationMs,
      stage2Ms: 0,
      totalMs: durationMs,
      contract,
    });
    res.end();
  }
}

/* =========================================================================
 * Local Daemon HTTP / Unix-Socket Client Helpers
 * ========================================================================= */

export function defaultDaemonSocketPath(workspaceRoot: string): string {
  const hash = sha256Hex16(resolve(workspaceRoot));
  return join(tmpdir(), `ailerond-${hash}.sock`);
}

function buildRequestOptions(
  target: DaemonConnectionTarget,
  pathName: string,
  method: "GET" | "POST",
  bodyText?: string,
): http.RequestOptions {
  const headers: Record<string, string> = {};
  if (bodyText !== undefined) {
    headers["content-type"] = "application/json; charset=utf-8";
    headers["content-length"] = String(Buffer.byteLength(bodyText, "utf8"));
  }
  if (target.socketPath) {
    return {
      socketPath: target.socketPath,
      path: pathName,
      method,
      headers,
    };
  }
  const u = new URL(target.url ?? "http://127.0.0.1:0");
  return {
    hostname: u.hostname,
    port: Number(u.port || 80),
    path: pathName,
    method,
    headers,
  };
}

export async function pingAileronDaemon(
  target: DaemonConnectionTarget,
  timeoutMs = 1500,
): Promise<Result<string, DaemonHealthResponse>> {
  return new Promise<Result<string, DaemonHealthResponse>>((resolveRes) => {
    const req = http.request(buildRequestOptions(target, "/v1/health", "GET"), (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) {
          resolveRes(Err(`Daemon health HTTP ${String(res.statusCode)}: ${text.slice(0, 160)}`));
          return;
        }
        try {
          resolveRes(Ok(JSON.parse(text) as DaemonHealthResponse));
        } catch {
          resolveRes(Err("Invalid JSON from daemon /v1/health."));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("health timeout"));
    });
    req.on("error", (err: Error) => resolveRes(Err(err.message)));
    req.end();
  });
}

export async function requestDaemonJson<T = Record<string, unknown>>(
  target: DaemonConnectionTarget,
  pathName: string,
  method: "GET" | "POST" = "GET",
  payload?: unknown,
  timeoutMs = 15_000,
): Promise<Result<string, T>> {
  const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
  return new Promise<Result<string, T>>((resolveRes) => {
    const req = http.request(buildRequestOptions(target, pathName, method, bodyText), (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) {
          resolveRes(Err(`Daemon ${pathName} HTTP ${String(res.statusCode)}: ${text.slice(0, 200)}`));
          return;
        }
        try {
          resolveRes(Ok(JSON.parse(text) as T));
        } catch {
          resolveRes(Err(`Invalid JSON from daemon ${pathName}.`));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Daemon ${pathName} timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err: Error) => resolveRes(Err(err.message)));
    if (bodyText !== undefined) req.write(bodyText);
    req.end();
  });
}

export async function requestDaemonNdjson(
  target: DaemonConnectionTarget,
  pathName:
    | "/v1/audit"
    | "/v1/diff"
    | "/v1/what-if"
    | "/v1/gate"
    | "/v2/bootstrap"
    | "/v2/delta"
    | "/v2/validate"
    | "/v2/drift"
    | "/v2/workspace/init"
    | "/v2/workspace/check"
    | "/v2/workspace/promote"
    | "/v2/workspace/design",
  payload: unknown,
  onFrame?: (frame: Record<string, unknown>, rawLine: string) => void,
  timeoutMs = 30_000,
): Promise<Result<string, readonly Record<string, unknown>[]>> {
  const bodyText = JSON.stringify(payload);
  return new Promise<Result<string, readonly Record<string, unknown>[]>>((resolveRes) => {
    const req = http.request(
      buildRequestOptions(target, pathName, "POST", bodyText),
      (res) => {
        const statusCode = res.statusCode ?? 500;
        let buf = "";
        const frames: Record<string, unknown>[] = [];
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                frames.push(parsed);
                onFrame?.(parsed, line);
              } catch {
                // ignore malformed trailing line
              }
            }
            nl = buf.indexOf("\n");
          }
        });
        res.on("end", () => {
          const tail = buf.trim();
          if (tail.length > 0) {
            try {
              const parsed = JSON.parse(tail) as Record<string, unknown>;
              frames.push(parsed);
              onFrame?.(parsed, tail);
            } catch {
              // ignore
            }
          }
          if (statusCode !== 200) {
            const errMsg =
              typeof frames[0]?.error === "string"
                ? frames[0].error
                : `Daemon ${pathName} returned HTTP ${statusCode}`;
            resolveRes(Err(errMsg));
            return;
          }
          resolveRes(Ok(frames));
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Daemon ${pathName} timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err: Error) => resolveRes(Err(err.message)));
    req.write(bodyText);
    req.end();
  });
}

export async function shutdownAileronDaemon(
  target: DaemonConnectionTarget,
): Promise<Result<string, true>> {
  return new Promise<Result<string, true>>((resolveRes) => {
    const req = http.request(buildRequestOptions(target, "/v1/shutdown", "POST", "{}"), (res) => {
      res.resume();
      res.on("end", () => {
        if (res.statusCode === 200) resolveRes(Ok(true));
        else resolveRes(Err(`Shutdown failed with HTTP ${String(res.statusCode)}`));
      });
    });
    req.on("error", (err: Error) => resolveRes(Err(err.message)));
    req.write("{}");
    req.end();
  });
}

/**
 * Ensures a local `ailerond` daemon is reachable at `target`, auto-spawning a detached
 * background daemon if not yet listening (strictly local Unix socket or 127.0.0.1).
 */
export async function ensureAileronDaemon(
  target: DaemonConnectionTarget,
  opts?: { readonly root?: string; readonly idleTimeoutMs?: number },
): Promise<Result<string, DaemonHealthResponse>> {
  const existing = await pingAileronDaemon(target, 500);
  if (existing.tag === "Ok") return existing;

  const selfPath = fileURLToPath(import.meta.url);
  const args = ["--no-install", selfPath];
  if (target.socketPath) {
    args.push("--socket", target.socketPath);
  } else if (target.url) {
    const u = new URL(target.url);
    args.push("--port", u.port || "0");
  }
  if (opts?.root) args.push("--root", resolve(opts.root));
  args.push("--idle-timeout-ms", String(opts?.idleTimeoutMs ?? 120_000));

  const child = spawn("bun", args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 60));
    const check = await pingAileronDaemon(target, 400);
    if (check.tag === "Ok") return check;
  }
  return Err("Timed out waiting for local ailerond daemon to become healthy.");
}

/* =========================================================================
 * Daemon CLI Entrypoint
 * ========================================================================= */

export function parseAilerondArgs(
  argv: readonly string[],
): Result<
  string,
  {
    readonly port?: number;
    readonly socketPath?: string;
    readonly defaultRoot: string;
    readonly idleTimeoutMs?: number;
  }
> {
  let port: number | undefined;
  let socketPath: string | undefined;
  let defaultRoot = process.cwd();
  let idleTimeoutMs: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--port") {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0 || val > 65535) {
        return Err("--port requires an integer between 0 and 65535.");
      }
      port = val;
    } else if (arg === "--socket") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--socket'.");
      socketPath = resolve(val);
    } else if (arg === "--root") {
      const val = argv[++i];
      if (!val) return Err("Missing value after '--root'.");
      defaultRoot = resolve(val);
    } else if (arg === "--idle-timeout-ms") {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 1000) {
        return Err("--idle-timeout-ms requires a number >= 1000.");
      }
      idleTimeoutMs = val;
    } else {
      return Err(`Unknown ailerond option: ${arg}`);
    }
  }
  return Ok({
    ...(port !== undefined ? { port } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    defaultRoot,
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
  });
}

async function main(): Promise<void> {
  const parsed = parseAilerondArgs(process.argv.slice(2));
  if (parsed.tag === "Err") {
    process.stderr.write(`${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }
  const daemon = new AileronDaemon(parsed.value);
  const endpoint = await daemon.start();
  process.stdout.write(`${JSON.stringify({ event: "ready", pid: process.pid, ...endpoint })}\n`);
  const onSignal = (): void => {
    void daemon.close().then(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

if (import.meta.main) {
  void main();
}
