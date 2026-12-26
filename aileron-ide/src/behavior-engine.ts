// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure-graph Behavioral Engine adapter for Aileron IDE (Python, Go, TypeScript).
 * Invokes Wingbox's static AST/tree-sitter BehaviorIR extractor (ZERO code execution)
 * and runs graph-evaluator.ts for real-time behavioral diff, cross-file blast radius,
 * what-if simulation, and program-wide static invariant audit.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  queryPersistentBehaviorIRWorker,
  resolveBehaviorIRWingboxBin,
  shutdownBehaviorIRWorker,
} from "./behavior-ir-worker.ts";
import {
  deriveFilesCapabilityContext,
  type FileCapabilityContext,
} from "./effect-capability-graph.ts";
import {
  auditBehaviorProgram,
  diffBehaviorModule,
  diffBehaviorProgram,
  evaluateProc,
  evaluateProgramProc,
  exploreStateMachine,
  injectRuntimeEdges,
  linkBehaviorProgram,
  moduleKey,
  whatIfGraph,
  type BehaviorDivergence,
  type ExternalOutcome,
  type GraphEvalResult,
  type GraphWhatIfLookup,
  type IRModule,
  type IRProgram,
  type IRValue,
  type ProgramAuditFinding,
  type StateMachineFinding,
} from "./graph-evaluator.ts";
import { simulateChaosMatrix, type ChaosFinding } from "./chaos-simulator.ts";
import { auditIOWorld, type IOWorldFinding } from "./io-world-model.ts";
import {
  calibrateFromProductionLogs,
  incrementalRefreshProdModel,
  loadProdWorldModel,
  mergeProdWorldModels,
  projectEditOntoProdModel,
  saveProdWorldModel,
  type ObservedBoundaryOutcome,
  type ProdEditProjection,
  type ProdWorldModel,
} from "./log-world-calibrator.ts";
import { Err, Ok, type Result } from "./result.ts";
import {
  auditDiskAndSchema,
  parseSchemaSources,
  type DiskSchemaFinding,
} from "./schema-world.ts";

export interface BehaviorExtractorConfig {
  readonly wingboxBin?: string;
  readonly socketPath?: string;
  readonly daemonUrl?: string;
  readonly token?: string;
}

export interface RuntimeInjectionSummary {
  readonly staticEdges: number;
  readonly diEdgesAdded: number;
  readonly runtimeEdgesAdded: number;
  readonly totalEdges: number;
}

export interface BehavioralDiffRequest {
  readonly filesBefore: Readonly<Record<string, string>>;
  readonly filesAfter: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly maxScenarios?: number;
  readonly workspaceRoot?: string;
  readonly prodModel?: ProdWorldModel;
}

export interface BehavioralDiffReport {
  readonly zeroCodeExecution: true;
  readonly status: "equivalent" | "diverged";
  readonly changedFiles: readonly string[];
  readonly impactedModules: readonly string[];
  readonly procsCompared: number;
  readonly equivalentProcs: number;
  readonly divergedProcs: number;
  readonly divergences: readonly {
    readonly proc: string;
    readonly kind: BehaviorDivergence["kind"];
    readonly scenario: string;
    readonly summary: string;
  }[];
  readonly auditFindingsAfter: readonly ProgramAuditFinding[];
  readonly runtimeInjection?: RuntimeInjectionSummary;
}

export interface BehavioralWhatIfRequest {
  readonly files: Readonly<Record<string, string>>;
  readonly proc: string;
  readonly owner?: string;
  readonly inputs?: Readonly<Record<string, IRValue>>;
  readonly state?: Readonly<Record<string, IRValue>>;
  readonly externalPins?: Readonly<Record<string, ExternalOutcome>>;
  readonly workspaceRoot?: string;
  readonly prodModel?: ProdWorldModel;
}

export interface BehavioralWhatIfReport {
  readonly zeroCodeExecution: true;
  readonly moduleId: string;
  readonly proc: string;
  readonly lookup: GraphWhatIfLookup;
  readonly linkedResult: GraphEvalResult;
  readonly runtimeInjection?: RuntimeInjectionSummary;
  readonly observedBoundaryOutcomes?: Readonly<Record<string, ObservedBoundaryOutcome>>;
}

export interface BehavioralAuditOptions {
  readonly workspaceRoot?: string;
  readonly prodModel?: ProdWorldModel;
}

export interface BehavioralAuditReport {
  readonly zeroCodeExecution: true;
  readonly filesAudited: number;
  readonly modulesAudited: number;
  readonly linkedEdges: number;
  readonly runtimeInjection?: RuntimeInjectionSummary;
  readonly auditFindings: readonly ProgramAuditFinding[];
  readonly ioWorldFindings: readonly IOWorldFinding[];
  readonly diskSchemaFindings: readonly DiskSchemaFinding[];
  readonly chaosFindings: readonly ChaosFinding[];
  readonly stateMachineFindings: readonly {
    readonly file: string;
    readonly owner: string;
    readonly finding: StateMachineFinding;
  }[];
}

export interface BehavioralProjectEditRequest {
  readonly prodLogs?: string;
  readonly workspaceRoot?: string;
  readonly persistProdModel?: boolean;
  readonly filesBefore: Readonly<Record<string, string>>;
  readonly filesAfter: Readonly<Record<string, string>>;
  readonly schemaFiles?: Readonly<Record<string, string>>;
  readonly changedFiles?: readonly string[];
  readonly loopMultiplier?: number;
}

const MAX_IR_CACHE_ENTRIES = 2048;
const fileIRCache = new Map<string, readonly IRModule[]>();

export { shutdownBehaviorIRWorker };

export function clearBehaviorIRCache(): void {
  fileIRCache.clear();
}

function fileCacheKey(wingboxBin: string, filePath: string, source: string): string {
  return createHash("sha256")
    .update(wingboxBin)
    .update("\0")
    .update(filePath)
    .update("\0")
    .update(source)
    .digest("hex");
}

function cacheGet(key: string): readonly IRModule[] | undefined {
  const hit = fileIRCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU recency
    fileIRCache.delete(key);
    fileIRCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, mods: readonly IRModule[]): void {
  if (fileIRCache.has(key)) {
    fileIRCache.delete(key);
  }
  fileIRCache.set(key, mods);
  while (fileIRCache.size > MAX_IR_CACHE_ENTRIES) {
    const oldest = fileIRCache.keys().next().value;
    if (oldest === undefined) break;
    fileIRCache.delete(oldest);
  }
}

function isOutdatedWingboxStderr(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("invalid choice") ||
    lower.includes("unrecognized") ||
    lower.includes("no such command") ||
    lower.includes("unknown command") ||
    lower.includes("unknown option")
  );
}

function invokeExtractorOneShot(
  wingboxBin: string,
  jsonPayload: string,
): Result<string, string> {
  const proc = spawnSync(wingboxBin, ["behavior-ir", "--stdin"], {
    input: jsonPayload,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  });
  if (proc.error) {
    const code = (proc.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return Err(
        `wingbox binary not found at '${wingboxBin}'. Install wingbox or set AILERON_WINGBOX_BIN / AILERON_IDE_WINGBOX_BIN.`,
      );
    }
    return Err(`wingbox behavior-ir failed to launch: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    const stderr = (proc.stderr ?? "").trim();
    if (isOutdatedWingboxStderr(stderr)) {
      return Err(
        `wingbox binary at '${wingboxBin}' appears outdated and does not support 'behavior-ir'. Upgrade wingbox or set AILERON_WINGBOX_BIN / AILERON_IDE_WINGBOX_BIN.${stderr ? ` (${stderr})` : ""}`,
      );
    }
    return Err(`wingbox behavior-ir exited ${proc.status}: ${stderr}`);
  }
  return Ok(proc.stdout);
}

function extractorCacheNamespace(config?: BehaviorExtractorConfig): string {
  const daemonUrl = config?.daemonUrl ?? process.env["WINGBOX_DAEMON_URL"] ?? "";
  if (daemonUrl.length > 0) return `http:${daemonUrl}`;
  const socketPath = config?.socketPath ?? process.env["WINGBOX_DAEMON_SOCKET"] ?? "";
  const binTag =
    config?.wingboxBin ??
    process.env["AILERON_IDE_WINGBOX_BIN"] ??
    process.env["AILERON_WINGBOX_BIN"] ??
    "default";
  return `unix:${socketPath}:${binTag}`;
}

export function extractBehaviorIRFromFiles(
  files: Readonly<Record<string, string>>,
  config?: BehaviorExtractorConfig,
): Result<string, readonly IRModule[]> {
  const sortedPaths = Object.keys(files).sort();
  if (sortedPaths.length === 0) {
    return Ok([]);
  }

  const cacheNs = extractorCacheNamespace(config);
  const cachedByPath = new Map<string, readonly IRModule[]>();
  const keyByPath = new Map<string, string>();
  const misses: Record<string, string> = {};
  let missCount = 0;

  for (const filePath of sortedPaths) {
    const source = files[filePath] ?? "";
    const k = fileCacheKey(cacheNs, filePath, source);
    keyByPath.set(filePath, k);
    const hit = cacheGet(k);
    if (hit !== undefined) {
      cachedByPath.set(filePath, hit);
    } else {
      misses[filePath] = source;
      missCount++;
    }
  }

  if (missCount > 0) {
    let extractedMods: readonly IRModule[];
    const workerRes = queryPersistentBehaviorIRWorker(config?.wingboxBin, misses, config);
    if (workerRes.tag === "Ok") {
      extractedMods = workerRes.value;
    } else if (
      workerRes.error.includes("not found") ||
      workerRes.error.includes("appears outdated") ||
      workerRes.error.includes("HTTP") ||
      config?.daemonUrl !== undefined ||
      (process.env["WINGBOX_DAEMON_URL"] ?? "").trim().length > 0
    ) {
      return workerRes;
    } else {
      const binRes = resolveBehaviorIRWingboxBin(config?.wingboxBin);
      if (binRes.tag === "Err") {
        return binRes;
      }
      const jsonPayload = JSON.stringify(misses);
      const oneShotRes = invokeExtractorOneShot(binRes.value, jsonPayload);
      if (oneShotRes.tag === "Err") {
        return oneShotRes;
      }
      let parsed: { readonly modules?: readonly IRModule[]; readonly error?: string };
      try {
        parsed = JSON.parse(oneShotRes.value) as {
          readonly modules?: readonly IRModule[];
          readonly error?: string;
        };
      } catch (err) {
        return Err(
          `wingbox behavior-ir returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (parsed.error) {
        return Err(`wingbox behavior-ir error: ${parsed.error}`);
      }
      extractedMods = parsed.modules ?? [];
    }

    const grouped = new Map<string, IRModule[]>();
    for (const filePath of Object.keys(misses)) {
      grouped.set(filePath, []);
    }
    for (const mod of extractedMods) {
      const bucket = grouped.get(mod.file);
      if (bucket) {
        bucket.push(mod);
      } else {
        grouped.set(mod.file, [mod]);
      }
    }
    for (const [filePath, mods] of grouped.entries()) {
      const k = keyByPath.get(filePath);
      if (k) cacheSet(k, mods);
      cachedByPath.set(filePath, mods);
    }
  }

  const assembled: IRModule[] = [];
  for (const filePath of sortedPaths) {
    const mods = cachedByPath.get(filePath);
    if (mods) {
      for (const m of mods) assembled.push(m);
    }
  }
  return Ok(assembled);
}

function resolveProdWorld(
  prodModel?: ProdWorldModel,
  workspaceRoot?: string,
): ProdWorldModel | null {
  if (prodModel) return prodModel;
  if (workspaceRoot) return loadProdWorldModel(workspaceRoot);
  return null;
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

function stripBoundaryPrefix(boundary: string): string {
  if (boundary.startsWith("call:")) return boundary.slice(5);
  if (boundary.startsWith("prop:")) return boundary.slice(5);
  return boundary;
}

function matchObservedBoundaryOutcome(
  boundary: string,
  prod: ProdWorldModel,
): ObservedBoundaryOutcome | undefined {
  const outcomes = prod.observedBoundaryOutcomes;
  if (outcomes) {
    const exact = outcomes[boundary];
    if (exact) return exact;
    const bare = stripBoundaryPrefix(boundary);
    const bareHit = outcomes[bare] ?? outcomes[`call:${bare}`];
    if (bareHit) return bareHit;

    const bareLower = bare.toLowerCase();
    const lastDot = bareLower.lastIndexOf(".");
    const reqReceiver = lastDot > 0 ? bareLower.slice(0, lastDot).split(".").pop() ?? "" : "";
    const reqMethod = lastDot > 0 ? bareLower.slice(lastDot + 1) : bareLower;

    // Dot-boundary suffix match or same-method receiver-stem match
    let bestMatch: { readonly score: number; readonly outcome: ObservedBoundaryOutcome } | undefined;
    for (const [obsKey, obsVal] of Object.entries(outcomes)) {
      const obsBare = stripBoundaryPrefix(obsKey);
      if (obsBare.length < 3) continue;
      const obsLower = obsBare.toLowerCase();
      if (bareLower === obsLower) return obsVal;
      if (bareLower.endsWith(`.${obsLower}`) || obsLower.endsWith(`.${bareLower}`)) {
        const score = obsLower.includes(".") ? 200 + obsLower.length : 100 + obsLower.length;
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { score, outcome: obsVal };
        }
        continue;
      }
      const obsDot = obsLower.lastIndexOf(".");
      if (obsDot > 0 && reqReceiver.length >= 3) {
        const obsReceiver = obsLower.slice(0, obsDot).split(".").pop() ?? "";
        const obsMethod = obsLower.slice(obsDot + 1);
        if (
          obsMethod === reqMethod &&
          obsReceiver.length >= 3 &&
          (obsReceiver.includes(reqReceiver) || reqReceiver.includes(obsReceiver))
        ) {
          const score = 150 + Math.min(obsReceiver.length, reqReceiver.length);
          if (!bestMatch || score > bestMatch.score) {
            bestMatch = { score, outcome: obsVal };
          }
        }
      }
    }
    if (bestMatch) return bestMatch.outcome;
  }

  // Fallback for persisted prod-world models containing observedFaultBoundaries without observedBoundaryOutcomes
  const bare = stripBoundaryPrefix(boundary);
  const faultCount =
    prod.observedFaultBoundaries[boundary] ??
    prod.observedFaultBoundaries[`call:${bare}`] ??
    prod.observedFaultBoundaries[bare];
  if (faultCount !== undefined && faultCount > 0) {
    return { okValues: [], errorCount: faultCount };
  }
  return undefined;
}

export function runBehavioralDiff(
  request: BehavioralDiffRequest,
  config?: BehaviorExtractorConfig,
): Result<string, BehavioralDiffReport> {
  const bRes = extractBehaviorIRFromFiles(request.filesBefore, config);
  if (bRes.tag === "Err") return bRes;
  const aRes = extractBehaviorIRFromFiles(request.filesAfter, config);
  if (aRes.tag === "Err") return aRes;

  const beforeMods = bRes.value;
  const afterMods = aRes.value;
  const changedFiles =
    request.changedFiles && request.changedFiles.length > 0
      ? [...request.changedFiles]
      : Object.keys(request.filesAfter).filter(
          (f) => request.filesBefore[f] !== request.filesAfter[f],
        );

  const prod = resolveProdWorld(request.prodModel, request.workspaceRoot);
  const afterAug = augmentProgramWithProdWorld(linkBehaviorProgram(afterMods), prod);
  const afterProg = afterAug.program;
  const auditAfter = auditBehaviorProgram(afterProg);
  const hasInjectedEdges =
    afterAug.runtimeInjection !== undefined &&
    (afterAug.runtimeInjection.diEdgesAdded > 0 || afterAug.runtimeInjection.runtimeEdgesAdded > 0);

  // Use cross-file blast-radius diff when multiple files or runtime-injected edges are present
  if (Object.keys(request.filesAfter).length > 1 || hasInjectedEdges) {
    const beforeAug = augmentProgramWithProdWorld(linkBehaviorProgram(beforeMods), prod);
    const beforeProg = beforeAug.program;
    const blast = diffBehaviorProgram(
      beforeProg,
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

export function runBehavioralWhatIf(
  request: BehavioralWhatIfRequest,
  config?: BehaviorExtractorConfig,
): Result<string, BehavioralWhatIfReport> {
  const irRes = extractBehaviorIRFromFiles(request.files, config);
  if (irRes.tag === "Err") return irRes;
  const mods = irRes.value;
  const target = mods.find(
    (m) =>
      Object.hasOwn(m.procs, request.proc) &&
      (request.owner === undefined || m.owner === request.owner),
  );
  if (!target) {
    return Err(
      `Procedure '${request.proc}' not found in extracted BehaviorIR modules.`,
    );
  }
  const prod = resolveProdWorld(request.prodModel, request.workspaceRoot);
  const aug = augmentProgramWithProdWorld(linkBehaviorProgram(mods), prod);
  const prog = aug.program;
  const modId = moduleKey(target);
  const lookup = whatIfGraph(target, request.proc, {
    inputs: request.inputs,
    state: request.state,
    externalPins: request.externalPins,
  });
  const linkedResult =
    prog.edges.length > 0
      ? evaluateProgramProc(prog, modId, request.proc, {
          inputs: request.inputs,
          state: request.state,
          externalPins: request.externalPins,
        })
      : evaluateProc(target, request.proc, {
          inputs: request.inputs,
          state: request.state,
          externalPins: request.externalPins,
        });

  let matchedOutcomes: Record<string, ObservedBoundaryOutcome> | undefined;
  if (prod) {
    const discovered = new Set<string>(linkedResult.boundaries);
    if (lookup.status === "ambiguous") {
      for (const b of lookup.boundaries) discovered.add(b);
      for (const b of lookup.defaultResult.boundaries) discovered.add(b);
    } else {
      for (const b of lookup.result.boundaries) discovered.add(b);
    }
    const found: Record<string, ObservedBoundaryOutcome> = {};
    for (const boundary of [...discovered].sort()) {
      const hit = matchObservedBoundaryOutcome(boundary, prod);
      if (hit) found[boundary] = hit;
    }
    if (Object.keys(found).length > 0) {
      matchedOutcomes = found;
    }
  }

  return Ok({
    zeroCodeExecution: true,
    moduleId: modId,
    proc: request.proc,
    lookup,
    linkedResult,
    ...(aug.runtimeInjection ? { runtimeInjection: aug.runtimeInjection } : {}),
    ...(matchedOutcomes ? { observedBoundaryOutcomes: matchedOutcomes } : {}),
  });
}

export function runBehavioralAudit(
  files: Readonly<Record<string, string>>,
  config?: BehaviorExtractorConfig,
  schemaFiles?: Readonly<Record<string, string>>,
  options?: BehavioralAuditOptions,
): Result<string, BehavioralAuditReport> {
  const irRes = extractBehaviorIRFromFiles(files, config);
  if (irRes.tag === "Err") return irRes;
  const mods = irRes.value;
  const prod = resolveProdWorld(options?.prodModel, options?.workspaceRoot);
  const capCtx: FileCapabilityContext = deriveFilesCapabilityContext(files, options?.workspaceRoot);
  const ioHints =
    capCtx.ioHints.dbReceivers.length > 0 || capCtx.ioHints.transportReceivers.length > 0
      ? capCtx.ioHints
      : undefined;
  const aug = augmentProgramWithProdWorld(linkBehaviorProgram(mods), prod);
  const prog = aug.program;
  const audit = auditBehaviorProgram(prog);
  const ioWorld = auditIOWorld(prog, ioHints);
  const schema = schemaFiles ? parseSchemaSources(schemaFiles) : undefined;
  const diskSchema = auditDiskAndSchema(prog, schema, ioHints);
  const chaos = simulateChaosMatrix(
    prog,
    prod || ioHints ? { ...(prod ? { prodModel: prod } : {}), ...(ioHints ? { hints: ioHints } : {}) } : undefined,
  );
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

export function runBehavioralProjectEdit(
  request: BehavioralProjectEditRequest,
  config?: BehaviorExtractorConfig,
): Result<string, ProdEditProjection> {
  const bRes = extractBehaviorIRFromFiles(request.filesBefore, config);
  if (bRes.tag === "Err") return bRes;
  const aRes = extractBehaviorIRFromFiles(request.filesAfter, config);
  if (aRes.tag === "Err") return aRes;
  const existing = request.workspaceRoot ? loadProdWorldModel(request.workspaceRoot) : null;
  const incoming = request.prodLogs ? calibrateFromProductionLogs(request.prodLogs) : null;
  let prod = existing && incoming
    ? mergeProdWorldModels(existing, incoming)
    : incoming ?? existing ?? calibrateFromProductionLogs("");
  const refreshed = incrementalRefreshProdModel(prod, aRes.value, {
    loopMultiplier: request.loopMultiplier,
  });
  prod = refreshed.model;
  if (request.workspaceRoot && request.persistProdModel) {
    saveProdWorldModel(request.workspaceRoot, prod);
  }
  const schema = request.schemaFiles ? parseSchemaSources(request.schemaFiles) : undefined;
  const projection = projectEditOntoProdModel(prod, bRes.value, aRes.value, {
    changedFiles: request.changedFiles,
    schema,
    loopMultiplier: request.loopMultiplier,
  });
  return Ok({
    ...projection,
    incrementalRefresh: {
      retainedUnits: refreshed.retainedUnits,
      recomputedUnits: refreshed.recomputedUnits,
      removedUnits: refreshed.removedUnits,
    },
  });
}
