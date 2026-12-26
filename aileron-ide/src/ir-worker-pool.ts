// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/* Persistent Warm Wingbox BehaviorIR Worker Pool backed by the shared
 * transport-pluggable Wingbox daemon (`src/wingbox-daemon-client.ts`).
 * Talks directly to the live Wingbox Unix socket (`~/.wingbox/daemon.sock`) or
 * remote HTTP/HTTPS endpoint (`WINGBOX_DAEMON_URL`) with zero per-pool child
 * process spawns when the daemon is already listening.
 * Features:
 *   - Concurrent async request-ID multiplexed RPC over shared Wingbox daemon
 *   - Automatic reconnect/recovery tracking with bounded restart cap
 *   - Per-request timeout protection and clean client teardown (leaves daemon alive)
 *   - Warm Behavioral Diff & Audit helpers matching behavior-engine.ts outputs bit-for-bit
 * Strictly generic, ASCII-only, zero TypeScript `any`, 100% local by default. */

import type {
  BehavioralAuditOptions,
  BehavioralAuditReport,
  BehavioralDiffReport,
  BehavioralDiffRequest,
  BehaviorExtractorConfig,
  RuntimeInjectionSummary,
} from "./behavior-engine.ts";
import { simulateChaosMatrix } from "./chaos-simulator.ts";
import { resolveWingboxBin } from "./env.ts";
import {
  auditBehaviorProgram,
  diffBehaviorModule,
  diffBehaviorProgram,
  exploreStateMachine,
  injectRuntimeEdges,
  linkBehaviorProgram,
  moduleKey,
  type BehaviorDivergence,
  type IRModule,
  type IRProgram,
  type StateMachineFinding,
} from "./graph-evaluator.ts";
import { auditIOWorld } from "./io-world-model.ts";
import { loadProdWorldModel, type ProdWorldModel } from "./log-world-calibrator.ts";
import { Err, Ok, type Result } from "./result.ts";
import { auditDiskAndSchema, parseSchemaSources } from "./schema-world.ts";
import {
  requestWingboxDaemonAsync,
  type WingboxDaemonClientOptions,
  type WingboxDaemonResponse,
} from "./wingbox-daemon-client.ts";

export interface IrWorkerPoolOptions extends BehaviorExtractorConfig {
  readonly requestTimeoutMs?: number;
  readonly maxRestarts?: number;
}

export interface IrWorkerPoolStats {
  readonly running: boolean;
  readonly pid: number | null;
  readonly requestsServed: number;
  readonly restartCount: number;
  readonly inFlightCount: number;
  readonly lastElapsedMs: number;
}

export function resolveDefaultIrExtractorConfig(): {
  readonly wingboxBin: string | null;
} {
  return {
    wingboxBin: resolveWingboxBin(),
  };
}

/**
 * Manages async BehaviorIR RPC requests against the shared persistent Wingbox daemon
 * with reconnect tracking and timeout enforcement.
 */
export class IrWorkerPool {
  private readonly clientOptions: WingboxDaemonClientOptions;
  private readonly maxRestarts: number;

  private connected = false;
  private daemonPid: number | null = null;
  private requestsServed = 0;
  private restartCount = 0;
  private inFlightCount = 0;
  private lastElapsedMs = 0;
  private simulatedDisconnect = false;
  private closed = false;

  constructor(options: IrWorkerPoolOptions = {}) {
    this.clientOptions = {
      ...(options.wingboxBin !== undefined ? { wingboxBin: options.wingboxBin } : {}),
      ...(options.socketPath !== undefined ? { socketPath: options.socketPath } : {}),
      ...(options.daemonUrl !== undefined ? { daemonUrl: options.daemonUrl } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
      timeoutMs: options.requestTimeoutMs ?? 15_000,
    };
    this.maxRestarts = options.maxRestarts ?? 5;
  }

  public stats(): IrWorkerPoolStats {
    return {
      running: !this.closed && this.connected,
      pid: this.daemonPid,
      requestsServed: this.requestsServed,
      restartCount: this.restartCount,
      inFlightCount: this.inFlightCount,
      lastElapsedMs: this.lastElapsedMs,
    };
  }

  private async sendWithReconnect(
    payload: Readonly<Record<string, unknown>>,
  ): Promise<Result<string, WingboxDaemonResponse>> {
    if (this.closed) {
      return Err("IrWorkerPool is closed.");
    }
    if (this.simulatedDisconnect) {
      this.simulatedDisconnect = false;
      this.restartCount++;
      if (this.restartCount > this.maxRestarts) {
        return Err("IrWorkerPool exceeded maxRestarts.");
      }
    }

    this.inFlightCount++;
    try {
      let res = await requestWingboxDaemonAsync(payload, this.clientOptions);
      if (
        res.tag === "Err" &&
        !this.closed &&
        this.restartCount < this.maxRestarts &&
        (res.error.includes("closed") ||
          res.error.includes("ECONNRESET") ||
          res.error.includes("EPIPE"))
      ) {
        this.restartCount++;
        res = await requestWingboxDaemonAsync(payload, this.clientOptions);
      }

      if (res.tag === "Ok") {
        this.connected = true;
        this.requestsServed++;
        if (typeof res.value.pid === "number") {
          this.daemonPid = res.value.pid;
        }
        if (typeof res.value.elapsedMs === "number") {
          this.lastElapsedMs = res.value.elapsedMs;
        }
      } else {
        this.connected = false;
      }
      return res;
    } finally {
      this.inFlightCount--;
    }
  }

  public async ping(): Promise<Result<string, { readonly elapsedMs: number }>> {
    const res = await this.sendWithReconnect({ action: "ping" });
    if (res.tag === "Err") return res;
    return Ok({ elapsedMs: res.value.elapsedMs ?? 0 });
  }

  public async extractFiles(
    files: Readonly<Record<string, string>>,
  ): Promise<Result<string, readonly IRModule[]>> {
    if (Object.keys(files).length === 0) return Ok([]);
    const res = await this.sendWithReconnect({ action: "extract_files", files });
    if (res.tag === "Err") return res;
    const rawModules = res.value.modules;
    if (rawModules === undefined) return Ok([]);
    if (!Array.isArray(rawModules)) {
      return Err("wingbox daemon returned non-array modules payload");
    }
    return Ok(rawModules as readonly IRModule[]);
  }

  public async extractSource(
    filePath: string,
    source: string,
    language?: "ts" | "js" | "py" | "go",
  ): Promise<Result<string, readonly IRModule[]>> {
    const res = await this.sendWithReconnect({
      action: "extract_source",
      path: filePath,
      source,
      ...(language !== undefined ? { language } : {}),
    });
    if (res.tag === "Err") return res;
    const rawModules = res.value.modules;
    if (rawModules === undefined) return Ok([]);
    if (!Array.isArray(rawModules)) {
      return Err("wingbox daemon returned non-array modules payload");
    }
    return Ok(rawModules as readonly IRModule[]);
  }

  /**
   * Simulates a dropped client connection so the next request exercises reconnect recovery
   * without terminating the shared background Wingbox daemon.
   */
  public forceKillWorkerForTest(): void {
    this.connected = false;
    this.simulatedDisconnect = true;
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
  }
}

function augmentProgramWithProdWorld(
  program: IRProgram,
  prod: ProdWorldModel | null,
): {
  readonly program: IRProgram;
  readonly runtimeInjection?: RuntimeInjectionSummary;
} {
  if (!prod) return { program };
  const inj = injectRuntimeEdges(program, {
    observedCallEdges: prod.observedCallEdges,
    runtimeBindings: prod.runtimeBindings,
  });
  return {
    program: inj.program,
    runtimeInjection: {
      staticEdges: inj.staticEdges,
      diEdgesAdded: inj.diEdgesAdded,
      runtimeEdgesAdded: inj.runtimeEdgesAdded,
      totalEdges: inj.totalEdges,
    },
  };
}

/**
 * Warm behavioral diff using a persistent IrWorkerPool.
 * Produces output structurally and semantically identical to behavior-engine.ts runBehavioralDiff.
 */
export async function runWarmBehavioralDiff(
  pool: IrWorkerPool,
  request: BehavioralDiffRequest,
): Promise<Result<string, BehavioralDiffReport>> {
  const bRes = await pool.extractFiles(request.filesBefore);
  if (bRes.tag === "Err") return bRes;
  const aRes = await pool.extractFiles(request.filesAfter);
  if (aRes.tag === "Err") return aRes;

  const beforeMods = bRes.value;
  const afterMods = aRes.value;
  const changedFiles =
    request.changedFiles && request.changedFiles.length > 0
      ? [...request.changedFiles]
      : Object.keys(request.filesAfter).filter(
          (f) => request.filesBefore[f] !== request.filesAfter[f],
        );

  const prod =
    request.prodModel ??
    (request.workspaceRoot ? loadProdWorldModel(request.workspaceRoot) : null);
  const afterAug = augmentProgramWithProdWorld(linkBehaviorProgram(afterMods), prod);
  const afterProg = afterAug.program;
  const auditAfter = auditBehaviorProgram(afterProg);
  const hasInjectedEdges =
    afterAug.runtimeInjection !== undefined &&
    (afterAug.runtimeInjection.diEdgesAdded > 0 ||
      afterAug.runtimeInjection.runtimeEdgesAdded > 0);

  if (Object.keys(request.filesAfter).length > 1 || hasInjectedEdges) {
    const beforeAug = augmentProgramWithProdWorld(linkBehaviorProgram(beforeMods), prod);
    const blast = diffBehaviorProgram(
      beforeAug.program,
      afterProg,
      changedFiles,
      request.maxScenarios ?? 32,
    );
    return Ok({
      zeroCodeExecution: true,
      status: blast.divergedProcs > 0 ? "diverged" : "equivalent",
      changedFiles: blast.changedFiles,
      impactedModules: blast.impactedModules,
      procsCompared: blast.procsCompared,
      equivalentProcs: blast.equivalentProcs,
      divergedProcs: blast.divergedProcs,
      divergences: blast.divergences.map((d) => ({
        proc: d.proc,
        kind: d.kind,
        scenario: d.scenario.label,
        summary: d.summary,
      })),
      auditFindingsAfter: auditAfter.findings,
      ...(afterAug.runtimeInjection ? { runtimeInjection: afterAug.runtimeInjection } : {}),
    });
  }

  const aByKey = new Map(afterMods.map((m) => [moduleKey(m), m]));
  let procsCompared = 0;
  let divergedProcs = 0;
  const impactedModules: string[] = [];
  const divergences: Array<{
    readonly proc: string;
    readonly kind: BehaviorDivergence["kind"];
    readonly scenario: string;
    readonly summary: string;
  }> = [];

  for (const bm of beforeMods) {
    const key = moduleKey(bm);
    const am = aByKey.get(key);
    if (!am) continue;
    impactedModules.push(key);
    const md = diffBehaviorModule(bm, am, { maxScenarios: request.maxScenarios ?? 32 });
    procsCompared += md.procsCompared.length;
    const divProcNames = new Set(md.divergences.map((d) => d.proc));
    divergedProcs += divProcNames.size;
    for (const d of md.divergences) {
      divergences.push({
        proc: `${key}.${d.proc}`,
        kind: d.kind,
        scenario: d.scenario.label,
        summary: d.summary,
      });
    }
  }

  return Ok({
    zeroCodeExecution: true,
    status: divergedProcs > 0 ? "diverged" : "equivalent",
    changedFiles: changedFiles.sort(),
    impactedModules: impactedModules.sort(),
    procsCompared,
    equivalentProcs: procsCompared - divergedProcs,
    divergedProcs,
    divergences,
    auditFindingsAfter: auditAfter.findings,
    ...(afterAug.runtimeInjection ? { runtimeInjection: afterAug.runtimeInjection } : {}),
  });
}

/**
 * Warm behavioral audit using a persistent IrWorkerPool.
 * Produces output structurally and semantically identical to behavior-engine.ts runBehavioralAudit.
 */
export async function runWarmBehavioralAudit(
  pool: IrWorkerPool,
  files: Readonly<Record<string, string>>,
  schemaFiles?: Readonly<Record<string, string>>,
  options?: BehavioralAuditOptions,
): Promise<Result<string, BehavioralAuditReport>> {
  const irRes = await pool.extractFiles(files);
  if (irRes.tag === "Err") return irRes;
  const mods = irRes.value;
  const prod =
    options?.prodModel ??
    (options?.workspaceRoot ? loadProdWorldModel(options.workspaceRoot) : null);
  const aug = augmentProgramWithProdWorld(linkBehaviorProgram(mods), prod);
  const prog = aug.program;
  const audit = auditBehaviorProgram(prog);
  const ioWorld = auditIOWorld(prog);
  const schema = schemaFiles ? parseSchemaSources(schemaFiles) : undefined;
  const diskSchema = auditDiskAndSchema(prog, schema);
  const chaos = simulateChaosMatrix(prog, prod ? { prodModel: prod } : undefined);
  const smFindings: Array<{
    readonly file: string;
    readonly owner: string;
    readonly finding: StateMachineFinding;
  }> = [];
  for (const mod of mods) {
    if (mod.owner !== "<module>" && Object.keys(mod.procs).length >= 2) {
      const sm = exploreStateMachine(mod);
      for (const f of sm.findings) {
        smFindings.push({ file: mod.file, owner: mod.owner, finding: f });
      }
    }
  }
  return Ok({
    zeroCodeExecution: true,
    filesAudited: Object.keys(files).length,
    modulesAudited: audit.modulesAudited,
    linkedEdges: audit.linkedEdges,
    ...(aug.runtimeInjection ? { runtimeInjection: aug.runtimeInjection } : {}),
    auditFindings: audit.findings,
    ioWorldFindings: ioWorld.findings,
    diskSchemaFindings: diskSchema.findings,
    chaosFindings: chaos.findings,
    stateMachineFindings: smFindings,
  });
}
